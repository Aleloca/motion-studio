import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fastify, { type FastifyInstance } from 'fastify';
import { jobRootTag, type JobSummary, type ServerMessage } from '@motion-studio/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '../src/i18n.ts';
import { LocalSyncService, type LocalSyncDeps } from '../src/creatives/local-sync.ts';
import { Git } from '../src/git.ts';
import { projectBusy, type ProjectRemovalHook } from '../src/project-removal.ts';
import { registerProjectRoutes } from '../src/server/project-routes.ts';
import { errorReply } from '../src/server/app.ts';
import { ROUTE_POLICY } from '../src/platform/route-policy.ts';
import { WorkspaceStore } from '../src/workspace-store.ts';

const ROOT = '/srv/ws';
const job = (key: string, state: JobSummary['state']): JobSummary => ({ id: key, key, kind: 'creative', label: key, state, createdAt: '' });

describe('projectBusy', () => {
  const tag = jobRootTag(ROOT);
  it('is true for a queued or running job of the project, whatever its kind', () => {
    expect(projectBusy([job(`creative:${tag}:foo:bar`, 'running')], ROOT, 'foo')).toBe(true);
    expect(projectBusy([job(`brief:${tag}:foo`, 'queued')], ROOT, 'foo')).toBe(true);
  });
  it('is false for another project, another root and ended jobs', () => {
    expect(projectBusy([job(`creative:${tag}:foo-2:bar`, 'running')], ROOT, 'foo')).toBe(false);
    expect(projectBusy([job(`creative:${jobRootTag('/other')}:foo:bar`, 'running')], ROOT, 'foo')).toBe(false);
    expect(projectBusy([job(`creative:${tag}:foo:bar`, 'succeeded')], ROOT, 'foo')).toBe(false);
  });
});

describe('LocalSyncService.isSyncing', () => {
  it('is true from the call to the end of a sync, and false after', async () => {
    let release!: () => void;
    const held = new Promise<string | null>((res) => { release = () => res(null); });
    const done = vi.fn(async () => {});
    const svc = new LocalSyncService({ git: { headOf: () => held }, plugin: { done } } as unknown as LocalSyncDeps);
    const sha = 'a'.repeat(40);
    const p = svc.sync({ root: '/r', projectSlug: 's', projectDir: '/r/s' }, { base: sha, commit: sha, ref: 'refs/incoming/12345678-1234-4234-8234-123456789abc', message: 'm', dryRun: true }, 'en').catch(() => {});
    expect(svc.isSyncing('/r/s')).toBe(true);
    expect(svc.isSyncing('/r/other')).toBe(false);
    release();
    await p;
    expect(svc.isSyncing('/r/s')).toBe(false);
  });
});

describe('DELETE /api/projects/:slug', () => {
  let app: FastifyInstance; let ws: WorkspaceStore; let jobs: JobSummary[]; let syncing: boolean; let sent: ServerMessage[];
  const remove = vi.fn<ProjectRemovalHook['remove']>();
  const build = async (hook: ProjectRemovalHook | undefined) => {
    app = fastify();
    app.setErrorHandler(errorReply);
    registerProjectRoutes(app, {
      requireWorkspace: () => ws, jobKeyOf: () => 'k', broadcast: (m) => sent.push(m),
      removal: { hook, jobs: () => jobs, git: new Git(), actor: () => ({ userId: 'u', label: 'U', role: 'admin' }), isSyncing: () => syncing, forgetCreative: async () => {} },
    });
    await app.ready();
  };
  beforeEach(async () => {
    ws = await WorkspaceStore.open(await mkdtemp(join(tmpdir(), 'ms-rm-')), new Git());
    await ws.createProject({ name: 'Acme' });
    jobs = []; syncing = false; sent = []; remove.mockReset(); remove.mockResolvedValue({ recordId: 'rec-1' });
  });
  afterEach(async () => { await app.close(); });
  const del = (slug = 'acme') => app.inject({ method: 'DELETE', url: `/api/projects/${slug}` });

  it('is 404 for an unknown project', async () => {
    await build({ remove });
    expect((await del('nope')).statusCode).toBe(404);
  });
  it('is 409 trash-unavailable without the hook', async () => {
    await build(undefined);
    const r = await del();
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('trash-unavailable');
    expect(r.json().error).toBe(t().errors.projectTrashUnavailable({ detail: t().errors.trashUnsupported }));
    expect(r.json().error).not.toMatch(/creativ/i);
  });
  it('calls the hook, answers its record id and broadcasts the project', async () => {
    await build({ remove });
    const r = await del();
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ recordId: 'rec-1' });
    expect(remove).toHaveBeenCalledWith({ slug: 'acme', name: 'Acme', projectDir: ws.projectDir('acme'), actor: { userId: 'u', label: 'U', role: 'admin' } });
    expect(sent).toContainEqual({ type: 'project', project: 'acme' });
  });
  it('is 409 project-busy with a running job, and does not call the hook', async () => {
    await build({ remove });
    jobs = [job(`render:${jobRootTag(ws.root)}:acme:c:1`, 'running')];
    const r = await del();
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('project-busy');
    expect(remove).not.toHaveBeenCalled();
  });
  it('is 409 project-busy while the project syncs', async () => {
    await build({ remove });
    syncing = true;
    const r = await del();
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('project-busy');
    expect(remove).not.toHaveBeenCalled();
  });
  it('is workspace-admin in the route policy', () => {
    expect(ROUTE_POLICY['DELETE /api/projects/:slug']).toBe('workspace-admin');
  });
});
