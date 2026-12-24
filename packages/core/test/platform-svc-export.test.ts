// @vitest-environment node
/**
 * Service API phase 1, Task 6 (spec §4, export): a version of the client's creative exported as a job, its files (slide,
 * format, signed link, sha256, size, 24 h expiry) in `GET /jobs/:j`. A runner the test drives (never a real Claude) makes the
 * creatives; a fake render engine writes the renders; the links are fetched through the platform like any client would.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scaledSize } from '@motion-studio/shared';
import { noteCoreTemp } from '../src/core-temps.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { parseStudioBlock } from '../src/creatives/prompt.ts';
import { Git } from '../src/git.ts';
import { NoMediaTools } from '../src/media/media-tools.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { ServerJobGate } from '../src/platform/server-job-gate.ts';
import { ServiceClients } from '../src/platform/svc/clients.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import type { RenderCompositionOptions, RenderEngine, RenderResult } from '../src/render/renderer.ts';
import { ControlledRunner, type ControlledRun } from './helpers/controlled-runner.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const PW = 'correct horse battery';
const DAY = 24 * 60 * 60 * 1000;

let dir: string;
let key: Buffer;
let p: PlatformDb;
let app: FastifyInstance;
let host: WorkspaceHost;
let runner: ControlledRunner;
let n = 0;
let renderCalls: string[];
let renderQualities: unknown[];

/** A render engine that writes a small file per render, its bytes unique to the format and the render. */
const fakeEngine = {
  info: async () => ({ kind: 'injected' }),
  provider: async () => { throw new Error('not used'); },
  frames: async () => ({ frames: [], errors: [] }),
  render: async (o: Omit<RenderCompositionOptions, 'provider'>): Promise<RenderResult> => {
    renderCalls.push(o.format.id);
    renderQualities.push(o.quality);
    const still = !(o.composition.duration > 0);
    const total = still ? 1 : Math.round(o.composition.duration * o.composition.fps);
    const temp = join(dirname(o.out), `.${basename(o.out)}.render-${randomBytes(6).toString('hex')}.tmp`);
    noteCoreTemp(temp);
    const size = still ? { width: o.composition.width, height: o.composition.height } : scaledSize(o.composition, o.short);
    const body = `${still ? 'PNG' : 'MP4'} of ${o.format.id} ${randomBytes(64).toString('hex')}`;
    await writeFile(temp, body);
    await rename(temp, o.out);
    return { file: o.out, sha256: createHash('sha256').update(body).digest('hex'), ...size, durationSec: still ? null : o.composition.duration, frames: total,
      encoder: still ? null : 'libx264', ...(still ? {} : { quality: o.quality ?? 'high' }), audio: false, warnings: [] };
  },
} as unknown as RenderEngine;

