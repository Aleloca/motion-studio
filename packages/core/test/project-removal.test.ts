import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import {
  briefJobKey, creativeJobKey, exportJobKey, exportRenderJobKey, jobRootTag, renderJobKey, reviewPublishJobKey, subtitlesJobKey,
  videoAnalysisJobKey, type JobSummary, type PlatformActor, type ServerMessage,
} from '@motion-studio/shared';
import { brandJobKey } from '../src/brand/brand-analysis.ts';
import { groupJobKey } from '../src/creatives/group-turn.ts';
import type { CreativeRef } from '../src/creatives/creative-turns.ts';
import { subtitleTranslateJobKey } from '../src/subtitles/translate-job.ts';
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
  const ref: CreativeRef = { root: ROOT, projectSlug: 'foo', creativeSlug: 'bar', projectDir: '/srv/ws/projects/foo' };
  // One case per key builder: every job that writes into the project.
  const builders: [string, (slug: string) => string][] = [
    ['creative turns', (s) => creativeJobKey(ROOT, s, 'bar')],
    ['the brief', (s) => briefJobKey(ROOT, s)],
    ['a render', (s) => renderJobKey(ROOT, s, 'bar', 2)],
    ['an export', (s) => exportJobKey(ROOT, s, 'bar', 'id1')],
    ['an export render', (s) => exportRenderJobKey(ROOT, s, 'bar', 2, 'id1')],
    ['a review publish', (s) => reviewPublishJobKey(ROOT, s, 'bar', 'id1')],
    ['a video analysis', (s) => videoAnalysisJobKey(ROOT, s, 'a'.repeat(64))],
    ['subtitles', (s) => subtitlesJobKey(ROOT, s, 'bar')],
    ['a subtitle translation', (s) => subtitleTranslateJobKey({ ...ref, projectSlug: s }, 'en')],
    ['the brand analysis and asset descriptions', (s) => brandJobKey(ROOT, s)],
    ['a group turn (the coordinator)', (s) => groupJobKey(ROOT, s, 'bar')],
    ['variant directions', (s) => `variant-directions:${creativeJobKey(ROOT, s, 'bar')}`],
    ['the project job', (s) => `project:${jobRootTag(ROOT)}:${s}`],
    ['an asset generation', (s) => `generate:${randomUUID()}:${s}`],
  ];
  for (const [what, keyOf] of builders) {
    it(`sees ${what}, and not another project's`, () => {
      expect(projectBusy([job(keyOf('foo'), 'running')], ROOT, 'foo')).toBe(true);
      expect(projectBusy([job(keyOf('foo'), 'queued')], ROOT, 'foo')).toBe(true);
      expect(projectBusy([job(keyOf('foo-2'), 'running')], ROOT, 'foo')).toBe(false);
      expect(projectBusy([job(keyOf('bar'), 'running')], ROOT, 'foo')).toBe(false);
    });
  }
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
  let app: FastifyInstance; let ws: WorkspaceStore; let jobs: JobSummary[]; let syncing: boolean; let sent: ServerMessage[]; let actor: PlatformActor;
  const remove = vi.fn<ProjectRemovalHook['remove']>();
  const build = async (hook: ProjectRemovalHook | undefined) => {
    app = fastify();
    app.setErrorHandler(errorReply);
    registerProjectRoutes(app, {
      requireWorkspace: () => ws, jobKeyOf: () => 'k', broadcast: (m) => sent.push(m), actor: () => actor,
      removal: { hook, jobs: () => jobs, git: new Git(), isSyncing: () => syncing, forgetCreative: async () => {} },
    });
    await app.ready();
  };
  beforeEach(async () => {
    ws = await WorkspaceStore.open(await mkdtemp(join(tmpdir(), 'ms-rm-')), new Git());
    await ws.createProject({ name: 'Acme' });
    jobs = []; syncing = false; sent = []; actor = { userId: 'u', label: 'U', role: 'admin' };
    remove.mockReset(); remove.mockImplementation(async ({ underLock }) => underLock(async () => ({ recordId: 'rec-1' })));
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
    expect(remove).toHaveBeenCalledWith({ slug: 'acme', name: 'Acme', projectDir: ws.projectDir('acme'), actor: { userId: 'u', label: 'U', role: 'admin' }, underLock: expect.any(Function) });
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
  it('checks again under the git lock: a job that appeared meanwhile refuses the move with 409 project-busy', async () => {
    const moved = vi.fn(async () => ({ recordId: 'rec-1' }));
    remove.mockImplementation(async ({ underLock }) => {
      // The hook's preparation (outside the lock) is where a job may be queued.
      jobs = [job(`group:${creativeJobKey(ws.root, 'acme', 'promo')}`, 'queued')];
      return underLock(moved);
    });
    await build({ remove });
    const r = await del();
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('project-busy');
    expect(moved).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });
  it('runs the move under the project\'s git lock', async () => {
    const git = new Git();
    let held = false;
    remove.mockImplementation(async ({ underLock }) => underLock(async () => {
      // Another git operation of the project waits for the move.
      void git.exclusive(ws.projectDir('acme'), async () => { held = true; });
      await new Promise((r) => setTimeout(r, 20));
      expect(held).toBe(false);
      return { recordId: 'rec-1' };
    }));
    app = fastify();
    app.setErrorHandler(errorReply);
    registerProjectRoutes(app, {
      requireWorkspace: () => ws, jobKeyOf: () => 'k', broadcast: (m) => sent.push(m), actor: () => actor,
      removal: { hook: { remove }, jobs: () => jobs, git, isSyncing: () => syncing, forgetCreative: async () => {} },
    });
    await app.ready();
    expect((await del()).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 10));
    expect(held).toBe(true);
  });
  it('refuses the plugin with 403 plugin-not-allowed on delete, archive and unarchive', async () => {
    await build({ remove });
    actor = { userId: 'u', label: 'U', role: 'admin', via: 'plugin', tokenName: 'laptop' };
    for (const [method, url] of [['DELETE', '/api/projects/acme'], ['POST', '/api/projects/acme/archive'], ['POST', '/api/projects/acme/unarchive']] as const) {
      const r = await app.inject({ method, url });
      expect(r.statusCode, url).toBe(403);
      expect(r.json(), url).toEqual({ code: 'plugin-not-allowed', error: t().platform.pluginNotAllowed });
    }
    expect(remove).not.toHaveBeenCalled();
    expect((await ws.getProject('acme')).archivedAt).toBeUndefined();
  });
  it('is workspace-admin in the route policy', () => {
    expect(ROUTE_POLICY['DELETE /api/projects/:slug']).toBe('workspace-admin');
  });
});
