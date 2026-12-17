import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import {
  inviteAcceptRequestSchema, loginRequestSchema, passwordChangeRequestSchema, profileRequestSchema, totpBeginRequestSchema, totpCodeRequestSchema,
  totpDisableRequestSchema, type AuditEntryInput, type InviteInfoResponse, type LoginResponse, type MeResponse, type PluginTokenView,
  type TotpBeginResponse, type User,
} from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { AccountError, type Accounts } from './accounts.ts';
import { auditActorOf, type AuditLog } from './audit.ts';
import type { PlatformDb } from './db.ts';
import {
  isTotpRequired, PlatformError, pluginVia, requireTotpIfNeeded, requireUser, sessionCookie, type RateLimit,
} from './guards.ts';
import type { McpConnections } from './mcp/connections.ts';
import type { PluginTokens } from './plugin-tokens.ts';
import type { Workspaces } from './workspaces.ts';

const MINUTE = 60_000;
const SESSION_MAX_AGE_SEC = 30 * 86_400;

/** The services the platform's routes share. */
export interface PlatformContext {
  store: PlatformDb;
  accounts: Accounts;
  workspaces: Workspaces;
  audit: AuditLog;
  /** The tokens of the plugin for local Claude Code (phase 7). */
  pluginTokens: PluginTokens;
  /** The remote MCP connectors' connections and tokens. */
  mcpConnections: McpConnections;
  rateLimit: RateLimit;
  now: () => number;
  secureCookies: boolean;
  /** Closes a user's live workspace sockets (all workspaces, or one) when they lose access; absent without a workspace host. */
  closeSocketsOf?: (userId: string, workspaceId?: string) => void;
  /** Releases a user's creative and project locks (all workspaces, or one) when they lose edit access (Task 8). */
  releaseLocksOf?: (userId: string, workspaceId?: string) => void;
}

/** Parses a JSON body with a shared schema; anything else is 400 `invalid-request`. */
export function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.infer<S> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new PlatformError(400, 'invalid-request', t().platform.invalidRequest);
  return r.data;
}

/** The audit actor of a signed-in person's request: the user, or the plugin when it came from there (see auditActorOf). */
export const userActor = (user: Pick<User, 'id' | 'email'>, req: FastifyRequest): Pick<AuditEntryInput, 'actorType' | 'actorId' | 'actorLabel' | 'ip' | 'client'> =>
  auditActorOf({ userId: user.id, label: user.email, ip: req.ip, ...pluginVia(req) });

/** Runs a TOTP code check (counted by the accounts' TOTP lockout); a lock is audited as `auth.locked`. */
export async function codeCheck<T>(audit: AuditLog, user: User, req: FastifyRequest, check: () => T | Promise<T>): Promise<T> {
  try {
    return await check();
  } catch (err) {
    if (err instanceof AccountError && err.accountCode === 'locked') {
      audit.append({ ...userActor(user, req), action: 'auth.locked', target: user.email, details: { factor: 'totp' } });
    }
    throw err;
  }
}

