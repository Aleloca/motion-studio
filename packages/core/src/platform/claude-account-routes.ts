import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  claudeAccountAssignSchema, claudeAccountCreateSchema, claudeAccountUpdateSchema, type ClaudeAccountView, type SessionView,
  type WorkspaceClaudeAccount,
} from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { parseBody, type PlatformContext } from './auth-routes.ts';
import type { ClaudeAccountActor, ClaudeAccounts } from './claude-accounts.ts';
import { PlatformError, pluginVia, requireServerAdmin, requireTotpIfNeeded } from './guards.ts';

const actorOf = (s: SessionView, req: FastifyRequest): ClaudeAccountActor => ({ userId: s.user.id, label: s.user.email, ip: req.ip, ...pluginVia(req) });

/**
 * `/api/admin/claude-accounts` and `/api/admin/workspaces/:id/claude-accounts` (server admins only): the only way an
 * account is created, renamed, given a new token, assigned or removed. Answers never carry the token.
 */
export function registerClaudeAccountAdminRoutes(scope: FastifyInstance, claude: ClaudeAccounts): void {
  scope.get('/claude-accounts', async (req): Promise<ClaudeAccountView[]> => {
    requireServerAdmin(req);
    return claude.list();
  });

  scope.post('/claude-accounts', async (req): Promise<ClaudeAccountView> => {
    const s = requireServerAdmin(req);
    const body = parseBody(claudeAccountCreateSchema, req.body);
    return claude.add(body.label, body.kind, body.secret, actorOf(s, req));
  });

  scope.patch<{ Params: { id: string } }>('/claude-accounts/:id', async (req): Promise<ClaudeAccountView> => {
    const s = requireServerAdmin(req);
    const body = parseBody(claudeAccountUpdateSchema, req.body);
    return claude.update(req.params.id, body, actorOf(s, req));
  });

  scope.delete<{ Params: { id: string } }>('/claude-accounts/:id', async (req) => {
    const s = requireServerAdmin(req);
    claude.remove(req.params.id, actorOf(s, req));
    return { ok: true };
  });

  scope.put<{ Params: { id: string } }>('/workspaces/:id/claude-accounts', async (req): Promise<WorkspaceClaudeAccount[]> => {
    const s = requireServerAdmin(req);
    const { accountIds } = parseBody(claudeAccountAssignSchema, req.body);
    claude.assign(req.params.id, accountIds, actorOf(s, req));
    return claude.forWorkspace(req.params.id);
  });
}

/** `GET /api/w/:id/claude-accounts`: the workspace's accounts in order, read-only, for its administrators (and server admins). */
export function registerClaudeAccountWorkspaceRoutes(scope: FastifyInstance, ctx: PlatformContext, claude: ClaudeAccounts): void {
  scope.get<{ Params: { id: string } }>('/:id/claude-accounts', async (req): Promise<WorkspaceClaudeAccount[]> => {
    const s = requireTotpIfNeeded(req);
    const role = ctx.workspaces.roleOf(s.user, req.params.id);
    if (role === null) throw new PlatformError(404, 'not-found', t().errors.notFound);
    try { ctx.workspaces.get(req.params.id); } catch { throw new PlatformError(404, 'not-found', t().errors.notFound); }
    if (role !== 'admin' && role !== 'server-admin') throw new PlatformError(403, 'role', t().platform.roleRequired);
    return claude.forWorkspace(req.params.id);
  });
}
