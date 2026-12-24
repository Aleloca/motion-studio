import type { FastifyInstance, FastifyRequest } from 'fastify';
import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import { linkedCodebaseSchema, projectIconSchema, type JobSummary, type PlatformActor, type ProjectIntegrity, type ServerMessage } from '@motion-studio/shared';
import { z } from 'zod';
import { checkCodebases } from '../codebases.ts';
import { inspectGitSafety } from '../git-safety.ts';
import { activeIntegrityStore, type IntegrityChange, type IntegritySnapshot } from '../project-integrity.ts';
import { CodedError, WorkspaceError, type WorkspaceStore } from '../workspace-store.ts';
import { t } from '../i18n.ts';
import { CreativeStore } from '../creatives/creative-store.ts';
import type { Git } from '../git.ts';
import { projectBusy, type ProjectRemovalHook } from '../project-removal.ts';
import { checkProjectIcon, resolveProjectIcon } from '../project-icon.ts';

const body = z.object({ name: z.string().optional(), description: z.string().max(2000).optional(), linkedCodebases: z.array(linkedCodebaseSchema).max(20).optional(),
  /** Report 44: an image of the library, the initials, or null for the automatic icon. */
  icon: projectIconSchema.nullable().optional() });

/** Identifies the listed state: each listed path with its kind of change and its current content hash. */
const integrityToken = (files: IntegrityChange[], snapshot: IntegritySnapshot) =>
  createHash('sha256').update(JSON.stringify(files.map((f) => [f.path, f.change, snapshot[f.path] ?? null]))).digest('hex');
const acceptBody = z.object({ token: z.string().regex(/^[0-9a-f]{64}$/) });

