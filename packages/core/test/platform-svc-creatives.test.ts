// @vitest-environment node
/**
 * Service API phase 1, Task 5 (spec §4–§6): creatives, turns, job status with costs, and usage through the façade, on the
 * platform with its workspace cores and a runner the test drives (never a real Claude). Paid providers only through a fake
 * fetch. The façade allows 60 requests a minute per client: the test waits on the core's own job list (a person's session)
 * and asks the façade once a state is reached.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportJobPrefixOf, type JobSummary } from '@motion-studio/shared';
import { z } from 'zod';
import { parseStudioBlock } from '../src/creatives/prompt.ts';
import { Git } from '../src/git.ts';
import { NoMediaTools } from '../src/media/media-tools.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { ServerJobGate } from '../src/platform/server-job-gate.ts';
import { ServiceClients } from '../src/platform/svc/clients.ts';
import { registerSvcRoute } from '../src/platform/svc/facade.ts';
import { withJobSlot } from '../src/platform/svc/routes-creatives.ts';
import type { JobQueue } from '../src/jobs/job-queue.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { WorkspaceVault } from '../src/platform/workspace-vault.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { ControlledRunner, type ControlledRun } from './helpers/controlled-runner.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const PW = 'correct horse battery';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000020000000308060000009d74667a0000000d4944415478da63f8cfc0f01f0005000201a0d3d6c40000000049454e44ae426082', 'hex');

let dir: string;
let key: Buffer;
let p: PlatformDb;
let app: FastifyInstance;
let host: WorkspaceHost;
let runner: ControlledRunner;
let origin: string;
let providerCalls: string[];
let n = 0;
/** The workspace core's job queue (one workspace per test). */
let coreQueue: JobQueue | null;
/** Ends the export jobs the test route started. */
let releaseExports: () => void;

/**
 * A test-only service route standing in for Task 6's export: it starts, through `withJobSlot`, an export job of the client's
 * creative (`mode: 'export'`, key under the creative's export prefix, held until `releaseExports`), or tracks a job whose
 * creative the core cannot read (`mode: 'broken'`: a slug the core refuses with 400).
 */
registerSvcRoute({
  method: 'POST', path: '/test-slot', schema: z.object({ creativeId: z.string(), mode: z.enum(['export', 'broken']) }),
  openapi: { summary: 'test only' },
  handler: async (ctx, req) => {
    const b = req.body as { creativeId: string; mode: 'export' | 'broken' };
    const creative = ctx.objects.get(ctx.client.id, 'creative', b.creativeId)!;
    return withJobSlot(ctx, async () => {
      if (b.mode === 'broken') {
        const job = ctx.objects.add({ clientId: ctx.client.id, kind: 'job', externalRef: null, workspaceId: creative.workspaceId, projectSlug: creative.projectSlug, internalId: '0b3c9a4e-1111-4222-8333-944455556666', meta: { creativeId: creative.publicId } });
        return { job, creative: { ...creative, internalId: 'Not A Slug' }, result: { status: 201, body: { jobId: job.publicId } } };
      }
      const turnKey = coreQueue!.list().find((j) => j.kind === 'creative' && j.key.endsWith(`:${creative.internalId}`))!.key;
      const held = new Promise<void>((resolve) => { const prev = releaseExports; releaseExports = () => { prev(); resolve(); }; });
      const started = coreQueue!.enqueue({ key: `${exportJobPrefixOf(turnKey)}abcd`, kind: 'export', lane: 'export', label: 'export', run: async () => { await held; } });
      const job = ctx.objects.add({ clientId: ctx.client.id, kind: 'job', externalRef: null, workspaceId: creative.workspaceId, projectSlug: creative.projectSlug, internalId: started.id, meta: { creativeId: creative.publicId } });
      return { job, creative, result: { status: 201, body: { jobId: job.publicId } } };
    });
  },
});

