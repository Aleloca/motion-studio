import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  adminInviteRequestSchema, auditQuerySchema, memberRoleRequestSchema, serverSettingsSchema, userUpdateRequestSchema,
  workspaceInviteRequestSchema, workspaceNameRequestSchema, type AuditEntryInput, type InviteLinkResponse, type ServerSettings,
  type AgentServerStatus, type StorageStatus, type User,
} from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { retentionDays, setRetentionDays, type AuditFilter } from './audit.ts';
import { parseBody, type PlatformContext } from './auth-routes.ts';
import { StorageUnavailableError, type StorageService } from './storage/storage-service.ts';
import { actsAsServerAdmin, isTotpRequired, PlatformError, requireServerAdmin, requireTotpIfNeeded, setTotpRequired } from './guards.ts';

const CSV_MAX_ROWS = 10_000;

const STORAGE_OFF: StorageStatus = {
  configured: false, endpoint: null, bucket: null, held: false, units: 0, synced: 0, pending: 0, failing: 0, failingUnits: [],
  oldestUnsyncedAt: null, lastSyncAt: null, lastError: null, lastBackup: null, backupError: null,
};

/** `workspaces/<id>[/root | /projects/<slug>]` as `<workspace name>` or `<workspace name> / <slug>` (the id when the workspace is gone). */
function unitLabel(unit: string, names: Map<string, string>): string {
  const m = /^workspaces\/([^/]+)(?:\/root|\/projects\/([^/]+))?$/.exec(unit);
  if (!m) return unit;
  const name = names.get(m[1]!) ?? m[1]!;
  return m[2] ? `${name} / ${m[2]}` : name;
}

const userActor = (user: Pick<User, 'id' | 'email'>, req: FastifyRequest): Pick<AuditEntryInput, 'actorType' | 'actorId' | 'actorLabel' | 'ip'> =>
  ({ actorType: 'user', actorId: user.id, actorLabel: user.email, ip: req.ip });

