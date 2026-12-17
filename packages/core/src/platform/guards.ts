import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PlatformActor, SessionView, User, WorkspaceRole } from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { WorkspaceError } from '../workspace-store.ts';
import { auditActorOf, clientOf, type PluginVia } from './audit.ts';
import type { PlatformDb } from './db.ts';
import type { PluginTokens } from './plugin-tokens.ts';
import type { Workspaces } from './workspaces.ts';

export type PlatformErrorCode =
  | 'signed-out' | '2fa-required' | '2fa-pending' | 'not-admin' | 'cross-origin' | 'rate-limited'
  | 'invalid-request' | 'not-found' | 'role' | 'self-change' | 'workspaces-unavailable'
  | 'storage-off' | 'storage-held' | 'limit-above-server' | 'locked' | 'agent-running' | 'no-takeover'
  | 'review-not-found' | 'review-link-exists' | 'review-read-only' | 'review-round-closed' | 'review-not-yours'
  | 'review-too-many-notes' | 'review-no-link' | 'review-media-expired' | 'invalid-redirect' | 'invalid-client' | 'totp-required' | 'bad-totp'
  | 'plugin-signed-out' | 'plugin-not-allowed' | 'plugin-viewer' | 'git-unavailable' | 'git-unsafe'
  | 'workspace-gone' | 'name-mismatch' | 'trash-busy' | 'connector-not-allowed' | 'mcp-not-allowed';

/** A refusal of the platform itself (guards, validation), sent as `{ code, error }`. */
export class PlatformError extends WorkspaceError {
  constructor(
    status: 400 | 401 | 403 | 404 | 409 | 423 | 429 | 503, public readonly platformCode: PlatformErrorCode, message: string,
    public readonly retryAfterSec?: number,
  ) {
    super(status, message);
    this.name = 'PlatformError';
  }
}

/**
 * The plugin token a request signed in with (phase 7), or the remote MCP's connection an in-process call acts for (`via:
 * 'mcp'`: `tokenId` the connection's id, `tokenName` its client's name).
 */
export interface PluginSignIn {
  tokenId: string;
  tokenName: string;
  via: 'plugin' | 'mcp';
}

/**
 * What the platform knows about the request's sender, set before any route runs: from the plugin's `Authorization: Bearer`
 * token when there is one, otherwise from the `ms_session` cookie.
 */
export interface PlatformRequestState {
  session: SessionView | null;
  /** The raw session id from the cookie, when it names a live session (logout, password change, TOTP step). */
  sessionId: string | null;
  /** `server_settings.require_totp`, read only for requests with a session. */
  totpRequired: boolean;
  /**
   * Set when the request signed in with a plugin token, or is a remote MCP tool's in-process call (its `session` is the
   * token's or the connection's user, `sessionId` null).
   */
  plugin: PluginSignIn | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    platform: PlatformRequestState;
  }
}

// ---- session cookie (parsed and written inline: no cookie plugin) ----

export const SESSION_COOKIE = 'ms_session';
const SESSION_ID = /^[A-Za-z0-9_-]{43}$/;

/** The session id in a Cookie header, or null (absent or not shaped like one). */
export function readSessionCookie(header: string | undefined): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    const value = part.slice(eq + 1).trim();
    return SESSION_ID.test(value) ? value : null;
  }
  return null;
}