const fakeFetch = (async (url: string) => {
  providerCalls.push(String(url));
  return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as unknown as typeof fetch;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-svc-creatives-'));
  key = randomBytes(32);
  runner = new ControlledRunner();
  providerCalls = [];
  coreQueue = null;
  releaseExports = () => {};
  p = openPlatformDb(dir);
  host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key, jobGate: new ServerJobGate({ store: p }),
    baseDeps: {
      git: new Git(), runner, doctor: async () => [], sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
      onQueue: (q) => { coreQueue = q; },
      media: NoMediaTools, mcpCommand: [process.execPath, join(dir, 'never-started-mcp.mjs')],
      providerHttp: { fetch: fakeFetch, lookup: async () => [{ address: '93.184.216.34', family: 4 as const }] },
      fontsHttp: { fetch: async () => new Response('no', { status: 404 }) },
    },
  });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: (e) => { console.error(e); } });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  origin = `http://127.0.0.1:${address.port}`;
  host.setPlatformPort(address.port);
});
afterEach(async () => {
  releaseExports();
  for (const r of runner.runs) r.end();
  await app?.close();
  p?.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** One agent run at a time in the workspace, so the next job waits `queued`. */
const oneAgentAtATime = () => {
  const limits = host.jobGate!.limits();
  host.jobGate!.setLimits({ server: { ...limits.server, agent: 1 }, workspaceDefault: { ...limits.workspaceDefault, agent: 1 } });
};

async function setup() {
  const acc = new Accounts(p, key);
  const { token } = acc.createInvite({ email: `u${++n}@x.test`, isAdmin: true, createdBy: null });
  const user = (await acc.acceptInvite(token, { name: 'N', password: PW })).user;
  const ws = new Workspaces(p, dir).create('A', user.id).id;
  const clients = new ServiceClients(p.db, key);
  const a = clients.create(ws, 'Trion', user.id, null);
  const b = clients.create(ws, 'Other', user.id, null);
  const svc = (k: string) => (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method, url: `/api/svc/v1${url}`, headers: { authorization: `Bearer ${k}`, ...headers }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: user.email, password: PW } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const jobs = async () => (await app.inject({ method: 'GET', url: `/api/w/${ws}/jobs`, headers: { cookie } })).json() as JobSummary[];
  const internalOf = (publicId: string) => (p.db.prepare('SELECT internal_id FROM service_objects WHERE public_id = ?').get(publicId) as { internal_id: string }).internal_id;
  /** Waits until the core's job behind public id `jobId` is in `state`. */
  const coreState = async (jobId: string, state: JobSummary['state']) => {
    const id = internalOf(jobId);
    await vi.waitFor(async () => expect((await jobs()).find((j) => j.id === id)?.state).toBe(state), { timeout: 20_000, interval: 25 });
  };
  const A = svc(a.key);
  const B = svc(b.key);
  const project = async (who: typeof A, ref: string) => {
    const r = await who('POST', '/projects', { externalRef: ref, name: `Project ${ref}` });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().projectId as string;
  };
  return { ws, a, b, A, B, cookie, jobs, coreState, internalOf, project };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** A minimal composition for each format the run's prompt asks for (the same content on every call: no change). */
const writeCompositions = (run: ControlledRun) => {
  const block = parseStudioBlock(run.req.prompt)!;
  for (const f of block.formats) {
    const d = join(run.req.cwd, f.compositionDir!);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'composition.json'), JSON.stringify({ $schema: 'motion-studio/composition@1', width: f.width, height: f.height, fps: 30, duration: f.kind === 'video' ? (block.durationSec ?? 6) : 0, background: '#112233', fonts: [], scenes: [], tracks: [] }));
  }
  return block.formats.map((f) => f.id);
};
/** The agent's run writes its compositions, reports what it cost and ends. */
const finishRun = (run: ControlledRun, costUsd = 0.02) => {
  writeCompositions(run);
  run.emit({ kind: 'usage', live: false, tokens: { input: 10, output: 100, cacheRead: 0, cacheWrite: 0 }, costUsd });
  run.finish({ write: false });
};
/** The façade's view of a job once the core's job has settled (a few calls: the façade's rate limit). */
const settledView = async (who: Setup['A'], jobId: string) => {
  let view: Record<string, unknown> = {};
  await vi.waitFor(async () => {
    const r = await who('GET', `/jobs/${jobId}`);
    expect(r.statusCode, r.body).toBe(200);
    view = r.json();
    expect(['queued', 'running']).not.toContain(view.status);
  }, { timeout: 10_000, interval: 300 });
  return view;
};
const bridgeCall = async (s: Setup, run: ControlledRun, tool: string, payload: Record<string, unknown>) => {
  const config = JSON.parse(readFileSync(run.req.mcpConfigPath!, 'utf8')) as { mcpServers: { studio: { env: Record<string, string> } } };
  const token = readFileSync(config.mcpServers.studio.env.MOTION_STUDIO_BRIDGE_TOKEN_FILE!, 'utf8').trim();
  return fetch(`${origin}/w/${s.ws}/api/bridge/${tool}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-motion-studio-bridge': token }, body: JSON.stringify(payload) });
};
const carousel = (ref: string, extra: Record<string, unknown> = {}) => ({
  externalRef: ref, kind: 'carousel', format: 'instagram-post-4x5', brief: 'Spring sale',
  slides: [{ title: 'Spring' }, { title: 'Sale' }, { title: 'Shop now' }], ...extra,
});

describe('creatives and jobs', () => {
  it('POST creatives starts an automatic turn and answers creativeId and jobId; GET /jobs/:j goes queued → running → done', async () => {
    const s = await setup();
    oneAgentAtATime();
    const pid = await s.project(s.A, 'site-1');
    // A first creative takes the workspace's one agent place.
    const first = await s.A('POST', `/projects/${pid}/creatives`, carousel('first'));
    expect(first.statusCode, first.body).toBe(201);
    const run0 = await runner.next(0);
    const made = await s.A('POST', `/projects/${pid}/creatives`, carousel('post-1'));
    expect(made.statusCode, made.body).toBe(201);
    const { creativeId, jobId } = made.json() as { creativeId: string; jobId: string };
    expect(creativeId).toMatch(/^c_[A-Za-z0-9_-]{22}$/);
    expect(jobId).toMatch(/^j_[A-Za-z0-9_-]{22}$/);
    await s.coreState(jobId, 'queued');
    expect((await s.A('GET', `/jobs/${jobId}`)).json()).toMatchObject({ jobId, status: 'queued', creativeId, costUsd: 0 });
    finishRun(run0);
    const run1 = await runner.next(1);
    // The automatic turn was told it is one, and the slides are its formats.
    expect(run1.req.prompt).toContain('This is an automatic project');
    expect(writeCompositions(run1)).toEqual(['instagram-image-4x5', 'instagram-image-4x5@2', 'instagram-image-4x5@3']);
    await s.coreState(jobId, 'running');
    expect((await s.A('GET', `/jobs/${jobId}`)).json()).toMatchObject({ status: 'running' });
    finishRun(run1, 0.03);
    const done = await settledView(s.A, jobId);
    expect(done).toMatchObject({ jobId, status: 'done', creativeId, versionId: `${creativeId}.v1` });
    expect(done.costUsd).toBeGreaterThan(0);
    expect(done.costUsd).toBeCloseTo(0.03, 6);
    expect(done.note).toBeUndefined();
    // The creative: kind, format, slides and its versions.
    const c = await s.A('GET', `/creatives/${creativeId}`);
    expect(c.statusCode, c.body).toBe(200);
    expect(c.json()).toMatchObject({ creativeId, externalRef: 'post-1', kind: 'carousel', format: 'instagram-post-4x5', slides: 3, versions: [{ versionId: `${creativeId}.v1`, status: 'complete' }] });
    // Found by its externalRef, and idempotent by it.
    const found = await s.A('GET', `/projects/${pid}/creatives?externalRef=post-1`);
    expect(found.json().creatives.map((x: { creativeId: string }) => x.creativeId)).toEqual([creativeId]);
    const again = await s.A('POST', `/projects/${pid}/creatives`, carousel('post-1'));
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ creativeId, jobId });
    // Another client sees none of it.
    expect((await s.B('GET', `/creatives/${creativeId}`)).statusCode).toBe(404);
    expect((await s.B('GET', `/jobs/${jobId}`)).statusCode).toBe(404);
    expect((await s.B('POST', `/creatives/${creativeId}/turns`, { instruction: 'More blue' })).statusCode).toBe(404);
    expect((await s.B('POST', `/projects/${pid}/creatives`, carousel('theirs'))).statusCode).toBe(404);
  });

  it('a turn with no change ends done with note no-change; a turn takes the client\'s assets as attachments', async () => {
    const s = await setup();
    const pid = await s.project(s.A, 'site-2');
    const up = await s.A('POST', `/projects/${pid}/assets`, ...(() => {
      const boundary = '----t1';
      const payload = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="externalRef"\r\n\r\nlogo\r\n`),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="logo.png"\r\nContent-Type: image/png\r\n\r\n`), PNG, Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      return [payload, { 'content-type': `multipart/form-data; boundary=${boundary}` }] as const;
    })());
    expect(up.statusCode, up.body).toBe(201);
    const assetId = up.json().assetId as string;
    const made = await s.A('POST', `/projects/${pid}/creatives`, { externalRef: 'single-1', kind: 'single', brief: 'A poster', assetIds: [assetId] });
    expect(made.statusCode, made.body).toBe(201);
    const { creativeId, jobId } = made.json() as { creativeId: string; jobId: string };
    const run0 = await runner.next(0);
    expect(run0.req.prompt).toContain('logo.png');
    finishRun(run0);
    expect(await settledView(s.A, jobId)).toMatchObject({ status: 'done', versionId: `${creativeId}.v1` });
    const turn = await s.A('POST', `/creatives/${creativeId}/turns`, { instruction: 'Keep it as it is', assetIds: [assetId], externalRef: 'turn-1' });
    expect(turn.statusCode, turn.body).toBe(202);
    const turnJob = turn.json().jobId as string;
    expect(turnJob).not.toBe(jobId);
    const run1 = await runner.next(1);
    expect(run1.req.prompt).toContain('Keep it as it is');
    // The same compositions as v1: nothing changed.
    finishRun(run1);
    const view = await settledView(s.A, turnJob);
    expect(view).toMatchObject({ jobId: turnJob, status: 'done', creativeId, note: 'no-change' });
    expect(view.versionId).toBeUndefined();
    // A repeated turn reference answers the same job; an asset of no one is not-found.
    expect((await s.A('POST', `/creatives/${creativeId}/turns`, { instruction: 'again', externalRef: 'turn-1' })).json()).toEqual({ jobId: turnJob });
    expect((await s.A('POST', `/creatives/${creativeId}/turns`, { instruction: 'x', assetIds: ['a_nope'] })).statusCode).toBe(404);
    const versions = (await s.A('GET', `/creatives/${creativeId}`)).json().versions as unknown[];
    expect(versions).toHaveLength(1);
  });

  it('needs_confirmation surfaces estimatedUsd: the paid call over maxUsd never runs', async () => {
    const s = await setup();
    new WorkspaceVault(p, key, s.ws).set('openai', 'sk-test-openai-0123456789');
    const pid = await s.project(s.A, 'site-3');
    const made = await s.A('POST', `/projects/${pid}/creatives`, { externalRef: 'reel-1', kind: 'reel', brief: 'A bike reel', scenes: [{ title: 'Open' }], maxUsd: 0.10 });
    expect(made.statusCode, made.body).toBe(201);
    const { jobId } = made.json() as { jobId: string };
    const run = await runner.next(0);
    // gpt-image-2 high quality at 1024×1024: about $0.21.
    const paid = await bridgeCall(s, run, 'generate_image', { prompt: 'A blue bike', width: 1024, height: 1024, quality: 'high' });
    expect(paid.status).toBe(409);
    const view = await settledView(s.A, jobId);
    expect(view).toMatchObject({ jobId, status: 'needs_confirmation' });
    expect(view.estimatedUsd).toBeCloseTo(0.21, 2);
    expect(view.versionId).toBeUndefined();
    expect(providerCalls).toEqual([]);
  });

  it('GET /usage sums by job for the client only, filtered by project, creative and time', async () => {
    const s = await setup();
    const pa = await s.project(s.A, 'site-a');
    const pb = await s.project(s.B, 'site-b');
    const ma = (await s.A('POST', `/projects/${pa}/creatives`, carousel('ca'))).json() as { creativeId: string; jobId: string };
    finishRun(await runner.next(0), 0.25);
    await settledView(s.A, ma.jobId);
    const mb = (await s.B('POST', `/projects/${pb}/creatives`, carousel('cb'))).json() as { creativeId: string; jobId: string };
    finishRun(await runner.next(1), 0.5);
    await settledView(s.B, mb.jobId);
    const ua = await s.A('GET', '/usage');
    expect(ua.statusCode, ua.body).toBe(200);
    expect(ua.json()).toMatchObject({ totalUsd: 0.25, byJob: [{ jobId: ma.jobId, creativeId: ma.creativeId, costUsd: 0.25 }] });
    expect(ua.json().byJob).toHaveLength(1);
    expect(Date.parse(ua.json().byJob[0].at)).not.toBeNaN();
    expect((await s.B('GET', '/usage')).json()).toMatchObject({ totalUsd: 0.5, byJob: [{ jobId: mb.jobId }] });
    expect((await s.A('GET', `/usage?projectId=${pa}&creativeId=${ma.creativeId}`)).json().totalUsd).toBe(0.25);
    expect((await s.A('GET', `/usage?from=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`)).json()).toEqual({ totalUsd: 0, byJob: [], llm: { totalUsd: 0, calls: 0, groups: [] } });
    // Another client's project or creative is not-found.
    expect((await s.A('GET', `/usage?projectId=${pb}`)).statusCode).toBe(404);
    expect((await s.A('GET', `/usage?creativeId=${mb.creativeId}`)).statusCode).toBe(404);
    expect((await s.A('GET', '/usage?from=yesterday')).statusCode).toBe(400);
  });

  it('a fifth concurrent job is refused with rate-limited, naming the limit', async () => {
    const s = await setup();
    oneAgentAtATime();
    const pid = await s.project(s.A, 'site-5');
    const ids: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const r = await s.A('POST', `/projects/${pid}/creatives`, carousel(`c${i}`));
      expect(r.statusCode, r.body).toBe(201);
      ids.push(r.json().jobId);
    }
    const fifth = await s.A('POST', `/projects/${pid}/creatives`, carousel('c5'));
    expect(fifth.statusCode).toBe(429);
    expect(fifth.json().error.code).toBe('rate-limited');
    expect(fifth.json().error.message).toContain('4');
    // A turn counts the same way; another client has its own limit.
    const c1 = (p.db.prepare("SELECT public_id FROM service_objects WHERE kind = 'creative' AND external_ref = 'c1'").get() as { public_id: string }).public_id;
    expect((await s.A('POST', `/creatives/${c1}/turns`, { instruction: 'x' })).statusCode).toBe(429);
    const pb = await s.project(s.B, 'b-site');
    expect((await s.B('POST', `/projects/${pb}/creatives`, carousel('b1'))).statusCode).toBe(201);
    // Once one ends, a place is free again.
    finishRun(await runner.next(0));
    await s.coreState(ids[0]!, 'succeeded');
    expect((await s.A('POST', `/projects/${pid}/creatives`, carousel('c5'))).statusCode).toBe(201);
  });
  it('an export job of the client\'s creative counts toward the 4', async () => {
    const s = await setup();
    oneAgentAtATime();
    const pid = await s.project(s.A, 'site-6');
    const made: Array<{ creativeId: string; jobId: string }> = [];
    for (let i = 1; i <= 3; i++) made.push((await s.A('POST', `/projects/${pid}/creatives`, carousel(`e${i}`))).json());
    const exp = await s.A('POST', '/test-slot', { creativeId: made[0]!.creativeId, mode: 'export' });
    expect(exp.statusCode, exp.body).toBe(201);
    // The core's job route sees the creative's export job.
    expect((await s.A('GET', `/jobs/${exp.json().jobId}`)).json()).toMatchObject({ status: 'running' });
    const fifth = await s.A('POST', `/projects/${pid}/creatives`, carousel('e5'));
    expect([fifth.statusCode, fifth.json().error?.code]).toEqual([429, 'rate-limited']);
    // The export ends: its place is free.
    releaseExports();
    await s.coreState(exp.json().jobId, 'succeeded');
    expect((await s.A('POST', `/projects/${pid}/creatives`, carousel('e5'))).statusCode).toBe(201);
  });

  it('the limit fails closed: a tracked job the core cannot read (not a 404) still takes its place', async () => {
    const s = await setup();
    oneAgentAtATime();
    const pid = await s.project(s.A, 'site-7');
    const made: Array<{ creativeId: string; jobId: string }> = [];
    for (let i = 1; i <= 3; i++) made.push((await s.A('POST', `/projects/${pid}/creatives`, carousel(`f${i}`))).json());
    expect((await s.A('POST', '/test-slot', { creativeId: made[0]!.creativeId, mode: 'broken' })).statusCode).toBe(201);
    const fifth = await s.A('POST', `/projects/${pid}/creatives`, carousel('f5'));
    expect([fifth.statusCode, fifth.json().error?.code]).toEqual([429, 'rate-limited']);
  });
});
