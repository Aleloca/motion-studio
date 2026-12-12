// @vitest-environment node
/**
 * Server phase 5, Task 2: publishing a creative for client review. The core job `review-publish` renders what is missing
 * (the export's preparation), refuses a file with problems, copies the files into `outputs/review/<round>/`, waits until
 * the project is in the bucket (`persist`), then records the round through the review seam. A fake render engine, and fake
 * review hooks (the platform's own are tested in platform-review-hooks.test.ts).
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { scaledSize, type FormatPreset, type JobSummary, type ManifestV2, type PlatformActor, type ReviewFile, type ReviewRoundView } from '@motion-studio/shared';
import { AppConfigStore } from '../src/app-config.ts';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { readCompositionFolder } from '../src/compositions/composition-files.ts';
import { noteCoreTemp } from '../src/core-temps.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { ReviewPublishService, type ReviewHooks } from '../src/creatives/review-publish.ts';
import { Git } from '../src/git.ts';
import { t } from '../src/i18n.ts';
import { gateResource } from '../src/jobs/job-gate.ts';
import { JobQueue } from '../src/jobs/job-queue.ts';
import { RenderError } from '../src/render/errors.ts';
import { sweepProjectRenders } from '../src/render/render-sweep.ts';
import type { RenderCompositionOptions, RenderEngine, RenderResult } from '../src/render/renderer.ts';
import { buildServer } from '../src/server/app.ts';
import { testDownloads } from './helpers/downloads.ts';

const ACTOR: PlatformActor = { userId: 'u-ann', label: 'Ann', role: 'member' };
const PRESETS: FormatPreset[] = [
  { id: 'test-wide', channel: 'Test', name: 'Wide', width: 320, height: 180, kind: 'video', extensions: ['mp4'], targetBitrateKbps: 800 },
  { id: 'test-still', channel: 'Test', name: 'Still', width: 320, height: 180, kind: 'image', extensions: ['png', 'jpg'] },
  // A channel limit no render can meet: its output checks fail.
  { id: 'test-tiny', channel: 'Test', name: 'Tiny', width: 320, height: 180, kind: 'video', extensions: ['mp4'], maxFileMB: 0.00001 },
];
const comp = (w: number, h: number, duration: number) => ({
  $schema: 'motion-studio/composition@1', width: w, height: h, fps: 30, duration, background: '#101010', fonts: [],
  scenes: duration > 0 ? [{ id: 's', start: 0, duration }] : [],
  tracks: [{ id: 't', kind: 'visual', clips: [{ id: 'box', type: 'shape', start: 0, duration, props: { x: 10, y: 10, width: 100, height: 50, fill: '#ff0000' } }] }],
});

/** A render engine that writes a small file per render (as export-jobs.test.ts). */
function fakeEngine(): { engine: RenderEngine; calls: RenderCompositionOptions[] } {
  const calls: RenderCompositionOptions[] = [];
  const engine = {
    info: async () => ({ kind: 'injected' }),
    provider: async () => { throw new Error('not used'); },
    render: async (o: Omit<RenderCompositionOptions, 'provider'>): Promise<RenderResult> => {
      calls.push(o as RenderCompositionOptions);
      const still = !(o.composition.duration > 0);
      const total = still ? 1 : Math.round(o.composition.duration * o.composition.fps);
      const temp = join(dirname(o.out), `.${basename(o.out)}.render-${randomBytes(6).toString('hex')}.tmp`);
      noteCoreTemp(temp);
      try {
        if (o.signal.aborted) throw new RenderError('cancelled', 'cancelled');
        const size = still ? { width: o.composition.width, height: o.composition.height } : scaledSize(o.composition, o.short);
        const body = `render of ${o.format.id} ${randomBytes(4).toString('hex')}`;
        await writeFile(temp, body);
        await o.beforeRename?.(temp);
        await rename(temp, o.out);
        return { file: o.out, sha256: createHash('sha256').update(body).digest('hex'), ...size, durationSec: still ? null : o.composition.duration, frames: total,
          encoder: still ? null : 'libx264', ...(still ? {} : { quality: o.quality ?? 'high' }), audio: false, warnings: [] };
      } finally {
        rmSync(temp, { force: true });
      }
    },
  } as unknown as RenderEngine;
  return { engine, calls };
}

