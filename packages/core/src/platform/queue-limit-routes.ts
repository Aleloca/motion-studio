import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  queueLimitsSchema, workspaceQueueLimitsSchema, type QueueLimits, type SessionView, type WorkspaceQueueLimits, type WorkspaceQueueLimitsView,
} from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { parseBody, type PlatformContext } from './auth-routes.ts';
import { PlatformError, pluginVia, requireServerAdmin, requireTotpIfNeeded } from './guards.ts';
import type { QueueLimitsActor, ServerJobGate } from './server-job-gate.ts';

const actorOf = (s: SessionView, req: FastifyRequest): QueueLimitsActor => ({ userId: s.user.id, label: s.user.email, ip: req.ip, ...pluginVia(req) });

const aboveServer = (max: number) => new PlatformError(400, 'limit-above-server', t().platform.limitAboveServer({ max }));

/**
 * `GET/PUT /api/admin/queue-limits` (server admins, spec §17): the server's limits for agent runs and renders, and the
 * default of every workspace (never above the server's: 400 `limit-above-server`). Each change is audited.
 */
export function registerQueueLimitAdminRoutes(scope: FastifyInstance, gate: ServerJobGate): void {
  scope.get('/queue-limits', async (req): Promise<QueueLimits> => {
    requireServerAdmin(req);
    return gate.limits();
  });

  scope.put('/queue-limits', async (req): Promise<QueueLimits> => {
    const s = requireServerAdmin(req);
    const body = parseBody(queueLimitsSchema, req.body);
    for (const r of ['agent', 'render'] as const) if (body.workspaceDefault[r] > body.server[r]) throw aboveServer(body.server[r]);
    return gate.setLimits(body, actorOf(s, req));
  });
}

/**
 * `GET/PUT /api/w/:id/queue-limits` (workspace admins and server admins): the workspace's own limits, only at or below the
 * server's (400 `limit-above-server`); null goes back to the server's default for workspaces. Members get 403, strangers 404.
 */
export function registerQueueLimitWorkspaceRoutes(scope: FastifyInstance, ctx: PlatformContext, gate: ServerJobGate): void {
  const requireWorkspaceAdmin = (req: FastifyRequest, id: string) => {
    const s = requireTotpIfNeeded(req);
    const role = ctx.workspaces.roleOf(s.user, id);
    if (role === null) throw new PlatformError(404, 'not-found', t().errors.notFound);
    try { ctx.workspaces.get(id); } catch { throw new PlatformError(404, 'not-found', t().errors.notFound); }
    if (role !== 'admin' && role !== 'server-admin') throw new PlatformError(403, 'role', t().platform.roleRequired);
    return s;
  };
  const view = (id: string): WorkspaceQueueLimitsView => {
    const { server, workspaceDefault } = gate.limits();
    return { ...gate.workspaceLimits(id), server, workspaceDefault };
  };

  scope.get<{ Params: { id: string } }>('/:id/queue-limits', async (req): Promise<WorkspaceQueueLimitsView> => {
    requireWorkspaceAdmin(req, req.params.id);
    return view(req.params.id);
  });

  scope.put<{ Params: { id: string } }>('/:id/queue-limits', async (req): Promise<WorkspaceQueueLimitsView> => {
    const s = requireWorkspaceAdmin(req, req.params.id);
    const body: WorkspaceQueueLimits = parseBody(workspaceQueueLimitsSchema, req.body);
    const { server } = gate.limits();
    for (const r of ['agent', 'render'] as const) {
      const v = body[r];
      if (v !== null && v > server[r]) throw aboveServer(server[r]);
    }
    gate.setWorkspaceLimits(req.params.id, body, actorOf(s, req));
    return view(req.params.id);
  });
}
