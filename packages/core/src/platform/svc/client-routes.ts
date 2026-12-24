import type { FastifyInstance, FastifyRequest } from 'fastify';
import { serviceClientCreateSchema, serviceClientUpdateSchema, type ServiceClientView } from '@motion-studio/shared';
import { isPrivateHost } from '../../brand/brand-store.ts';
import { t } from '../../i18n.ts';
import { parseBody, userActor, type PlatformContext } from '../auth-routes.ts';
import { PlatformError, requireTotpIfNeeded } from '../guards.ts';
import { z } from 'zod';
import type { ServiceClients } from './clients.ts';
import type { ServiceObjects } from './objects.ts';
import type { SvcPurges } from './purges.ts';
import type { SvcOutbox } from './webhooks.ts';

/** What the client screen's revoke and purge need beside the clients. */
export interface ServiceClientRouteDeps {
  objects: ServiceObjects;
  purges: SvcPurges;
  /** What the client cost its workspace this UTC month, in USD. */
  monthUsd: (c: { id: string; workspaceId: string }) => number;
  /** Cancels these jobs of the workspace (the queued or running ones) as a person's cancel, and waits until they ended. */
  cancelJobs: (workspaceId: string, jobIds: string[]) => Promise<void>;
  /** Logs a server-side failure (never a key, a secret or a client's file name). */
  logError?: (err: unknown) => void;
}

const purgeProjectsBody = z.object({ projectIds: z.array(z.string().min(1).max(100)).min(1).max(500).optional() }).strict();

/**
 * A webhook goes to a public https address only (the core's own safe-URL check for private hosts), on the default port
 * (the safe fetch that sends it allows no other: `:443` is normalized away, any other port is refused here).
 */
function checkWebhookUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  let u: URL | undefined;
  try { u = new URL(raw); } catch { /* invalid */ }
  if (!u || u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.port !== '' || isPrivateHost(u.hostname)) {
    throw new PlatformError(400, 'webhook-url', t().platform.serviceWebhookUrlInvalid);
  }
  return u.href;
}

/**
 * `/api/w/:id/service-clients` (workspace administrators): the platforms that call the service API with their own key.
 * The key and the webhook secret are in the answer that makes them, once; no other answer carries them.
 */