interface Fakes { hooks: ReviewHooks; published: Array<Parameters<ReviewHooks['publish']>[0]>; persisted: string[]; order: string[] }
/** Review hooks that record what the core asks. `links`: the answers of `hasLink`, in turn (the last one repeats). */
function fakeHooks(o: { links?: boolean[]; persist?: boolean } = {}): Fakes {
  const f: Fakes = { published: [], persisted: [], order: [], hooks: null as unknown as ReviewHooks };
  const links = [...(o.links ?? [true])];
  f.hooks = {
    hasLink: () => (links.length > 1 ? links.shift()! : links[0]!),
    publish: async (input) => {
      f.order.push('publish');
      f.published.push(input);
      return { id: input.id, number: 1, creative: input.creative, version: input.version, files: input.files, changelog: input.changelog, status: 'open',
        decision: null, message: null, sentBy: null, sentAt: null, publishedAt: 1, viewedAt: null, notes: [] } satisfies ReviewRoundView;
    },
    persist: async (dir) => { f.order.push('persist'); f.persisted.push(dir); return o.persist ?? true; },
    feedback: () => null,
    reply: () => { throw new Error('not used'); },
  };
  return f;
}

let base: string;
let app: FastifyInstance;
let fake: ReturnType<typeof fakeEngine>;
let ws: string;

async function boot(review: ReviewHooks | null) {
  await app?.close();
  fake = fakeEngine();
  app = await buildServer({ downloads: testDownloads(join(base, 'downloads')),
    uiToken: null, sandbox: async () => ({ available: false, reason: 'test' }),
    appConfig: new AppConfigStore(join(base, 'config')), git: new Git(),
    runner: new ClaudeCodeRunner([process.execPath, '-e', ''], { killGraceMs: 200 }), doctor: async () => [], render: fake.engine,
    trustedFront: { publicApiBase: '/api', actor: () => ACTOR, authorize: () => {} },
    ...(review ? { review } : {}),
  });
  ws = join(base, 'ws');
  await app.inject({ method: 'PUT', url: '/api/workspace', payload: { path: ws } });
  await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
  expect((await app.inject({ method: 'PUT', url: '/api/formats', payload: { presets: PRESETS } })).statusCode).toBe(200);
}

beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'ms-test-review-publish-')); });
afterEach(async () => { await app?.close(); rmSync(base, { recursive: true, force: true }); });

/** A creative with a v2 version 1 (one composition per format, nothing rendered yet). */
async function v2Creative(formats: string[]) {
  const r = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', payload: {
    title: 'Launch', generate: false, brief: { goal: 'g', message: '', formats, durationSec: 1, assets: [], notes: '', links: {} },
  } });
  expect(r.statusCode, r.body).toBe(201);
  const slug = r.json().slug as string;
  const store = new CreativeStore(join(ws, 'acme'));
  const vdir = store.outputsDir(slug, 1);
  const compositions: Array<{ format: string; dir: string; hash: string; problems: string[] }> = [];
  for (const f of formats) {
    const preset = PRESETS.find((p) => p.id === f)!;
    const dir = join(vdir, 'compositions', f);
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, 'composition.json'), JSON.stringify(comp(preset.width, preset.height, preset.kind === 'image' ? 0 : 1)));
    compositions.push({ format: f, dir: `compositions/${f}`, hash: (await readCompositionFolder(dir)).hash, problems: [] });
  }
  writeFileSync(join(vdir, 'manifest.json'), JSON.stringify({ schemaVersion: 2, compositions, renders: [] } satisfies ManifestV2));
  await store.appendVersion(slug, {
    n: 1, commit: null, sessionId: null, status: 'complete', createdAt: new Date().toISOString(), request: 'r', outputs: [], problems: [], tools: [],
    renderCommand: null, basedOn: null, compositions,
  });
  return { slug, store, dir: store.dir(slug) };
}