export function registerAuthRoutes(app: FastifyInstance, ctx: PlatformContext): void {
  const { accounts, audit } = ctx;

  const startSession = (reply: FastifyReply, req: FastifyRequest, user: User): LoginResponse => {
    const raw = accounts.createSession(user.id, { ip: req.ip, userAgent: req.headers['user-agent'] ?? '', totpVerified: !user.totpEnabled });
    reply.header('Set-Cookie', sessionCookie(raw, SESSION_MAX_AGE_SEC, ctx.secureCookies));
    if (!user.totpEnabled) audit.append({ ...userActor(user, req), action: 'auth.login' });
    return { next: user.totpEnabled ? 'totp' : 'done' };
  };
  const clearCookie = (reply: FastifyReply) => reply.header('Set-Cookie', sessionCookie('', 0, ctx.secureCookies));
  /** Password-checking account routes: a stolen session cannot brute-force the password (shared budget per user). */
  const passwordAttempt = (userId: string) => ctx.rateLimit(`password:${userId}`, 10, MINUTE);

  // ---- sign-in ----

  app.post('/api/auth/login', async (req, reply): Promise<LoginResponse> => {
    ctx.rateLimit(`login:${req.ip}`, 10, MINUTE);
    const body = parseBody(loginRequestSchema, req.body);
    const email = body.email.toLowerCase();
    let user: User;
    try {
      user = await accounts.checkPassword(email, body.password);
    } catch (err) {
      if (err instanceof AccountError) {
        const locked = err.accountCode === 'locked';
        audit.append({
          actorType: 'user', actorId: null, actorLabel: email, ip: req.ip, target: email,
          action: locked ? 'auth.locked' : 'auth.login_failed', ...(locked ? {} : { details: { reason: err.accountCode } }),
        });
      }
      throw err;
    }
    return startSession(reply, req, user);
  });

  app.post('/api/auth/totp', async (req, reply) => {
    const s = requireUser(req);
    ctx.rateLimit(`totp:${s.userId}`, 10, MINUTE);
    const { code } = parseBody(totpCodeRequestSchema, req.body);
    if (!s.user.totpEnabled) throw new AccountError('totp-not-pending');
    if (s.totpVerified) return { ok: true };
    try {
      await codeCheck(audit, s.user, req, () => accounts.checkTotp(s.userId, code));
    } catch (err) {
      if (err instanceof AccountError && err.accountCode === 'bad-totp') {
        audit.append({ ...userActor(s.user, req), action: 'auth.login_failed', target: s.user.email, details: { reason: 'bad-totp' } });
      }
      // Locked: the half-open session ends; signing in starts again from the password once the lock is over.
      if (err instanceof AccountError && err.accountCode === 'locked') {
        accounts.endSession(req.platform.sessionId!);
        clearCookie(reply);
      }
      throw err;
    }
    accounts.markTotpVerified(req.platform.sessionId!);
    audit.append({ ...userActor(s.user, req), action: 'auth.login' });
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const { session, sessionId } = req.platform;
    if (session && sessionId) {
      accounts.endSession(sessionId);
      audit.append({ ...userActor(session.user, req), action: 'auth.logout' });
    }
    clearCookie(reply);
    return { ok: true };
  });

  app.get('/api/auth/me', async (req, reply): Promise<MeResponse> => {
    const s = req.platform.session;
    if (!s) {
      if (req.headers.cookie?.includes('ms_session=')) clearCookie(reply);
      throw new PlatformError(401, 'signed-out', t().platform.signedOut);
    }
    // Phase 7: the plugin's token has no cookie, and no server admin's reach (a workspace it is no member of: as its admin).
    if (req.platform.plugin) {
      const workspaces = ctx.workspaces.listFor(s.user).map((w) => (w.role === 'server-admin' ? { ...w, role: 'admin' as const } : w));
      return { user: s.user, workspaces, mustEnrollTotp: false, totpPending: false };
    }
    // Sliding expiry: the cookie follows the session's (renewed) expiry.
    reply.header('Set-Cookie', sessionCookie(req.platform.sessionId!, (s.expiresAt - ctx.now()) / 1000, ctx.secureCookies));
    const totpPending = s.user.totpEnabled && !s.totpVerified;
    const mustEnrollTotp = !s.user.totpEnabled && req.platform.totpRequired;
    // Workspace names only once the sign-in is complete.
    return { user: s.user, workspaces: totpPending || mustEnrollTotp ? [] : ctx.workspaces.listFor(s.user), mustEnrollTotp, totpPending };
  });

  // ---- invites ----

  app.get<{ Params: { token: string } }>('/api/auth/invite/:token', async (req, reply) => {
    ctx.rateLimit(`invite:${req.ip}`, 30, MINUTE);
    const info = accounts.inviteInfo(req.params.token);
    if (!info) return reply.status(404).send({ code: 'invite-invalid', error: t().platform.inviteInvalid });
    const out: InviteInfoResponse = { email: info.email, workspaceName: info.workspaceId ? ctx.workspaces.get(info.workspaceId).name : null };
    return out;
  });

  app.post<{ Params: { token: string } }>('/api/auth/invite/:token', async (req, reply): Promise<LoginResponse> => {
    ctx.rateLimit(`invite:${req.ip}`, 30, MINUTE);
    const body = parseBody(inviteAcceptRequestSchema, req.body);
    const { user, created } = await accounts.acceptInvite(req.params.token, body);
    audit.append({ ...userActor(user, req), action: 'invite.accepted', target: user.email });
    // An invite for an existing account (decided inside the acceptance's transaction) only adds the membership: the token
    // never stands in for that account's password.
    if (!created) return { next: 'login' };
    return startSession(reply, req, user);
  });

  // ---- account ----

  /** Account changes need a complete sign-in, except TOTP enrolment, which a user the server requires it of must reach. */
  const enrolling = (req: FastifyRequest) => {
    const s = requireUser(req);
    if (s.user.totpEnabled && !s.totpVerified) requireTotpIfNeeded(req);
    return s;
  };

  app.put('/api/account/password', async (req) => {
    const s = requireTotpIfNeeded(req);
    passwordAttempt(s.userId);
    const body = parseBody(passwordChangeRequestSchema, req.body);
    await accounts.setPassword(s.userId, body.current, body.next, req.platform.sessionId!);
    audit.append({ ...userActor(s.user, req), action: 'account.password_changed', target: s.user.email });
    return { ok: true };
  });

  // Starting an enrolment needs the current password (a session left open must not bind a second factor of someone else's).
  app.post('/api/account/totp/begin', async (req): Promise<TotpBeginResponse> => {
    const s = enrolling(req);
    passwordAttempt(s.userId);
    const { password } = parseBody(totpBeginRequestSchema, req.body);
    await accounts.checkUserPassword(s.userId, password);
    return accounts.beginTotp(s.userId);
  });

  app.post('/api/account/totp/confirm', async (req) => {
    const s = enrolling(req);
    ctx.rateLimit(`totp:${s.userId}`, 10, MINUTE);
    const { code } = parseBody(totpCodeRequestSchema, req.body);
    await codeCheck(audit, s.user, req, () => accounts.confirmTotp(s.userId, code));
    // The session that just proved the new factor counts as verified.
    accounts.markTotpVerified(req.platform.sessionId!);
    audit.append({ ...userActor(s.user, req), action: 'auth.totp_enabled', target: s.user.email });
    return { ok: true };
  });

  app.post('/api/account/totp/disable', async (req) => {
    const s = requireTotpIfNeeded(req);
    passwordAttempt(s.userId);
    const body = parseBody(totpDisableRequestSchema, req.body);
    if (isTotpRequired(ctx.store)) throw new PlatformError(403, '2fa-required', t().platform.twoFactorCannotDisable);
    await codeCheck(audit, s.user, req, () => accounts.disableTotp(s.userId, body.password, body.code));
    // A plugin token or a connection holds only while the user keeps this second factor: a new one later must not revive it.
    ctx.pluginTokens.revokeAllOf(s.userId);
    ctx.mcpConnections.revokeAllOf(s.userId);
    audit.append({ ...userActor(s.user, req), action: 'auth.totp_disabled', target: s.user.email });
    return { ok: true };
  });

  app.put('/api/account/profile', async (req) => {
    const s = requireTotpIfNeeded(req);
    const { name } = parseBody(profileRequestSchema, req.body);
    accounts.setName(s.userId, name);
    return { ok: true };
  });

  // ---- plugin tokens (phase 7) ----

  app.get('/api/auth/plugin-tokens', async (req): Promise<PluginTokenView[]> => {
    const s = requireTotpIfNeeded(req);
    return ctx.pluginTokens.list(s.userId);
  });

  app.delete<{ Params: { id: string } }>('/api/auth/plugin-tokens/:id', async (req, reply) => {
    const s = requireTotpIfNeeded(req);
    const token = ctx.pluginTokens.list(s.userId).find((x) => x.id === req.params.id);
    if (!token || !ctx.pluginTokens.revoke(s.userId, token.id)) throw new PlatformError(404, 'not-found', t().errors.notFound);
    audit.append({ ...userActor(s.user, req), action: 'plugin.token.revoked', target: s.user.email, details: { client: token.name } });
    return reply.status(204).send();
  });
}
