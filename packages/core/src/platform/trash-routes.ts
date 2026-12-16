import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { t } from '../i18n.ts';
import { parseBody, userActor, type PlatformContext } from './auth-routes.ts';
import { PlatformError, requireServerAdmin } from './guards.ts';
import type { TrashedProject } from './project-trash.ts';
import type { WorkspaceHost } from './workspace-host.ts';

const purgeBodySchema = z.object({ name: z.string() });

/**
 * `/api/admin/trash` (server admins only): the projects' Cestino. The list of deleted projects of every workspace, a restore
 * (into its workspace, under its slug or the first free `<slug>-<n>`) and a permanent delete, which needs the project's
 * name. Restores and purges are audited (`project.restored`, `project.purged`) in the project's workspace.
 */
export function registerTrashRoutes(scope: FastifyInstance, ctx: PlatformContext, host: Pick<WorkspaceHost, 'projectTrash' | 'broadcast' | 'get'>): void {
  const trash = host.projectTrash;

  scope.get('/trash', async (req): Promise<TrashedProject[]> => {
    requireServerAdmin(req);
    return trash.list();
  });

  scope.post<{ Params: { id: string } }>('/trash/:id/restore', async (req): Promise<{ workspaceId: string; slug: string }> => {
    const s = requireServerAdmin(req);
    const id = req.params.id;
    // The workspace's folders are hydrated first (its core built): one the disk lacks comes back from the bucket, so it is
    // not taken for a workspace that no longer exists, and a slug a project holds only in the bucket is not claimed. If
    // that fails, nothing is touched (503). A workspace that no longer exists is refused by the restore (409).
    const rec = trash.get(id);
    if (rec && rec.workspaceName !== null) {
      await host.get(rec.workspaceId).catch(() => {
        throw new PlatformError(503, 'workspaces-unavailable', t().platform.workspacesUnavailable);
      });
    }
    const { ws, slug } = await trash.restore(id);
    ctx.audit.append({ ...userActor(s.user, req), workspaceId: ws, action: 'project.restored', target: slug, details: { recordId: id, slug } });
    host.broadcast(ws, { type: 'project', project: slug });
    return { workspaceId: ws, slug };
  });

  scope.delete<{ Params: { id: string } }>('/trash/:id', async (req, reply) => {
    const s = requireServerAdmin(req);
    const { name } = parseBody(purgeBodySchema, req.body);
    const id = req.params.id;
    const rec = trash.get(id);
    await trash.purge(id, name);
    ctx.audit.append({
      ...userActor(s.user, req), workspaceId: rec?.workspaceId ?? null, action: 'project.purged', target: rec?.slug ?? null,
      details: { recordId: id, name },
    });
    return reply.status(204).send();
  });
}