const jobs = async () => (await app.inject({ url: '/api/jobs' })).json() as JobSummary[];
async function waitJob(id: string): Promise<JobSummary> {
  for (let i = 0; i < 1500; i++) {
    const j = (await jobs()).find((x) => x.id === id);
    if (j && j.state !== 'queued' && j.state !== 'running') return j;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timeout waiting for the job');
}
const publishUrl = (slug: string) => `/api/projects/acme/creatives/${slug}/review/publish`;
async function publish(slug: string, payload: Record<string, unknown>) {
  const r = await app.inject({ method: 'POST', url: publishUrl(slug), payload });
  expect(r.statusCode, r.body).toBe(202);
  return r.json() as JobSummary;
}
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const reviewDir = (dir: string) => join(dir, 'outputs', 'review');
const rounds = (dir: string) => (existsSync(reviewDir(dir)) ? readdirSync(reviewDir(dir)) : []);

describe('review-publish (server phase 5)', { timeout: 120_000 }, () => {
  it('publish renders the missing formats, copies them under outputs/review/<round>/, records the round with sha256 and the changelog', async () => {
    const f = fakeHooks();
    await boot(f.hooks);
    const { slug, store, dir } = await v2Creative(['test-wide', 'test-still']);
    // The same format twice is one file.
    const job = await publish(slug, { version: 1, formats: ['test-wide', 'test-still', 'test-wide'], changelog: 'First cut' });
    expect(job).toMatchObject({ kind: 'review-publish', label: t().review.jobLabel({ title: 'Launch' }) });
    expect(job.key).toMatch(new RegExp(`^review-publish:.*:acme:${slug}:[0-9a-f]{8}$`));
    const done = await waitJob(job.id);
    expect(done.state, done.error).toBe('succeeded');
    // Rendered now, by render jobs (gated like every render).
    expect(fake.calls.map((c) => c.format.id).sort()).toEqual(['test-still', 'test-wide']);
    expect((await jobs()).filter((j) => j.kind === 'render').every((j) => j.state === 'succeeded')).toBe(true);
    // Saved to the bucket before the round is recorded.
    expect(f.order).toEqual(['persist', 'publish']);
    expect(f.persisted).toEqual([join(ws, 'acme')]);
    const input = f.published[0]!;
    expect(input).toMatchObject({ project: 'acme', creative: slug, version: 1, changelog: 'First cut', actor: ACTOR });
    expect(input.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(rounds(dir)).toEqual([input.id]);
    const v = (await store.readVersions(slug))[0]!;
    const byKey = Object.fromEntries(input.files.map((x) => [x.key, x])) as Record<string, ReviewFile>;
    expect(Object.keys(byKey).sort()).toEqual(['test-still', 'test-wide']);
    for (const format of ['test-wide', 'test-still']) {
      const out = v.outputs.find((o) => o.format === format)!;
      const file = byKey[format]!;
      const copy = join(reviewDir(dir), input.id, file.name);
      expect(file).toMatchObject({ format, locale: null, kind: format === 'test-still' ? 'image' : 'video', name: basename(out.file), width: 320, height: 180 });
      expect(file.sha256).toBe(sha(copy));
      expect(file.sha256).toBe(sha(join(dir, 'outputs', 'v1', out.file)));
    }
    expect(byKey['test-wide']!.durationSec).toBe(1);
    expect(byKey['test-still']!.durationSec).toBeNull();
  });

  it('a render with problems refuses the publication and lists them', async () => {
    const f = fakeHooks();
    await boot(f.hooks);
    const { slug, dir } = await v2Creative(['test-wide', 'test-tiny']);
    const done = await waitJob((await publish(slug, { version: 1, formats: ['test-wide', 'test-tiny'] })).id);
    expect(done.state).toBe('failed');
    expect(done.error).toContain('Tiny');
    expect(done.error).toContain(t().review.outputProblems({ list: '' }).trim());
    expect(f.published).toEqual([]);
    expect(rounds(dir)).toEqual([]);
  });

  it('persist false: the job fails with notStored and no round is recorded; the copies are removed', async () => {
    const f = fakeHooks({ persist: false });
    await boot(f.hooks);
    const { slug, dir } = await v2Creative(['test-wide']);
    const done = await waitJob((await publish(slug, { version: 1, formats: ['test-wide'] })).id);
    expect(done.state).toBe('failed');
    expect(done.error).toBe(t().review.notStored);
    expect(f.persisted).toHaveLength(1);
    expect(f.published).toEqual([]);
    expect(rounds(dir)).toEqual([]);
  });

  it('without a link the job fails with review-no-link before rendering', async () => {
    // The route answers 409 at once when the hooks say there is no link.
    const f = fakeHooks({ links: [false] });
    await boot(f.hooks);
    const { slug, dir } = await v2Creative(['test-wide']);
    const r = await app.inject({ method: 'POST', url: publishUrl(slug), payload: { version: 1, formats: ['test-wide'] } });
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('review-no-link');
    expect((await jobs()).filter((j) => j.kind === 'review-publish')).toEqual([]);
    // The link removed between the request and the job: the job fails before rendering anything.
    const g = fakeHooks({ links: [true, false] });
    await boot(g.hooks);
    const again = await v2Creative(['test-wide']);
    const done = await waitJob((await publish(again.slug, { version: 1, formats: ['test-wide'] })).id);
    expect(done.state).toBe('failed');
    expect(done.error).toBe(t().platform.reviewNoLink);
    expect(fake.calls).toEqual([]);
    expect(g.persisted).toEqual([]);
    expect(rounds(dir)).toEqual([]);
  });

  it('a bad request is refused at once: no version, no format, an unknown format, too many files', async () => {
    await boot(fakeHooks().hooks);
    const { slug } = await v2Creative(['test-wide']);
    for (const payload of [{ formats: ['test-wide'] }, { version: 1, formats: [] }, { version: 1, formats: ['nope'] },
      { version: 1, formats: Array.from({ length: 21 }, (_, i) => `f${i}`) }, { version: 1, formats: ['test-wide'], changelog: 'x'.repeat(20_001) }]) {
      const r = await app.inject({ method: 'POST', url: publishUrl(slug), payload });
      expect(r.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await app.inject({ method: 'POST', url: publishUrl(slug), payload: { version: 9, formats: ['test-wide'] } })).statusCode).toBe(404);
    expect((await jobs()).filter((j) => j.kind === 'review-publish')).toEqual([]);
  });

  it('the route is 404 on a core without the review seam', async () => {
    await boot(null);
    const { slug } = await v2Creative(['test-wide']);
    const r = await app.inject({ method: 'POST', url: publishUrl(slug), payload: { version: 1, formats: ['test-wide'] } });
    expect(r.statusCode).toBe(404);
  });

  it('deleting the version and re-rendering leave outputs/review untouched', async () => {
    const f = fakeHooks();
    await boot(f.hooks);
    const { slug, store, dir } = await v2Creative(['test-wide']);
    expect((await waitJob((await publish(slug, { version: 1, formats: ['test-wide'] })).id)).state).toBe('succeeded');
    const round = f.published[0]!;
    const copy = join(reviewDir(dir), round.id, round.files[0]!.name);
    const before = sha(copy);
    // Rendered again (a new file in outputs/v1), then the version's render removed, then the outputs' clean-up.
    const r = await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/versions/1/render`, payload: { formats: ['test-wide'], force: true } });
    expect(r.statusCode, r.body).toBe(202);
    expect((await waitJob((r.json() as JobSummary).id)).state).toBe('succeeded');
    const rendered = join(dir, 'outputs', 'v1', (await store.readVersions(slug))[0]!.outputs[0]!.file);
    expect(sha(rendered)).not.toBe(before);
    rmSync(join(dir, 'outputs', 'v1'), { recursive: true, force: true });
    await sweepProjectRenders(join(ws, 'acme'), { minAgeMs: 0 });
    expect(readdirSync(join(dir, 'outputs'))).toEqual(['review']);
    expect(sha(copy)).toBe(before);
  });

  it('review-publish is not gated; its renders are', () => {
    expect(gateResource('review-publish')).toBeNull();
    expect(gateResource('render')).toBe('render');
  });
});

describe('ReviewPublishService.wait', () => {
  it('resolves with the recorded round, or rejects with the job error', async () => {
    base = mkdtempSync(join(tmpdir(), 'ms-test-review-wait-'));
    // A legacy version whose output is already there: nothing to render.
    const projectDir = join(base, 'p');
    const store = new CreativeStore(projectDir);
    const slug = 'launch';
    const cdir = store.dir(slug);
    mkdirSync(join(cdir, 'outputs', 'v1'), { recursive: true });
    writeFileSync(join(cdir, 'creative.json'), '{}');
    writeFileSync(join(cdir, 'outputs', 'v1', 'wide.mp4'), 'video');
    const queue = new JobQueue({ concurrency: 2, lanes: { export: 2 } });
    const version = { n: 1, outputs: [{ format: 'test-wide', file: 'wide.mp4', width: 320, height: 180, durationSec: 2, verified: true, preview: null, problems: [] }], problems: [] };
    const fakeStore = {
      dir: (s: string) => store.dir(s),
      get: async () => ({ title: 'Launch', brief: { formats: ['test-wide'], links: {} } }),
      readVersions: async () => [version],
    } as unknown as CreativeStore;
    const ref = { root: base, projectSlug: 'p', projectDir, creativeSlug: slug, store: fakeStore };
    const ok = fakeHooks();
    const service = new ReviewPublishService({ queue, hooks: ok.hooks, prepare: async () => ({ renders: [] }), presets: async () => PRESETS });
    const job = await service.start(ref, { version: 1, formats: ['test-wide'], changelog: 'c' }, ACTOR);
    const round = await service.wait(job.id);
    expect(round.id).toBe(ok.published[0]!.id);
    expect(round.files).toEqual([expect.objectContaining({ key: 'test-wide', kind: 'video', name: 'wide.mp4', durationSec: 2, sha256: createHash('sha256').update('video').digest('hex') })]);
    const failing = new ReviewPublishService({ queue, hooks: fakeHooks({ persist: false }).hooks, prepare: async () => ({ renders: [] }), presets: async () => PRESETS });
    const bad = await failing.start(ref, { version: 1, formats: ['test-wide'] }, ACTOR);
    await expect(failing.wait(bad.id)).rejects.toThrow(t().review.notStored);
    await expect(failing.wait('nope')).rejects.toThrow();
    rmSync(base, { recursive: true, force: true });
  });
});

describe('review-publish: the source read is confined (fix round 1, I1)', () => {
  /** A legacy version whose output is already there (nothing to render), read through a minimal store. */
  function legacy() {
    base = mkdtempSync(join(tmpdir(), 'ms-test-review-confined-'));
    const projectDir = join(base, 'p');
    const real = new CreativeStore(projectDir);
    const slug = 'launch';
    const cdir = real.dir(slug);
    mkdirSync(join(cdir, 'outputs', 'v1'), { recursive: true });
    writeFileSync(join(cdir, 'outputs', 'v1', 'wide.mp4'), 'video');
    const version = { n: 1, outputs: [{ format: 'test-wide', file: 'wide.mp4', width: 320, height: 180, durationSec: 2, verified: true, preview: null, problems: [] }], problems: [] };
    const store = {
      dir: (s: string) => real.dir(s),
      get: async () => ({ title: 'Launch', brief: { formats: ['test-wide'], links: {} } }),
      readVersions: async () => [version],
    } as unknown as CreativeStore;
    const hooks = fakeHooks();
    const service = new ReviewPublishService({ queue: new JobQueue({ concurrency: 2, lanes: { export: 2 } }), hooks: hooks.hooks, prepare: async () => ({ renders: [] }), presets: async () => PRESETS });
    const publishNow = async () => service.wait((await service.start({ root: base, projectSlug: 'p', projectDir, creativeSlug: slug, store }, { version: 1, formats: ['test-wide'] }, ACTOR)).id);
    return { cdir, hooks, publishNow };
  }
  afterEach(() => { rmSync(base, { recursive: true, force: true }); });

  it('a hard-linked output is refused with review-file-missing: nothing copied, no round', async () => {
    const { cdir, hooks, publishNow } = legacy();
    linkSync(join(cdir, 'outputs', 'v1', 'wide.mp4'), join(base, 'planted'));
    await expect(publishNow()).rejects.toMatchObject({ apiCode: 'review-file-missing' });
    expect(hooks.published).toEqual([]);
    expect(hooks.persisted).toEqual([]);
    expect(readdirSync(join(cdir, 'outputs', 'review'))).toEqual([]);
  });

  it('a symlinked outputs/v1 is refused with review-file-missing: nothing copied, no round', async () => {
    const { cdir, hooks, publishNow } = legacy();
    const elsewhere = join(base, 'elsewhere');
    renameSync(join(cdir, 'outputs', 'v1'), elsewhere);
    symlinkSync(elsewhere, join(cdir, 'outputs', 'v1'));
    await expect(publishNow()).rejects.toMatchObject({ apiCode: 'review-file-missing', message: expect.stringContaining(t().review.filesMissing({ list: '' }).trim()) });
    expect(hooks.published).toEqual([]);
    expect(readdirSync(join(cdir, 'outputs', 'review'))).toEqual([]);
  });

  it('the same plain file is copied (control)', async () => {
    const { cdir, publishNow } = legacy();
    const round = await publishNow();
    expect(readFileSync(join(cdir, 'outputs', 'review', round.id, 'wide.mp4'), 'utf8')).toBe('video');
  });
});