export function registerServiceClientRoutes(scope: FastifyInstance, ctx: PlatformContext, clients: ServiceClients, outbox: SvcOutbox, svc: ServiceClientRouteDeps): void {
  const requireAdmin = (req: FastifyRequest, id: string) => {
    const s = requireTotpIfNeeded(req);
    const role = ctx.workspaces.roleOf(s.user, id);
    if (role === null) throw new PlatformError(404, 'not-found', t().errors.notFound);
    try { ctx.workspaces.get(id); } catch { throw new PlatformError(404, 'not-found', t().errors.notFound); }
    if (role !== 'admin' && role !== 'server-admin') throw new PlatformError(403, 'role', t().platform.roleRequired);
    return s;
  };
  const clientOf = (ws: string, id: string) => {
    const c = clients.get(id);
    if (!c || c.workspaceId !== ws) throw new PlatformError(404, 'not-found', t().errors.notFound);
    return c;
  };
  const record = (req: FastifyRequest, s: ReturnType<typeof requireAdmin>, ws: string, action: string, target: string, name: string) => {
    ctx.audit.append({ ...userActor(s.user, req), action, workspaceId: ws, target, details: { name } });
  };
  const view = (c: ReturnType<typeof clientOf>): ServiceClientView => ({
    ...c,
    monthUsd: svc.monthUsd(c),
    projectCount: svc.objects.listForClient(c.id, 'project').filter((o) => o.workspaceId === c.workspaceId).length,
    failedEvents: outbox.failedCount(c.id),
  });

  scope.get<{ Params: { id: string } }>('/:id/service-clients', async (req): Promise<ServiceClientView[]> => {
    requireAdmin(req, req.params.id);
    return clients.list(req.params.id).map(view);
  });

  scope.post<{ Params: { id: string } }>('/:id/service-clients', async (req) => {
    const s = requireAdmin(req, req.params.id);
    const body = parseBody(serviceClientCreateSchema, req.body);
    const webhookUrl = checkWebhookUrl(body.webhookUrl);
    const made = clients.create(req.params.id, body.name, s.user.id, webhookUrl);
    record(req, s, req.params.id, 'service_client.created', made.client.id, made.client.name);
    return { client: view(made.client), key: made.key, webhookSecret: made.webhookSecret };
  });

  scope.patch<{ Params: { id: string; cid: string } }>('/:id/service-clients/:cid', async (req): Promise<ServiceClientView> => {
    const s = requireAdmin(req, req.params.id);
    const c = clientOf(req.params.id, req.params.cid);
    const body = parseBody(serviceClientUpdateSchema, req.body);
    clients.setWebhookUrl(c.id, checkWebhookUrl(body.webhookUrl));
    record(req, s, req.params.id, 'service_client.updated', c.id, c.name);
    return view(clients.get(c.id)!);
  });

  scope.post<{ Params: { id: string; cid: string } }>('/:id/service-clients/:cid/rotate-key', async (req) => {
    const s = requireAdmin(req, req.params.id);
    const c = clientOf(req.params.id, req.params.cid);
    if (c.revokedAt !== null) throw new PlatformError(409, 'service-client-revoked', t().platform.serviceClientRevoked);
    const { key } = clients.rotateKey(c.id);
    record(req, s, req.params.id, 'service_client.rotated', c.id, c.name);
    return { client: view(clients.get(c.id)!), key };
  });

  scope.post<{ Params: { id: string; cid: string } }>('/:id/service-clients/:cid/rotate-webhook-secret', async (req) => {
    const s = requireAdmin(req, req.params.id);
    const c = clientOf(req.params.id, req.params.cid);
    if (c.revokedAt !== null) throw new PlatformError(409, 'service-client-revoked', t().platform.serviceClientRevoked);
    const { webhookSecret } = clients.rotateWebhookSecret(c.id);
    record(req, s, req.params.id, 'service_client.webhook_secret_rotated', c.id, c.name);
    return { client: view(clients.get(c.id)!), webhookSecret };
  });

  // Spec §8: the events given up after 24 hours of failed deliveries, the latest first (each with the body that was sent).
  scope.get<{ Params: { id: string; cid: string } }>('/:id/service-clients/:cid/failed-events', async (req) => {
    requireAdmin(req, req.params.id);
    const c = clientOf(req.params.id, req.params.cid);
    return {
      events: outbox.failed(c.id).map((r) => ({
        eventId: r.eventId, type: r.type, createdAt: new Date(r.createdAt).toISOString(), attempts: r.attempts,
        failedAt: new Date(r.failedAt!).toISOString(), lastError: r.lastError, event: JSON.parse(r.body) as unknown,
      })),
    };
  });

  // Spec §1: revoking stops the key at once and cancels the client's running jobs (a person's cancel: a paid clip that still
  // arrives is kept, as today). Its projects stay, until an admin purges them (below).
  scope.delete<{ Params: { id: string; cid: string } }>('/:id/service-clients/:cid', async (req) => {
    const s = requireAdmin(req, req.params.id);
    const c = clientOf(req.params.id, req.params.cid);
    clients.revoke(c.id);
    record(req, s, req.params.id, 'service_client.revoked', c.id, c.name);
    const jobs = svc.objects.listForClient(c.id, 'job').filter((o) => o.workspaceId === c.workspaceId).map((o) => o.internalId);
    // The key is revoked already: a job slow to stop (past the cancel's wait) is no failure of the revoke (M6).
    if (jobs.length > 0) {
      try { await svc.cancelJobs(c.workspaceId, jobs); } catch (err) {
        svc.logError?.(err);
        return { ok: true, jobsStillStopping: true };
      }
    }
    return { ok: true };
  });

  // Spec §1, §7: an admin purges a client's projects (revoked or not), all of them or `projectIds`. Each is a purge job: the
  // answer lists the ones done within the wait (`purged`) and the ones still running (`pending`, with the job).
  scope.post<{ Params: { id: string; cid: string } }>('/:id/service-clients/:cid/purge-projects', async (req) => {
    const s = requireAdmin(req, req.params.id);
    const c = clientOf(req.params.id, req.params.cid);
    const body = parseBody(purgeProjectsBody, req.body);
    const targets = body.projectIds
      ? body.projectIds.map((id) => {
        const o = svc.objects.getAny(c.id, 'project', id);
        if (!o || o.workspaceId !== c.workspaceId) throw new PlatformError(404, 'not-found', t().errors.notFound);
        return o;
      })
      : svc.objects.listForClient(c.id, 'project').filter((o) => o.workspaceId === c.workspaceId);
    const actor = userActor(s.user, req);
    const deadline = Date.now() + svc.purges.waitMs;
    const started = await Promise.all(targets.map(async (o) => ({ o, run: o.purgedAt === null ? await svc.purges.start(o, actor) : null })));
    ctx.audit.append({ ...actor, action: 'service_client.projects_purged', workspaceId: req.params.id, target: c.id, details: { projectIds: targets.map((o) => o.publicId) } });
    const projects = [];
    for (const { o, run } of started) {
      if (!run) { projects.push({ projectId: o.publicId, status: 'purged' as const }); continue; }
      const outcome = await Promise.race([
        run.done.then(() => 'purged' as const, (err: unknown) => (err instanceof Error && (err as { apiCode?: string }).apiCode === 'purge-incomplete' ? 'incomplete' as const : 'failed' as const)),
        new Promise<'pending'>((ok) => { setTimeout(() => ok('pending'), Math.max(0, deadline - Date.now())).unref(); }),
      ]);
      projects.push({ projectId: o.publicId, status: outcome, ...(outcome === 'purged' ? {} : { jobId: run.jobId }) });
    }
    return { projects };
  });
}