/** Builds the server on `dir` (again after a close: a restart on the same data). */
async function boot(): Promise<void> {
  p = openPlatformDb(dir);
  host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key, jobGate: new ServerJobGate({ store: p }),
    baseDeps: {
      git: new Git(), runner, doctor: async () => [], sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
      render: fakeEngine, media: NoMediaTools, mcpCommand: [process.execPath, join(dir, 'never-started-mcp.mjs')],
      providerHttp: { fetch: (async () => new Response('no', { status: 404 })) as unknown as typeof fetch, lookup: async () => [{ address: '93.184.216.34', family: 4 as const }] },
      fontsHttp: { fetch: async () => new Response('no', { status: 404 }) },
    },
  });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: (e) => { console.error(e); } });
  await app.listen({ port: 0, host: '127.0.0.1' });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-svc-export-'));
  key = randomBytes(32);
  runner = new ControlledRunner();
  renderCalls = [];
  renderQualities = [];
  await boot();
});
afterEach(async () => {
  for (const r of runner.runs) r.end();
  await app?.close();
  p?.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function setup() {
  const acc = new Accounts(p, key);
  const { token } = acc.createInvite({ email: `u${++n}@x.test`, isAdmin: true, createdBy: null });
  const user = (await acc.acceptInvite(token, { name: 'N', password: PW })).user;
  const ws = new Workspaces(p, dir).create('A', user.id).id;
  const clients = new ServiceClients(p.db, key);
  const svc = (k: string) => (method: 'GET' | 'POST', url: string, payload?: unknown) =>
    app.inject({ method, url: `/api/svc/v1${url}`, headers: { authorization: `Bearer ${k}` }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const A = svc(clients.create(ws, 'Trion', user.id, null).key);
  const B = svc(clients.create(ws, 'Other', user.id, null).key);
  return { A, B };
}
type Who = Awaited<ReturnType<typeof setup>>['A'];

/** A composition for each format the run's prompt asks for (a still has no duration); the run ends. */
const finishRun = (run: ControlledRun, still: boolean) => {
  const block = parseStudioBlock(run.req.prompt)!;
  for (const f of block.formats) {
    const d = join(run.req.cwd, f.compositionDir!);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'composition.json'), JSON.stringify({ $schema: 'motion-studio/composition@1', width: f.width, height: f.height, fps: 30, duration: still ? 0 : (block.durationSec ?? 6), background: '#112233', fonts: [], scenes: [], tracks: [] }));
  }
  run.emit({ kind: 'usage', live: false, tokens: { input: 10, output: 100, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.01 });
  run.finish({ write: false });
};

/** The façade's view of a job once it left queued and running (a few calls: the façade's rate limit). */
const settled = async (who: Who, jobId: string, timeout = 30_000) => {
  let view: Record<string, any> = {};
  await vi.waitFor(async () => {
    const r = await who('GET', `/jobs/${jobId}`);
    expect(r.statusCode, r.body).toBe(200);
    view = r.json();
    expect(['queued', 'running']).not.toContain(view.status);
  }, { timeout, interval: 1500 });
  return view;
};

/** A creative of the client, its first turn done: its id and its version 1. */
async function made(who: Who, ref: string, body: Record<string, unknown>) {
  const project = (await who('POST', '/projects', { externalRef: `p-${ref}`, name: `Project ${ref}` })).json().projectId as string;
  const r = await who('POST', `/projects/${project}/creatives`, { externalRef: ref, brief: 'Spring sale', ...body });
  expect(r.statusCode, r.body).toBe(201);
  const { creativeId, jobId } = r.json() as { creativeId: string; jobId: string };
  const still = body.kind !== 'reel';
  finishRun(await runner.next(runner.runs.length), still);
  expect(await settled(who, jobId)).toMatchObject({ status: 'done', versionId: `${creativeId}.v1` });
  return { creativeId, versionId: `${creativeId}.v1` };
}

const download = async (url: string) => {
  const u = new URL(url);
  const r = await app.inject({ method: 'GET', url: `${u.pathname}${u.search}` });
  expect(r.statusCode, r.body).toBe(200);
  return r.rawPayload;
};
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

describe('export', () => {
  it('a 3-slide carousel: files for slides 1, 2, 3 in order, each sha256 that of the bytes its link serves, links for 24 hours', async () => {
    const { A, B } = await setup();
    const { creativeId, versionId } = await made(A, 'post-1', { kind: 'carousel', format: 'instagram-post-4x5', slides: [{ title: 'Spring' }, { title: 'Sale' }, { title: 'Shop now' }] });
    const start = Date.now();
    const started = await A('POST', `/creatives/${creativeId}/export`, { versionId });
    expect(started.statusCode, started.body).toBe(202);
    const { jobId } = started.json() as { jobId: string };
    expect(jobId).toMatch(/^j_/);
    expect((await B('GET', `/jobs/${jobId}`)).statusCode).toBe(404);
    const view = await settled(A, jobId);
    expect(view).toMatchObject({ jobId, status: 'done', creativeId });
    const files = view.files as Array<{ slide: number; format: string; url: string; expiresAt: string; sha256: string; bytes: number }>;
    // The client's post names are the image presets (stills): png files.
    expect(files.map((f) => [f.slide, f.format])).toEqual([[1, 'instagram-image-4x5'], [2, 'instagram-image-4x5@2'], [3, 'instagram-image-4x5@3']]);
    for (const f of files) expect(new URL(f.url).pathname.endsWith('.png')).toBe(true);
    expect(new Set(files.map((f) => f.sha256)).size).toBe(3);
    for (const f of files) {
      const bytes = await download(f.url);
      expect(sha(bytes)).toBe(f.sha256);
      expect(bytes.length).toBe(f.bytes);
      expect(bytes.toString()).toContain(`PNG of ${f.format}`);
      expect(Date.parse(f.expiresAt) - start).toBeGreaterThan(DAY - 60_000);
      expect(Date.parse(f.expiresAt) - Date.now()).toBeLessThanOrEqual(DAY);
    }
    // Asked again, the job answers the same files; another client's creative is not-found.
    expect(((await A('GET', `/jobs/${jobId}`)).json().files as unknown[]).length).toBe(3);
    expect((await B('POST', `/creatives/${creativeId}/export`, { versionId })).statusCode).toBe(404);
  });

  it('an unknown versionId is 404; a version of another creative too; jpg is refused', async () => {
    const { A } = await setup();
    const one = await made(A, 'post-2', { kind: 'single', format: 'instagram-post-1x1' });
    const two = await made(A, 'post-3', { kind: 'single' });
    for (const versionId of [`${one.creativeId}.v9`, `${one.creativeId}.v0`, two.versionId, 'nope']) {
      const r = await A('POST', `/creatives/${one.creativeId}/export`, { versionId });
      expect(r.statusCode, versionId).toBe(404);
      expect(r.json().error.code).toBe('not-found');
    }
    const jpg = await A('POST', `/creatives/${one.creativeId}/export`, { versionId: one.versionId, image: 'jpg' });
    expect(jpg.statusCode).toBe(400);
    expect(jpg.json().error.code).toBe('invalid-request');
    expect((await A('POST', `/creatives/${one.creativeId}/export`, { versionId: one.versionId, quality: 'ultra' })).statusCode).toBe(400);
  });

  it('a single image exports one png, slide null', async () => {
    const { A } = await setup();
    const { creativeId, versionId } = await made(A, 'single-1', { kind: 'single', format: 'instagram-post-1x1' });
    const started = await A('POST', `/creatives/${creativeId}/export`, { versionId });
    expect(started.statusCode, started.body).toBe(202);
    const view = await settled(A, started.json().jobId);
    expect(view.status, JSON.stringify(view)).toBe('done');
    expect(view.files).toHaveLength(1);
    expect(view.files[0]).toMatchObject({ slide: null, format: 'instagram-image-1x1' });
    expect(new URL(view.files[0].url).pathname.endsWith('.png')).toBe(true);
    const bytes = await download(view.files[0].url);
    expect(bytes.toString()).toContain('PNG of instagram-image-1x1');
    expect(sha(bytes)).toBe(view.files[0].sha256);
  });

  it('I3: a done export still reads done with its files after a restart, and its event (sent again by the sweep) is job.done', async () => {
    const { A } = await setup();
    const { creativeId, versionId } = await made(A, 'restart-1', { kind: 'single', format: 'instagram-post-1x1' });
    const started = await A('POST', `/creatives/${creativeId}/export`, { versionId });
    expect(started.statusCode, started.body).toBe(202);
    const jobId = started.json().jobId as string;
    const before = await settled(A, jobId);
    expect(before.status).toBe('done');
    const jobEvents = () => (p.db.prepare("SELECT type, body FROM svc_outbox WHERE type LIKE 'job.%'").all() as Array<{ type: string; body: string }>)
      .map((r): Record<string, any> => ({ type: r.type, ...JSON.parse(r.body) as Record<string, any> })).filter((e) => e.jobId === jobId);
    await vi.waitFor(() => expect(jobEvents().map((e) => e.type)).toEqual(['job.done']), { timeout: 15_000 });
    // As if the server had stopped before the event was written: the sweep after the restart writes it.
    p.db.prepare("DELETE FROM svc_outbox WHERE type LIKE 'job.%'").run();
    p.db.prepare('UPDATE service_objects SET event_at = NULL, settled_seen_at = NULL WHERE public_id = ?').run(jobId);
    for (const r of runner.runs) r.end();
    await app.close();
    p.close();
    runner = new ControlledRunner();
    await boot();
    const after = await A('GET', `/jobs/${jobId}`);
    expect(after.statusCode, after.body).toBe(200);
    expect(after.json()).toMatchObject({ status: 'done', files: [{ slide: null, format: 'instagram-image-1x1' }] });
    expect(after.json().files[0].sha256).toBe(before.files[0].sha256);
    expect(sha(await download(after.json().files[0].url))).toBe(before.files[0].sha256);
    await vi.waitFor(() => expect(jobEvents().map((e) => e.type)).toEqual(['job.done']), { timeout: 15_000 });
    expect(jobEvents()[0]!.files).toHaveLength(1);
  });

  it('a story exports one png (slide null); a facebook-feed-4x5 carousel exports pngs', async () => {
    const { A } = await setup();
    const story = await made(A, 'story-1', { kind: 'story' });
    const sj = await A('POST', `/creatives/${story.creativeId}/export`, { versionId: story.versionId });
    expect(sj.statusCode, sj.body).toBe(202);
    const sv = await settled(A, sj.json().jobId);
    expect(sv.status, JSON.stringify(sv)).toBe('done');
    expect(sv.files).toHaveLength(1);
    expect(sv.files[0]).toMatchObject({ slide: null, format: 'instagram-story-image-9x16' });
    expect(new URL(sv.files[0].url).pathname.endsWith('.png')).toBe(true);
    expect(sha(await download(sv.files[0].url))).toBe(sv.files[0].sha256);
    const fb = await made(A, 'fb-1', { kind: 'carousel', format: 'facebook-feed-4x5', slides: [{ title: 'a' }, { title: 'b' }] });
    const fj = await A('POST', `/creatives/${fb.creativeId}/export`, { versionId: fb.versionId });
    expect(fj.statusCode, fj.body).toBe(202);
    const fv = await settled(A, fj.json().jobId);
    expect(fv.status, JSON.stringify(fv)).toBe('done');
    expect(fv.files.map((f: { slide: number; format: string; url: string }) => [f.slide, f.format, new URL(f.url).pathname.endsWith('.png')])).toEqual([[1, 'instagram-image-4x5', true], [2, 'instagram-image-4x5@2', true]]);
    expect((await A('GET', `/creatives/${fb.creativeId}`)).json()).toMatchObject({ format: 'facebook-feed-4x5', slides: 2 });
  });

  it('a carousel version without its middle slide reports slides 1 and 3', async () => {
    const { A } = await setup();
    const { creativeId, versionId } = await made(A, 'post-gap', { kind: 'carousel', slides: [{ title: 'a' }, { title: 'b' }, { title: 'c' }] });
    // The version lacks its middle slide (as a creative whose slide 2 was removed would).
    const o = p.db.prepare('SELECT workspace_id, project_slug, internal_id FROM service_objects WHERE public_id = ?').get(creativeId) as { workspace_id: string; project_slug: string; internal_id: string };
    const store = new CreativeStore(join(dir, 'workspaces', o.workspace_id, 'projects', o.project_slug));
    const middle = 'instagram-image-4x5@2';
    const manifest = join(store.outputsDir(o.internal_id, 1), 'manifest.json');
    const m = JSON.parse(readFileSync(manifest, 'utf8')) as { compositions: Array<{ format: string }>; renders: Array<{ format: string }> };
    writeFileSync(manifest, JSON.stringify({ ...m, compositions: m.compositions.filter((c) => c.format !== middle), renders: m.renders.filter((c) => c.format !== middle) }));
    rmSync(join(store.outputsDir(o.internal_id, 1), 'compositions', middle), { recursive: true, force: true });
    await store.updateVersion(o.internal_id, 1, (v) => ({ ...v, compositions: v.compositions!.filter((c) => c.format !== middle), outputs: v.outputs.filter((x) => x.format !== middle) }));
    const started = await A('POST', `/creatives/${creativeId}/export`, { versionId });
    expect(started.statusCode, started.body).toBe(202);
    const view = await settled(A, started.json().jobId);
    expect(view.status, JSON.stringify(view)).toBe('done');
    expect(view.files.map((f: { slide: number; format: string }) => [f.slide, f.format])).toEqual([[1, 'instagram-image-4x5'], [3, 'instagram-image-4x5@3']]);
  });

  it('a reel: one mp4 with slide null, at the quality asked for', async () => {
    const { A } = await setup();
    const { creativeId, versionId } = await made(A, 'reel-1', { kind: 'reel', scenes: [{ title: 'Open' }] });
    const started = await A('POST', `/creatives/${creativeId}/export`, { versionId, video: 'mp4', quality: 'standard' });
    expect(started.statusCode, started.body).toBe(202);
    const view = await settled(A, started.json().jobId);
    expect(view.status, JSON.stringify(view)).toBe('done');
    expect(view.files).toHaveLength(1);
    expect(renderQualities.at(-1)).toBe('standard');
    expect(view.files[0]).toMatchObject({ slide: null, format: 'instagram-reel-9x16' });
    const bytes = await download(view.files[0].url);
    expect(bytes.toString()).toContain('MP4 of instagram-reel-9x16');
    expect(new URL(view.files[0].url).pathname.endsWith('.mp4')).toBe(true);
    expect(sha(bytes)).toBe(view.files[0].sha256);
  });
});
