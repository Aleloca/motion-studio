import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  adminInviteRequestSchema, auditQuerySchema, memberRoleRequestSchema, serverSettingsSchema, userUpdateRequestSchema,
  workspaceInviteRequestSchema, workspaceNameRequestSchema, type AuditEntryInput, type InviteLinkResponse, type ServerSettings,
  type User,
} from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { retentionDays, setRetentionDays, type AuditFilter } from './audit.ts';
import { parseBody, type PlatformContext } from './auth-routes.ts';
import { isTotpRequired, PlatformError, requireServerAdmin, requireTotpIfNeeded, setTotpRequired } from './guards.ts';

const CSV_MAX_ROWS = 10_000;

const userActor = (user: Pick<User, 'id' | 'email'>, req: FastifyRequest): Pick<AuditEntryInput, 'actorType' | 'actorId' | 'actorLabel' | 'ip'> =>
  ({ actorType: 'user', actorId: user.id, actorLabel: user.email, ip: req.ip });

/** `<origin>/invite/<token>`: the configured origin, otherwise the request's own scheme and `Host`. */
function inviteLink(origin: string | undefined, req: FastifyRequest, token: string): string {
  const base = origin ? new URL(origin).origin : `${req.protocol}://${req.headers.host ?? 'localhost'}`;
  return `${base}/invite/${token}`;
}

function auditFilter(req: FastifyRequest): AuditFilter {
  const q = auditQuerySchema.safeParse(req.query ?? {});
  if (!q.success) throw new PlatformError(400, 'invalid-request', t().platform.invalidRequest);
  return q.data;
}

/** Sends a page of the audit log as JSON, or (`csv`) the filtered rows as a download, recording the export. */
function sendAudit(ctx: PlatformContext, req: FastifyRequest, reply: FastifyReply, filter: AuditFilter, csv: boolean, user: User) {
  if (!csv) return ctx.audit.query(filter);
  const rows = [];
  let page = ctx.audit.query({ ...filter, limit: 500 });
  rows.push(...page.entries);
  while (page.nextBefore !== null && rows.length < CSV_MAX_ROWS) {
    page = ctx.audit.query({ ...filter, limit: 500, before: page.nextBefore });
    rows.push(...page.entries);
  }
  ctx.audit.append({
    ...userActor(user, req), action: 'audit.exported', workspaceId: filter.workspaceId ?? null, details: { rows: rows.length },
  });
  const day = new Date(ctx.now()).toISOString().slice(0, 10);
  return reply
    .header('Content-Type', 'text/csv; charset=utf-8')
    .header('Content-Disposition', `attachment; filename="audit-${day}.csv"`)
    .send(ctx.audit.toCsv(rows));
}

// One helper per action, so the socket layer (a later task) can hook in when a user loses access.
function afterMemberRemoved(_ctx: PlatformContext, _workspaceId: string, _userId: string): void {
  // Later: close that user's live sockets on this workspace.
}
function afterUserDisabled(_ctx: PlatformContext, _userId: string): void {
  // Later: close all of that user's live sockets.
}

/** Routes of `/api/admin` (server administrators). `scope` already carries the prefix and the sign-in guards. */
export function registerAdminRoutes(scope: FastifyInstance, ctx: PlatformContext, origin?: string): void {
  const { accounts, workspaces, audit } = ctx;

  scope.get('/users', async (req) => { requireServerAdmin(req); return accounts.listUsers(); });

  scope.post('/invites', async (req): Promise<InviteLinkResponse> => {
    const s = requireServerAdmin(req);
    const body = parseBody(adminInviteRequestSchema, req.body);
    if (body.workspaceId) workspaces.get(body.workspaceId);
    const { token } = accounts.createInvite({ ...body, createdBy: s.userId });
    audit.append({
      ...userActor(s.user, req), action: 'admin.invite_created', target: body.email.trim().toLowerCase(), workspaceId: body.workspaceId ?? null,
      details: { isAdmin: body.isAdmin === true, ...(body.workspaceId ? { role: body.role ?? 'member' } : {}) },
    });
    return { link: inviteLink(origin, req, token) };
  });

  scope.put<{ Params: { id: string } }>('/users/:id', async (req) => {
    const s = requireServerAdmin(req);
    const body = parseBody(userUpdateRequestSchema, req.body);
    const { id } = req.params;
    if (id === s.userId && (body.isAdmin === false || body.disabled === true)) throw new PlatformError(403, 'self-change', t().platform.selfChange);
    if (body.disabled !== undefined) {
      accounts.setDisabled(id, body.disabled);
      if (body.disabled) afterUserDisabled(ctx, id);
    }
    if (body.isAdmin !== undefined) accounts.setAdmin(id, body.isAdmin);
    const user = accounts.listUsers().find((u) => u.id === id);
    audit.append({ ...userActor(s.user, req), action: 'admin.user_updated', target: user?.email ?? id, details: { ...body } });
    return user;
  });

  scope.post<{ Params: { id: string } }>('/users/:id/reset-totp', async (req) => {
    const s = requireServerAdmin(req);
    accounts.resetTotp(req.params.id);
    const user = accounts.listUsers().find((u) => u.id === req.params.id);
    audit.append({ ...userActor(s.user, req), action: 'admin.totp_reset', target: user?.email ?? req.params.id });
    return { ok: true };
  });

  scope.get('/workspaces', async (req) => { requireServerAdmin(req); return workspaces.list(); });

  scope.post('/workspaces', async (req) => {
    const s = requireServerAdmin(req);
    const { name } = parseBody(workspaceNameRequestSchema, req.body);
    const ws = workspaces.create(name, s.userId);
    audit.append({ ...userActor(s.user, req), action: 'workspace.created', workspaceId: ws.id, target: ws.name });
    return ws;
  });

  scope.put<{ Params: { id: string } }>('/workspaces/:id', async (req) => {
    const s = requireServerAdmin(req);
    const { name } = parseBody(workspaceNameRequestSchema, req.body);
    const before = workspaces.get(req.params.id);
    const ws = workspaces.rename(req.params.id, name);
    audit.append({ ...userActor(s.user, req), action: 'workspace.renamed', workspaceId: ws.id, target: ws.name, details: { from: before.name } });
    return ws;
  });

  const settings = (): ServerSettings => ({ requireTotp: isTotpRequired(ctx.store), auditRetentionDays: retentionDays(ctx.store) });

  scope.get('/settings', async (req) => { requireServerAdmin(req); return settings(); });

  scope.put('/settings', async (req) => {
    const s = requireServerAdmin(req);
    const body = parseBody(serverSettingsSchema, req.body);
    const before = settings();
    setTotpRequired(ctx.store, body.requireTotp);
    setRetentionDays(ctx.store, body.auditRetentionDays);
    audit.append({ ...userActor(s.user, req), action: 'admin.settings_changed', details: { from: before, to: body } });
    return settings();
  });

  scope.get('/audit', async (req, reply) => {
    const s = requireServerAdmin(req);
    return sendAudit(ctx, req, reply, auditFilter(req), false, s.user);
  });
  scope.get('/audit.csv', async (req, reply) => {
    const s = requireServerAdmin(req);
    return sendAudit(ctx, req, reply, auditFilter(req), true, s.user);
  });
}