export function registerProjectRoutes(app: FastifyInstance, ctx: {
  requireWorkspace: () => WorkspaceStore; jobKeyOf: (root: string, slug: string) => string; broadcast: (m: ServerMessage) => void;
  /** True when the request's actor may see the linked folders' names only (their last segment), not the absolute paths. */
  namesOnly?: (req: FastifyRequest) => boolean;
  /** The request's actor behind the platform (absent or null: the local app). */
  actor?: (req: FastifyRequest) => PlatformActor | null;
  /** The platform's record of a service client's project (it outlives edits of project.json). */
  automaticClientOf?: (slug: string) => string | null;
  /** Deleting a project: the platform's hook (absent: refused), the job queue now and the git locks. */
  removal?: { hook: ProjectRemovalHook | undefined; jobs: () => JobSummary[]; git: Git;
    isSyncing: (projectDir: string) => boolean; forgetCreative: (projectDir: string, slug: string) => Promise<void> };
}) {
  /** Archive, unarchive and delete are done from the web app: a person's Claude (the remote MCP) is refused (403). */
  const refusePlugin = (req: FastifyRequest) => {
    if (ctx.actor?.(req)?.via) throw new CodedError(403, t().platform.pluginNotAllowed, 'plugin-not-allowed');
  };
  const integrityOf = async (slug: string) => {
    const ws = ctx.requireWorkspace();
    await ws.getProject(slug);
    const dir = ws.projectDir(slug);
    const status = await activeIntegrityStore().status(dir);
    const gitProblem = await inspectGitSafety(dir);
    const view: ProjectIntegrity = { quarantined: status.quarantined, files: status.files, gitProblem, token: integrityToken(status.files, status.snapshot) };
    return { dir, view, snapshot: status.snapshot };
  };
  /** The project's integrity state (decisions log 141): the quarantine's changed files and any git problem. */
  app.get<{ Params: { slug: string } }>('/api/projects/:slug/integrity', async (req) => (await integrityOf(req.params.slug)).view);
  /**
   * "I made these changes": the user accepts the listed protected files as their own. Refused (409) when the files changed
   * since the list was shown (`token`), and whenever a git problem remains: those are never acceptable, only fixable.
   */
  app.post<{ Params: { slug: string } }>('/api/projects/:slug/integrity/accept', async (req) => {
    const parsed = acceptBody.safeParse(req.body ?? {});
    if (!parsed.success) throw new WorkspaceError(400, t().errors.invalidRequest);
    const { dir, view, snapshot } = await integrityOf(req.params.slug);
    if (view.gitProblem !== null) throw new CodedError(409, view.gitProblem, 'git-unsafe');
    if (view.token !== parsed.data.token) throw new CodedError(409, t().errors.integrityChangedSince, 'integrity-changed');
    if (view.quarantined) await activeIntegrityStore().accept(dir, snapshot);
    ctx.broadcast({ type: 'project', project: req.params.slug });
    return { ...view, quarantined: false, files: [] } satisfies ProjectIntegrity;
  });
  app.put<{ Params: { slug: string } }>('/api/projects/:slug', async (req) => {
    const parsed = body.safeParse(req.body ?? {});
    if (!parsed.success) throw new WorkspaceError(400, t().errors.invalidRequest);
    const ws = ctx.requireWorkspace();
    if (parsed.data.icon) {
      await ws.getProject(req.params.slug);
      await checkProjectIcon(ws.projectDir(req.params.slug), parsed.data.icon);
    }
    const project = await ws.updateProject(req.params.slug, parsed.data);
    ctx.broadcast({ type: 'project', project: req.params.slug });
    return { slug: req.params.slug, project, jobKey: ctx.jobKeyOf(ws.root, req.params.slug), icon: await resolveProjectIcon(ws.projectDir(req.params.slug), project) };
  });
  /** Archive / unarchive: a no-op (no commit, no broadcast) when the project is already in the asked state. */
  for (const archive of [true, false]) {
    app.post<{ Params: { slug: string } }>(`/api/projects/:slug/${archive ? 'archive' : 'unarchive'}`, async (req) => {
      refusePlugin(req);
      const ws = ctx.requireWorkspace();
      const { slug } = req.params;
      let project = await ws.getProject(slug);
      if (archive && (project.automatic || ctx.automaticClientOf?.(slug))) throw new CodedError(409, t().errors.automaticNoTrash, 'automatic-project');
      if ((project.archivedAt !== undefined) !== archive) {
        const jobs = t().jobs;
        project = await ws.updateProject(slug, { archivedAt: archive ? new Date().toISOString() : null },
          archive ? jobs.projectArchivedCommit({ name: project.name }) : jobs.projectUnarchivedCommit({ name: project.name }));
        ctx.broadcast({ type: 'project', project: slug });
      }
      return { slug, project, jobKey: ctx.jobKeyOf(ws.root, slug), icon: await resolveProjectIcon(ws.projectDir(slug), project) };
    });
  }
  /**
   * Deletes the project: its folder goes to the server's Trash through the platform's hook, which answers the record's id.
   * Refused (409) without the hook, and while a job of the project or a sync of it is queued or running (checked again
   * under the project's git lock, where the hook moves the folder: `underLock`). The hook prepares outside that lock.
   */
  app.delete<{ Params: { slug: string } }>('/api/projects/:slug', async (req) => {
    refusePlugin(req);
    const removal = ctx.removal;
    const ws = ctx.requireWorkspace();
    const { slug } = req.params;
    const project = await ws.getProject(slug);
    const errors = t().errors;
    if (project.automatic || ctx.automaticClientOf?.(slug)) throw new CodedError(409, errors.automaticNoTrash, 'automatic-project');
    const hook = removal?.hook;
    if (!removal || !hook) throw new CodedError(409, errors.projectTrashUnavailable({ detail: errors.trashUnsupported }), 'trash-unavailable');
    const dir = ws.projectDir(slug);
    const check = () => {
      if (projectBusy(removal.jobs(), ws.root, slug)) throw new CodedError(409, errors.projectBusy, 'project-busy');
      if (removal.isSyncing(dir)) throw new CodedError(409, errors.projectSyncing, 'project-busy');
    };
    check();
    const creatives = await new CreativeStore(dir).list().catch(() => []);
    const underLock = <T>(fn: () => Promise<T>): Promise<T> => removal.git.exclusive(dir, async () => { check(); return fn(); });
    const { recordId } = await hook.remove({ slug, name: project.name, projectDir: dir, actor: ctx.actor?.(req) ?? null, underLock });
    for (const c of creatives) await removal.forgetCreative(dir, c.slug).catch(() => {});
    ctx.broadcast({ type: 'project', project: slug });
    return { recordId };
  });
  app.get<{ Params: { slug: string } }>('/api/projects/:slug/codebases', async (req) => {
    const project = await ctx.requireWorkspace().getProject(req.params.slug);
    const checks = await checkCodebases(project.linkedCodebases);
    return ctx.namesOnly?.(req) ? checks.map((c) => ({ ...c, path: basename(c.path) })) : checks;
  });
}