/** `<origin>/invite/<token>`: the configured origin, otherwise the request's own scheme and `Host`. */
function inviteLink(origin: string | undefined, req: FastifyRequest, token: string): string {
  const base = origin ? new URL(origin).origin : `${req.protocol}://${req.headers.host ?? 'localhost'}`;
  return `${base}/invite/${token}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = () => new PlatformError(400, 'invalid-request', t().platform.invalidRequest);

/**
 * The audit query's filter; `workspaceId` is a workspace's UUID, or `none` for the server-wide entries only. `fixed`: the
 * workspace of the path (a workspace's own audit), which replaces whatever the query says.
 */
function auditFilter(req: FastifyRequest, fixed?: string): AuditFilter {
  const q = auditQuerySchema.safeParse(req.query ?? {});
  if (!q.success) throw invalid();
  const { workspaceId, ...rest } = q.data;
  if (fixed !== undefined) return { ...rest, workspaceId: fixed };
  if (workspaceId === undefined) return rest;
  if (workspaceId === 'none') return { ...rest, workspaceId: null };
  if (!UUID.test(workspaceId)) throw invalid();
  return { ...rest, workspaceId };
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
  // Cut at the cap exactly; older entries left out make the export `truncated` (said in its audit entry and a header).
  const truncated = rows.length > CSV_MAX_ROWS || (rows.length === CSV_MAX_ROWS && page.nextBefore !== null);
  rows.length = Math.min(rows.length, CSV_MAX_ROWS);
  ctx.audit.append({
    ...userActor(user, req), action: 'audit.exported', workspaceId: filter.workspaceId ?? null,
    details: { rows: rows.length, ...(truncated ? { truncated: true } : {}) },
  });
  const day = new Date(ctx.now()).toISOString().slice(0, 10);
  if (truncated) reply.header('X-Truncated', '1');
  return reply
    .header('Content-Type', 'text/csv; charset=utf-8')
    .header('Content-Disposition', `attachment; filename="audit-${day}.csv"`)
    .send(ctx.audit.toCsv(rows));
}

// One helper per action: a user who loses access loses their live sockets at once (their next request is refused anyway),
// and their locks (Task 8), so nobody waits 2 minutes for them to expire.
function afterMemberRemoved(ctx: PlatformContext, workspaceId: string, userId: string): void {
  ctx.closeSocketsOf?.(userId, workspaceId);
  ctx.releaseLocksOf?.(userId, workspaceId);
}
function afterUserDisabled(ctx: PlatformContext, userId: string): void {
  ctx.pluginTokens.revokeAllOf(userId);
  ctx.closeSocketsOf?.(userId);
  ctx.releaseLocksOf?.(userId);
}

/** Routes of `/api/admin` (server administrators). `scope` already carries the prefix and the sign-in guards. */
export function registerAdminRoutes(
  scope: FastifyInstance, ctx: PlatformContext, origin?: string, storage?: StorageService, agentStatus?: () => Promise<AgentServerStatus>,
): void {
  const { accounts, workspaces, audit } = ctx;

  scope.get('/users', async (req) => { requireServerAdmin(req); return accounts.listUsers(); });

  scope.post('/invites', async (req): Promise<InviteLinkResponse> => {
    const s = requireServerAdmin(req);
    const body = parseBody(adminInviteRequestSchema, req.body);
    // A role means a workspace: alone it would be silently dropped.
    if (body.role !== undefined && !body.workspaceId) throw invalid();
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
    // Both changes or neither (one transaction); the sockets are closed once it is committed.
    accounts.updateUser(id, body);
    if (body.disabled) afterUserDisabled(ctx, id);
    const user = accounts.listUsers().find((u) => u.id === id);
    audit.append({ ...userActor(s.user, req), action: 'admin.user_updated', target: user?.email ?? id, details: { ...body } });
    return user;
  });

  scope.post<{ Params: { id: string } }>('/users/:id/reset-totp', async (req) => {
    const s = requireServerAdmin(req);
    accounts.resetTotp(req.params.id);
    // The user's plugin tokens go with the factor: enrolling a new one later must not revive them.
    ctx.pluginTokens.revokeAllOf(req.params.id);
    const user = accounts.listUsers().find((u) => u.id === req.params.id);
    audit.append({ ...userActor(s.user, req), action: 'admin.totp_reset', target: user?.email ?? req.params.id });
    return { ok: true };
  });

  scope.get('/workspaces', async (req) => { requireServerAdmin(req); return workspaces.list(); });

  // Server phase 3: the bucket mirror and the database backups. Never the credentials (the service does not hold them).
  scope.get('/storage', async (req): Promise<StorageStatus> => {
    requireServerAdmin(req);
    const status = storage?.status() ?? STORAGE_OFF;
    const names = new Map(workspaces.list().map((w) => [w.id, w.name]));
    return { ...status, failingUnits: status.failingUnits.map((f) => ({ ...f, unit: unitLabel(f.unit, names) })) };
  });

  // Task 6: the installed Claude Code and whether agent runs can be isolated (no run starts without it).
  scope.get('/agents', async (req): Promise<AgentServerStatus> => {
    requireServerAdmin(req);
    return agentStatus ? agentStatus() : { claudeVersion: null, isolation: { available: false, reason: t().platform.workspacesUnavailable } };
  });

  scope.post('/storage/backup', async (req) => {
    const s = requireServerAdmin(req);
    try {
      const { at, size } = await (storage ? storage.backupNow() : Promise.reject(new StorageUnavailableError('storage-off')));
      audit.append({ ...userActor(s.user, req), action: 'storage.backup', details: { size } });
      return { at, size };
    } catch (err) {
      if (err instanceof StorageUnavailableError) {
        throw new PlatformError(409, err.code, err.code === 'storage-off' ? t().platform.storageOff : t().platform.storageHeld);
      }
      throw err;
    }
  });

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
    // A server admin's role holds for any id: an unknown workspace is 404 for them too (members, invites, audit).
    try { workspaces.get(id); } catch { throw new PlatformError(404, 'not-found', t().errors.notFound); }
    if (role !== 'admin' && role !== 'server-admin') throw new PlatformError(403, 'role', t().platform.roleRequired);
    return { s, actor: { isServerAdmin: actsAsServerAdmin(req) } };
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
    // A viewer never holds a lock (Task 8).
    if (role === 'viewer') ctx.releaseLocksOf?.(req.params.userId, req.params.id);
    audit.append({ ...userActor(s.user, req), action: 'workspace.member_set', workspaceId: req.params.id, target: req.params.userId, details: { role } });
    return { ok: true };
  });

  scope.delete<{ Params: { id: string; userId: string } }>('/:id/members/:userId', async (req) => {
    const { s, actor } = requireWorkspaceAdmin(req, req.params.id);
    // Nobody to remove: 404 (as for an unknown user), nothing audited, no sockets closed.
    if (!workspaces.members(req.params.id).some((m) => m.userId === req.params.userId)) {
      throw new PlatformError(404, 'not-found', t().errors.notFound);
    }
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
    return sendAudit(ctx, req, reply, auditFilter(req, req.params.id), false, s.user);
  });
  scope.get<{ Params: { id: string } }>('/:id/audit.csv', async (req, reply) => {
    const { s } = requireWorkspaceAdmin(req, req.params.id);
    return sendAudit(ctx, req, reply, auditFilter(req, req.params.id), true, s.user);
  });
}