export function sessionCookie(value: string, maxAgeSec: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}${secure ? '; Secure' : ''}`;
}

// ---- plugin token (phase 7) ----

/** The token of an `Authorization: Bearer …` header (possibly empty); undefined when the request sends no Bearer header. */
export function readBearer(header: string | undefined): string | undefined {
  const m = /^Bearer(?:[ \t]+(.*))?$/i.exec(header?.trim() ?? '');
  return m ? (m[1] ?? '').trim() : undefined;
}

/** The plugin's sign-in with a token: its user and the token, or 401 `plugin-signed-out` (unknown, revoked, expired, user disabled or without 2FA). */
export function pluginSignIn(tokens: PluginTokens, raw: string): { user: User; plugin: PluginSignIn; expiresAt: number } {
  const v = tokens.verify(raw);
  if (!v) throw new PlatformError(401, 'plugin-signed-out', t().platform.pluginSignedOut);
  return { user: v.user, plugin: { tokenId: v.tokenId, tokenName: v.tokenName, via: 'plugin' }, expiresAt: v.expiresAt };
}

/**
 * The role a plugin or remote MCP request acts with in a workspace, from the user's role there (`Workspaces.roleOf`): the
 * membership role, and a server admin who is not a member acts as a workspace admin (never with a server admin's reach). A
 * viewer cannot work from Claude Code: 403 `plugin-viewer`. Through the remote MCP a viewer stays a viewer (spec §5.1: they
 * read, and the route policy refuses their writes as the UI's).
 */
export function pluginRole(role: WorkspaceRole | 'server-admin', via: 'plugin' | 'mcp' = 'plugin'): WorkspaceRole {
  if (role === 'viewer' && via === 'plugin') throw new PlatformError(403, 'plugin-viewer', t().platform.pluginViewer);
  return role === 'server-admin' ? 'admin' : role;
}

/**
 * A plugin (or remote MCP) request's actor in a workspace (`via` the sign-in's) and the role the route policy checks: 404
 * for a workspace that does not exist or a stranger to it, 403 `plugin-viewer` for a viewer of the plugin.
 */
export function pluginWorkspaceActor(
  workspaces: Pick<Workspaces, 'roleOf' | 'get'>, user: User, workspaceId: string, plugin: PluginSignIn,
): { actor: PlatformActor; policyRole: WorkspaceRole } {
  const role = workspaces.roleOf(user, workspaceId);
  if (role === null) throw new PlatformError(404, 'not-found', t().errors.notFound);
  try { workspaces.get(workspaceId); } catch { throw new PlatformError(404, 'not-found', t().errors.notFound); }
  const policyRole = pluginRole(role, plugin.via);
  return { actor: { userId: user.id, label: user.email, role: policyRole, via: plugin.via, tokenName: plugin.tokenName }, policyRole };
}

/**
 * The plugin's mark for the actors a request builds: `{ via: 'plugin', tokenName }` from the plugin, `{ via: 'mcp',
 * tokenName: <client name> }` from the remote MCP, otherwise nothing.
 */
export function pluginVia(req: FastifyRequest): PluginVia {
  const plugin = req.platform?.plugin ?? null;
  return plugin ? { via: plugin.via, tokenName: plugin.tokenName } : {};
}

/**
 * Who an audit row of a signed-in request names, with its address and client: the user (client `browser` or `desktop`),
 * or the plugin (see auditActorOf).
 */
export function requestActor(req: FastifyRequest, user: User) {
  const via = pluginVia(req);
  return { ...auditActorOf({ userId: user.id, label: user.email, ip: req.ip, ...via }), client: clientOf(req.headers['user-agent'], via.via) };
}

/**
 * The role a signed-in request acts with in a workspace where the user's role (`Workspaces.roleOf`) is `role`: a server
 * admin's whenever the user is one, except for a plugin request (see pluginRole).
 */
export function actingRole(req: FastifyRequest, role: WorkspaceRole | 'server-admin'): WorkspaceRole | 'server-admin' {
  if (req.platform.plugin) return pluginRole(role, req.platform.plugin.via);
  return req.platform.session?.user.isAdmin ? 'server-admin' : role;
}

/** Whether the request has a server admin's reach: its user is one and it did not come from the plugin. */
export function actsAsServerAdmin(req: FastifyRequest): boolean {
  return req.platform.session?.user.isAdmin === true && req.platform.plugin === null;
}

/** Where a plugin request may go: the workspace routes, `GET /api/auth/me` and the git routes. */
export function pluginMayReach(method: string, path: string): boolean {
  return /^\/(?:api\/w|git)(?:\/|$)/.test(path) || (method === 'GET' && path === '/api/auth/me');
}

// ---- server settings ----

const REQUIRE_TOTP_KEY = 'require_totp';

export function isTotpRequired(store: PlatformDb): boolean {
  const r = store.db.prepare('SELECT value_json FROM server_settings WHERE key = ?').get(REQUIRE_TOTP_KEY) as { value_json: string } | undefined;
  return r ? JSON.parse(r.value_json) === true : false;
}

export function setTotpRequired(store: PlatformDb, on: boolean): void {
  store.db.prepare(
    `INSERT INTO server_settings (key, value_json) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json`,
  ).run(REQUIRE_TOTP_KEY, JSON.stringify(on));
}

// ---- guards ----

export function requireUser(req: FastifyRequest): SessionView {
  const s = req.platform?.session;
  if (!s) throw new PlatformError(401, 'signed-out', t().platform.signedOut);
  return s;
}

/**
 * 403 `2fa-pending` when the user has TOTP and this session has not given a code yet; 403 `2fa-required` when the server
 * requires a second factor and the user has none.
 */
export function requireTotpIfNeeded(req: FastifyRequest): SessionView {
  const s = requireUser(req);
  const refusal = totpRefusal(s, req.platform.totpRequired);
  if (refusal) throw refusal;
  return s;
}

/** The second-factor refusal of a signed-in session (see requireTotpIfNeeded), or null when it may go on. */
export function totpRefusal(s: SessionView, totpRequired: boolean): PlatformError | null {
  if (s.user.totpEnabled && !s.totpVerified) return new PlatformError(403, '2fa-pending', t().platform.twoFactorPending);
  if (!s.user.totpEnabled && totpRequired) return new PlatformError(403, '2fa-required', t().platform.twoFactorRequired);
  return null;
}

export function requireServerAdmin(req: FastifyRequest): SessionView {
  const s = requireTotpIfNeeded(req);
  if (!s.user.isAdmin) throw new PlatformError(403, 'not-admin', t().platform.notAdmin);
  return s;
}

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Refuses a state-changing request whose `Origin` differs from the server's: `origin` when configured (`PLATFORM_ORIGIN`),
 * otherwise the request's own `Host`. Requests without an `Origin` header pass (not sent by a browser cross-site).
 */
export function originCheck(origin?: string) {
  const expected = origin ? new URL(origin).origin : undefined; // a malformed PLATFORM_ORIGIN fails at start
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    if (!STATE_CHANGING.has(req.method)) return;
    if (!originAllowed(expected, req.headers.origin, req.headers.host)) throw new PlatformError(403, 'cross-origin', t().platform.crossOrigin);
  };
}

/**
 * Whether an `Origin` header is the server's own: `origin` when configured, otherwise the request's `Host`. An absent
 * header passes (browsers always send one cross-site); "null" or garbage never does.
 */
export function originAllowed(origin: string | undefined, given: string | undefined, host: string | undefined): boolean {
  if (given === undefined) return true;
  try {
    const u = new URL(given);
    // Host compared through URL with the Origin's scheme, so a default port written out ("host:80") still matches.
    return origin ? u.origin === new URL(origin).origin : host !== undefined && new URL(`${u.protocol}//${host}`).host === u.host;
  } catch {
    return false;
  }
}