/** Routes of `/api/w/:id` run by the platform itself (members, invites, audit); everything else is forwarded (Task 7). */
export function registerWorkspaceAdminRoutes(scope: FastifyInstance, ctx: PlatformContext, origin?: string): void {
  const { accounts, workspaces, audit } = ctx;

  /** A workspace administrator or a server administrator; strangers to the workspace see 404, other members 403. */
  const requireWorkspaceAdmin = (req: FastifyRequest, id: string) => {
    const s = requireTotpIfNeeded(req);
    const role = workspaces.roleOf(s.user, id);
    if (role === null) throw new PlatformError(404, 'not-found', t().errors.notFound);
    if (role !== 'admin' && role !== 'server-admin') throw new PlatformError(403, 'role', t().platform.roleRequired);
    return { s, actor: { isServerAdmin: s.user.isAdmin } };
  };

  scope.get<{ Params: { id: string } }>('/:id/members', async (req) => {
    requireWorkspaceAdmin(req, req.params.id);
    return workspaces.members(req.params.id);
  });

  scope.put<{ Params: { id: string; userId: string } }>('/:id/members/:userId', async (req) => {
    const { s, actor } = requireWorkspaceAdmin(req, req.params.id);
    const { role } = parseBody(memberRoleRequestSchema, req.body);
    // New members arrive through invites; only a server admin may add someone directly. Same answer for unknown users.
    if (!actor.isServerAdmin && !workspaces.members(req.params.id).some((m) => m.userId === req.params.userId)) {
      throw new PlatformError(404, 'not-found', t().errors.notFound);
    }
    workspaces.setMember(req.params.id, req.params.userId, role, actor);
    audit.append({ ...userActor(s.user, req), action: 'workspace.member_set', workspaceId: req.params.id, target: req.params.userId, details: { role } });
    return { ok: true };
  });

  scope.delete<{ Params: { id: string; userId: string } }>('/:id/members/:userId', async (req) => {
    const { s, actor } = requireWorkspaceAdmin(req, req.params.id);
    workspaces.removeMember(req.params.id, req.params.userId, actor);
    afterMemberRemoved(ctx, req.params.id, req.params.userId);
    audit.append({ ...userActor(s.user, req), action: 'workspace.member_removed', workspaceId: req.params.id, target: req.params.userId });
    return { ok: true };
  });

  scope.post<{ Params: { id: string } }>('/:id/invites', async (req): Promise<InviteLinkResponse> => {
    const { s } = requireWorkspaceAdmin(req, req.params.id);
    const body = parseBody(workspaceInviteRequestSchema, req.body);
    workspaces.get(req.params.id);
    const { token } = accounts.createInvite({ email: body.email, workspaceId: req.params.id, role: body.role, createdBy: s.userId });
    audit.append({
      ...userActor(s.user, req), action: 'admin.invite_created', workspaceId: req.params.id, target: body.email.trim().toLowerCase(), details: { role: body.role },
    });
    return { link: inviteLink(origin, req, token) };
  });

  // The workspace is fixed by the path: a `workspaceId` in the query is ignored.
  scope.get<{ Params: { id: string } }>('/:id/audit', async (req, reply) => {
    const { s } = requireWorkspaceAdmin(req, req.params.id);
    return sendAudit(ctx, req, reply, { ...auditFilter(req), workspaceId: req.params.id }, false, s.user);
  });
  scope.get<{ Params: { id: string } }>('/:id/audit.csv', async (req, reply) => {
    const { s } = requireWorkspaceAdmin(req, req.params.id);
    return sendAudit(ctx, req, reply, { ...auditFilter(req), workspaceId: req.params.id }, true, s.user);
  });
}