/**
 * An in-memory fixed-window limiter: `rateLimit(key, max, windowMs)` counts one attempt for `key` and throws 429
 * `rate-limited` (with `Retry-After`) past `max` in the window.
 */
export type RateLimit = (key: string, max: number, windowMs: number) => void;

/** Default cap of the limiter's windows: enough for every live client of a server, small enough to stay a few MB. */
export const RATE_LIMIT_MAX_ENTRIES = 10_000;

/**
 * The limiter keeps at most `maxEntries` windows (one per key): past the cap the oldest one (least recently started) is
 * dropped, in O(1) per request, so a flood of distinct keys (spoofed addresses, many emails) cannot grow it without bound.
 */
export function createRateLimit(
  now: () => number = Date.now, opts: { maxEntries?: number } = {},
): RateLimit & { size(): number } {
  const maxEntries = Math.max(1, opts.maxEntries ?? RATE_LIMIT_MAX_ENTRIES);
  // Insertion order = window start order: a new window is (re)inserted at the end, the first key is the oldest.
  const windows = new Map<string, { count: number; resetAt: number }>();
  const limit = (key: string, max: number, windowMs: number) => {
    const at = now();
    let w = windows.get(key);
    if (!w || w.resetAt <= at) {
      windows.delete(key);
      w = { count: 0, resetAt: at + windowMs };
      windows.set(key, w);
      while (windows.size > maxEntries) windows.delete(windows.keys().next().value as string);
    }
    w.count++;
    if (w.count > max) throw new PlatformError(429, 'rate-limited', t().platform.rateLimited, Math.max(1, Math.ceil((w.resetAt - at) / 1000)));
  };
  return Object.assign(limit, { size: () => windows.size });
}
