// @vitest-environment node
/**
 * Service API phase 1, Task 7 (spec §8): signed events to each client's webhook URL, from a durable outbox, retried for 24
 * hours. A local fake receiver checks the signature; the safe fetch reaches it through a test transport, after the host was
 * resolved (to a public address, or a private one that must never be called).
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noteCoreTemp } from '../src/core-temps.ts';
import { parseStudioBlock } from '../src/creatives/prompt.ts';
import { Git } from '../src/git.ts';
import { NoMediaTools } from '../src/media/media-tools.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { ServerJobGate } from '../src/platform/server-job-gate.ts';
import { McpToolError } from '../src/platform/mcp/tools/registry.ts';
import { ServiceClients } from '../src/platform/svc/clients.ts';
import type { SvcContext } from '../src/platform/svc/facade.ts';
import { ServiceObjects } from '../src/platform/svc/objects.ts';
import { OUTBOX_KEEP_DELIVERED_MS, jobEventProducer, signWebhook, startWebhookWorker, SvcOutbox, WEBHOOK_GIVE_UP_MS } from '../src/platform/svc/webhooks.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { fetchTransport, type SafeFetchDeps, type Transport } from '../src/providers/safe-fetch.ts';
import type { RenderCompositionOptions, RenderEngine, RenderResult } from '../src/render/renderer.ts';
import { ControlledRunner, type ControlledRun } from './helpers/controlled-runner.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const PW = 'correct horse battery';
const HOUR = 3_600_000;
const HOOK = 'https://hooks.trion.test/ms';

interface Hit { headers: IncomingHttpHeaders; body: string }

/** The platform's side of the webhook: records each request, answers with `status()`. */
class Receiver {
  hits: Hit[] = [];
  status: () => number = () => 200;
  headers: Record<string, string> = {};
  private server!: Server;
  port = 0;
  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        this.hits.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(this.status(), this.headers).end('ok');
      });
    });
    await new Promise<void>((ok) => this.server.listen(0, '127.0.0.1', ok));
    this.port = (this.server.address() as { port: number }).port;
  }
  async stop(): Promise<void> { await new Promise<void>((ok) => this.server.close(() => ok())); }
}

/** The receiver's own check: `v1=` HMAC-SHA256 of `timestamp.body` under the client's secret. */
const verify = (secret: string, hit: Hit): boolean => {
  const ts = String(hit.headers['x-ms-timestamp']);
  const expected = `v1=${createHmac('sha256', secret).update(`${ts}.${hit.body}`).digest('hex')}`;
  return hit.headers['x-ms-signature'] === expected;
};

/** Public names resolve to a public address; the `private`/`cgnat` ones to addresses the safe fetch must refuse. */
const lookup: SafeFetchDeps['lookup'] = async (host) => {
  if (host.startsWith('private.')) return [{ address: '10.0.0.7', family: 4 }];
  if (host.startsWith('cgnat.')) return [{ address: '100.64.1.2', family: 4 }];
  if (host.startsWith('mixed.')) return [{ address: '93.184.216.34', family: 4 }, { address: '192.168.1.9', family: 4 }];
  return [{ address: '93.184.216.34', family: 4 }];
};
/** Every request goes to the local receiver once the host was checked (fetchTransport resolves it first). */
const toReceiver = (r: Receiver): SafeFetchDeps => ({
  lookup, transport: fetchTransport((async (url: string, init: RequestInit) => fetch(`http://127.0.0.1:${r.port}${new URL(url).pathname}`, init)) as typeof fetch),
});

describe('signWebhook', () => {
  it('is v1= and the hex HMAC-SHA256 of timestamp.body', () => {
    const sig = signWebhook('s3cret', 1_766_000_000, '{"a":1}');
    expect(sig).toBe(`v1=${createHmac('sha256', 's3cret').update('1766000000.{"a":1}').digest('hex')}`);
  });
});

describe('outbox and worker', () => {
  let dir: string;
  let p: PlatformDb;
  let clock: number;
  const now = () => clock;
  let receiver: Receiver;
  let stop: (() => Promise<void> | void) | null = null;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ms-svc-hooks-'));
    p = openPlatformDb(dir);
    p.db.prepare(`INSERT INTO users (id, email, name, password_hash, is_admin, disabled, created_at) VALUES ('u1','u1@x.test','N','h',0,0,1)`).run();
    clock = Date.UTC(2026, 11, 23, 12);
    receiver = new Receiver();
    await receiver.start();
  });
  afterEach(async () => {
    vi.useRealTimers();
    await stop?.();
    stop = null;
    await receiver.stop();
    p.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const setup = (url: string = HOOK) => {
    const ws = new Workspaces(p, dir, now).create('A', 'u1').id;
    const clients = new ServiceClients(p.db, randomBytes(32), now);
    const made = clients.create(ws, 'Trion', 'u1', url);
    return { clients, outbox: new SvcOutbox(p.db, now), client: made.client, secret: made.webhookSecret };
  };

  it('the sweep removes events delivered over 7 days ago; pending and given-up ones stay', () => {
    const { outbox, client } = setup();
    const old = outbox.enqueue(client.id, 'job.done', { jobId: 'j_old' });
    outbox.delivered(old.eventId);
    const pending = outbox.enqueue(client.id, 'job.done', { jobId: 'j_pending' });
    const given = outbox.enqueue(client.id, 'job.failed', { jobId: 'j_given' });
    p.db.prepare('UPDATE svc_outbox SET failed_at = ? WHERE event_id = ?').run(clock, given.eventId);
    clock += OUTBOX_KEEP_DELIVERED_MS;
    const recent = outbox.enqueue(client.id, 'job.done', { jobId: 'j_recent' });
    outbox.delivered(recent.eventId);
    expect(outbox.sweep()).toBe(0);
    clock += 1;
    expect(outbox.sweep()).toBe(1);
    const left = (p.db.prepare('SELECT event_id AS id FROM svc_outbox').all() as Array<{ id: string }>).map((r) => r.id).sort();
    expect(left).toEqual([pending.eventId, given.eventId, recent.eventId].sort());
  });

  it('after 24 h the event is failed and listed for admins', async () => {
    const { clients, outbox, client } = setup();
    receiver.status = () => 500;
    const event = outbox.enqueue(client.id, 'job.failed', { jobId: 'j_x', costUsd: 0 });
    const w = startWebhookWorker({ outbox, clients, fetch: toReceiver(receiver), now, intervalMs: 10 });
    stop = w.stop;
    const created = clock;
    const gaps: number[] = [];
    let last = clock;
    // Each due attempt answers 500; the clock jumps to the next one, until the event is given up.
    for (let i = 0; i < 60 && outbox.failed(client.id).length === 0; i++) {
      const before = receiver.hits.length;
      await vi.waitFor(() => expect(receiver.hits.length).toBe(before + 1), { timeout: 5000, interval: 5 });
      await vi.waitFor(() => expect(outbox.due(clock)).toHaveLength(0), { timeout: 5000, interval: 5 });
      const row = p.db.prepare('SELECT next_at, failed_at FROM svc_outbox WHERE event_id = ?').get(event.eventId) as { next_at: number; failed_at: number | null };
      if (row.failed_at !== null) break;
      gaps.push(row.next_at - last);
      last = row.next_at;
      clock = row.next_at;
    }
    expect(gaps.slice(0, 6)).toEqual([10_000, 30_000, 120_000, 600_000, 1_800_000, HOUR]);
    const failed = outbox.failed(client.id);
    expect(failed.map((r) => r.eventId)).toEqual([event.eventId]);
    expect(clock - created).toBe(WEBHOOK_GIVE_UP_MS);
    expect(failed[0]!.failedAt).toBe(clock);
    expect(failed[0]!.lastError).toBe('http-500');
    // Every attempt sent the very same bytes.
    expect(new Set(receiver.hits.map((h) => h.body)).size).toBe(1);
    expect(outbox.due(clock + 10 * HOUR)).toHaveLength(0);
  });

  it('a slow receiver (>10 s) counts as not delivered', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const { clients, outbox, client } = setup();
    let calls = 0;
    // Answers 200 after 11 s, unless the request was given up first.
    const slow: Transport = async (_url, init, resolve) => {
      await resolve('hooks.trion.test');
      calls++;
      return new Promise<Response>((ok, fail) => {
        const t = setTimeout(() => ok(new Response('late', { status: 200 })), 11_000);
        init.signal?.addEventListener('abort', () => { clearTimeout(t); fail(new Error('aborted')); });
      });
    };
    const event = outbox.enqueue(client.id, 'job.done', { jobId: 'j_y', costUsd: 0.5 });
    stop = startWebhookWorker({ outbox, clients, fetch: { lookup, transport: slow }, now, intervalMs: 1000 }).stop;
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(10_500);
    const row = p.db.prepare('SELECT attempts, delivered_at, next_at, last_error FROM svc_outbox WHERE event_id = ?').get(event.eventId) as { attempts: number; delivered_at: number | null; next_at: number };
    expect(row).toEqual({ attempts: 1, delivered_at: null, next_at: clock + 10_000, last_error: 'timeout' });
  });

  it('a webhook URL resolving to a private address is never called', async () => {
    const { clients, outbox } = setup();
    const ws = new Workspaces(p, dir, now).create('B', 'u1').id;
    const ids = ['https://private.trion.test/ms', 'https://cgnat.trion.test/ms', 'https://mixed.trion.test/ms'].map((u, i) => clients.create(ws, `C${i}`, 'u1', u).client.id);
    const events = ids.map((id) => outbox.enqueue(id, 'job.done', { jobId: 'j_z', costUsd: 0 }));
    stop = startWebhookWorker({ outbox, clients, fetch: toReceiver(receiver), now, intervalMs: 10 }).stop;
    await vi.waitFor(() => {
      for (const e of events) {
        const row = p.db.prepare('SELECT attempts, delivered_at, last_error FROM svc_outbox WHERE event_id = ?').get(e.eventId) as { attempts: number; delivered_at: number | null };
        expect(row).toEqual({ attempts: 1, delivered_at: null, last_error: 'blocked-address' });
      }
    }, { timeout: 5000, interval: 10 });
    expect(receiver.hits).toHaveLength(0);
  });

  it('a redirect is not a delivery (no hop is followed)', async () => {
    const { clients, outbox, client } = setup();
    receiver.status = () => 307;
    receiver.headers = { location: 'https://hooks.trion.test/elsewhere' };
    const event = outbox.enqueue(client.id, 'job.done', { jobId: 'j_r', costUsd: 0 });
    stop = startWebhookWorker({ outbox, clients, fetch: toReceiver(receiver), now, intervalMs: 10 }).stop;
    await vi.waitFor(() => expect(p.db.prepare('SELECT attempts, last_error FROM svc_outbox WHERE event_id = ?').get(event.eventId)).toEqual({ attempts: 1, last_error: 'redirect' }), { timeout: 5000, interval: 10 });
    expect(receiver.hits).toHaveLength(1);
    expect(outbox.due(clock + 10_000)).toHaveLength(1);
  });
});

describe('job events (durable)', () => {
  let dir: string;
  let p: PlatformDb;
  let clock: number;
  const now = () => clock;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ms-svc-hooks-jobs-'));
    p = openPlatformDb(dir);
    p.db.prepare(`INSERT INTO users (id, email, name, password_hash, is_admin, disabled, created_at) VALUES ('u1','u1@x.test','N','h',0,0,1)`).run();
    clock = Date.UTC(2026, 11, 23, 12);
  });
  afterEach(() => { p.close(); rmSync(dir, { recursive: true, force: true }); });

  /** A client with a creative and a settled job; `core` answers the core's job read (the test changes it). */
  const setup = () => {
    const ws = new Workspaces(p, dir, now).create('A', 'u1').id;
    const clients = new ServiceClients(p.db, randomBytes(32), now);
    const client = clients.create(ws, 'Trion', 'u1', HOOK).client;
    const objects = new ServiceObjects(p.db, now);
    const outbox = new SvcOutbox(p.db, now);
    const base = { clientId: client.id, workspaceId: ws, projectSlug: 'acme' };
    objects.add({ ...base, kind: 'project', externalRef: 'p-1', internalId: 'acme' });
    const creative = objects.add({ ...base, kind: 'creative', externalRef: 'c-1', internalId: 'spring', meta: { kind: 'single' } });
    const job = objects.add({ ...base, kind: 'job', externalRef: null, internalId: '11111111-1111-4111-8111-111111111111', meta: { creativeId: creative.publicId } });
    const state = { reads: 0, core: async (): Promise<unknown> => ({ job: null, outcome: { state: 'succeeded', savedVersion: 1, stopped: false, outcome: 'done' }, costUsd: 0.25, final: true }) };
    const ctx = (): SvcContext => ({
      client, objects, origin: 'https://ms.test', downloads: () => { throw new Error('not used'); }, purges: null as unknown as SvcContext['purges'],
      call: (async () => { state.reads++; return state.core(); }) as SvcContext['call'],
    });
    let closing = new AbortController();
    const errors: unknown[] = [];
    const producer = () => jobEventProducer({ outbox, objects, clients, contextFor: ctx, signal: closing.signal, now, logError: (e) => errors.push(e), pollMs: 5 });
    const rows = () => p.db.prepare('SELECT type, body FROM svc_outbox').all() as Array<{ type: string; body: string }>;
    const restart = () => { closing.abort(); closing = new AbortController(); };
    return { ws, job, creative, state, producer, rows, restart, errors };
  };

  it('a transient error reading the job is retried by the next sweep and delivered once', async () => {
    const { ws, job, state, producer, rows, errors } = setup();
    state.core = async () => { throw new McpToolError(500, 'internal', 'boom'); };
    const jobs = producer();
    jobs.settled(ws, job.internalId);
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(rows()).toHaveLength(0);
    state.core = async () => ({ job: null, outcome: { state: 'succeeded', savedVersion: 1, stopped: false, outcome: 'done' }, costUsd: 0.25, final: true });
    await jobs.sweep();
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    // Settled again, swept again: still one event.
    jobs.settled(ws, job.internalId);
    await jobs.sweep();
    await new Promise((r) => setTimeout(r, 50));
    expect(rows()).toHaveLength(1);
    expect(JSON.parse(rows()[0]!.body)).toMatchObject({ type: 'job.done', jobId: job.publicId, versionId: `${job.meta!.creativeId}.v1`, costUsd: 0.25, projectId: expect.stringMatching(/^p_/) });
  });

  it('a restart during the wait for the final cost: the sweep after it writes the event, the wait counted from the first sighting', async () => {
    const { ws, job, state, producer, rows, restart } = setup();
    state.core = async () => ({ job: null, outcome: { state: 'succeeded', savedVersion: 1, stopped: false, outcome: 'done' }, costUsd: 0.1, final: false });
    producer().settled(ws, job.internalId);
    await vi.waitFor(() => expect(state.reads).toBeGreaterThan(2));
    expect(rows()).toHaveLength(0);
    restart();
    // After the restart, 9 minutes after the first sighting: still waiting.
    clock += 9 * 60_000;
    const again = producer();
    await again.sweep();
    const before = state.reads;
    await vi.waitFor(() => expect(state.reads).toBeGreaterThan(before + 2));
    expect(rows()).toHaveLength(0);
    // 10 minutes after it: sent with the cost so far.
    clock += 60_000;
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    expect(JSON.parse(rows()[0]!.body)).toMatchObject({ type: 'job.done', costUsd: 0.1 });
    restart();
    await producer().sweep();
    await new Promise((r) => setTimeout(r, 50));
    expect(rows()).toHaveLength(1);
  });

  it('a job still queued or running is left pending; a job whose creative is gone is no longer pending', async () => {
    const { ws, job, state, producer, rows } = setup();
    state.core = async () => ({ job: { id: job.internalId, kind: 'creative', state: 'running' }, outcome: null, costUsd: 0, final: false });
    const jobs = producer();
    jobs.settled(ws, job.internalId);
    await vi.waitFor(() => expect(state.reads).toBe(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(rows()).toHaveLength(0);
    expect(new SvcOutbox(p.db, now).pendingJobs().map((j) => j.publicId)).toEqual([job.publicId]);
    state.core = async () => { throw new McpToolError(404, 'not-found', 'Not found.'); };
    await jobs.sweep();
    await vi.waitFor(() => expect(new SvcOutbox(p.db, now).pendingJobs()).toHaveLength(0));
    expect(rows()).toHaveLength(0);
  });
});

/** A render engine that writes a small still per render (exports render first). */
const fakeEngine = {
  info: async () => ({ kind: 'injected' }),
  provider: async () => { throw new Error('not used'); },
  frames: async () => ({ frames: [], errors: [] }),
  render: async (o: Omit<RenderCompositionOptions, 'provider'>): Promise<RenderResult> => {
    const temp = join(dirname(o.out), `.${basename(o.out)}.render-${randomBytes(6).toString('hex')}.tmp`);
    noteCoreTemp(temp);
    const body = `PNG of ${o.format.id} ${randomBytes(16).toString('hex')}`;
    await writeFile(temp, body);
    await rename(temp, o.out);
    return { file: o.out, sha256: createHash('sha256').update(body).digest('hex'), width: o.composition.width, height: o.composition.height, durationSec: null, frames: 1,
      encoder: null, audio: false, warnings: [] };
  },
} as unknown as RenderEngine;

describe('job events through the platform', () => {
  let dir: string;
  let key: Buffer;
  let p: PlatformDb;
  let app: FastifyInstance | null;
  let runner: ControlledRunner;
  let receiver: Receiver;
  let shift: number;
  let n = 0;

  const boot = async () => {
    const host = new WorkspaceHost({
      dataDir: dir, store: p, secretKey: key, jobGate: new ServerJobGate({ store: p }),
      baseDeps: {
        git: new Git(), runner, doctor: async () => [], sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
        render: fakeEngine, media: NoMediaTools, mcpCommand: [process.execPath, join(dir, 'never-started-mcp.mjs')],
        providerHttp: { fetch: (async () => new Response('no', { status: 404 })) as unknown as typeof fetch, lookup: async () => [{ address: '93.184.216.34', family: 4 as const }] },
        fontsHttp: { fetch: async () => new Response('no', { status: 404 }) },
      },
    });
    app = await buildPlatformApp({
      dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: (e) => { console.error(e); },
      now: () => Date.now() + shift, webhooks: { fetch: toReceiver(receiver), intervalMs: 50, sweepMs: 200 },
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    return app;
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ms-svc-hooks-app-'));
    key = randomBytes(32);
    runner = new ControlledRunner();
    shift = 0;
    receiver = new Receiver();
    await receiver.start();
    p = openPlatformDb(dir);
    await boot();
  });
  afterEach(async () => {
    for (const r of runner.runs) r.end();
    await app?.close();
    p?.close();
    await receiver.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function setup() {
    const acc = new Accounts(p, key);
    const { token } = acc.createInvite({ email: `u${++n}@x.test`, isAdmin: true, createdBy: null });
    const user = (await acc.acceptInvite(token, { name: 'N', password: PW })).user;
    const ws = new Workspaces(p, dir).create('A', user.id).id;
    const clients = new ServiceClients(p.db, key);
    const made = clients.create(ws, 'Trion', user.id, HOOK);
    const call = (method: 'GET' | 'POST', url: string, payload?: unknown) =>
      app!.inject({ method, url: `/api/svc/v1${url}`, headers: { authorization: `Bearer ${made.key}` }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    const login = await app!.inject({ method: 'POST', url: '/api/auth/login', payload: { email: user.email, password: PW }, remoteAddress: `10.0.2.${n}` });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const admin = (url: string) => app!.inject({ method: 'GET', url, headers: { cookie } });
    return { ws, call, admin, secret: made.webhookSecret, clientId: made.client.id };
  }

  const finishRun = (run: ControlledRun) => {
    const block = parseStudioBlock(run.req.prompt)!;
    for (const f of block.formats) {
      const d = join(run.req.cwd, f.compositionDir!);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'composition.json'), JSON.stringify({ $schema: 'motion-studio/composition@1', width: f.width, height: f.height, fps: 30, duration: 0, background: '#112233', fonts: [], scenes: [], tracks: [] }));
    }
    run.emit({ kind: 'usage', live: false, tokens: { input: 10, output: 100, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.01 });
    run.finish({ write: false });
  };

  /** A creative of the client whose first turn the runner finishes: its ids. */
  async function creative(call: Awaited<ReturnType<typeof setup>>['call'], ref: string) {
    const project = (await call('POST', '/projects', { externalRef: `p-${ref}`, name: `Project ${ref}` })).json().projectId as string;
    const r = await call('POST', `/projects/${project}/creatives`, { externalRef: ref, brief: 'Spring sale', kind: 'single' });
    expect(r.statusCode, r.body).toBe(201);
    const { creativeId, jobId } = r.json() as { creativeId: string; jobId: string };
    finishRun(await runner.next(runner.runs.length));
    return { projectId: project, creativeId, jobId };
  }

  it('a job.done event is signed and delivered once', async () => {
    const { call, secret } = await setup();
    const { projectId, creativeId, jobId } = await creative(call, 'post-1');
    await vi.waitFor(() => expect(receiver.hits).toHaveLength(1), { timeout: 20_000, interval: 50 });
    const hit = receiver.hits[0]!;
    expect(hit.headers['content-type']).toBe('application/json');
    expect(Math.abs(Number(hit.headers['x-ms-timestamp']) - Date.now() / 1000)).toBeLessThan(30);
    expect(verify(secret, hit)).toBe(true);
    expect(verify('another secret', hit)).toBe(false);
    const body = JSON.parse(hit.body) as Record<string, unknown>;
    expect(body).toMatchObject({ type: 'job.done', jobId, creativeId, projectId, versionId: `${creativeId}.v1`, status: 'done' });
    expect(body.eventId).toMatch(/^evt_/);
    expect(Number.isNaN(Date.parse(String(body.createdAt)))).toBe(false);
    expect(typeof body.costUsd).toBe('number');
    // The body agrees with GET /jobs/:j.
    const view = (await call('GET', `/jobs/${jobId}`)).json() as Record<string, unknown>;
    for (const k of ['jobId', 'status', 'creativeId', 'versionId', 'costUsd']) expect(body[k], k).toEqual(view[k]);
    // Delivered: never sent again.
    await new Promise((r) => setTimeout(r, 500));
    expect(receiver.hits).toHaveLength(1);
  });

  it('an export job\'s event carries its files, as GET /jobs/:j does', async () => {
    const { call, secret } = await setup();
    const { creativeId } = await creative(call, 'post-x');
    await vi.waitFor(() => expect(receiver.hits).toHaveLength(1), { timeout: 20_000, interval: 50 });
    const started = await call('POST', `/creatives/${creativeId}/export`, { versionId: `${creativeId}.v1` });
    expect(started.statusCode, started.body).toBe(202);
    const { jobId } = started.json() as { jobId: string };
    await vi.waitFor(() => expect(receiver.hits).toHaveLength(2), { timeout: 20_000, interval: 50 });
    expect(verify(secret, receiver.hits[1]!)).toBe(true);
    const body = JSON.parse(receiver.hits[1]!.body) as Record<string, any>;
    expect(body).toMatchObject({ type: 'job.done', jobId, creativeId, status: 'done' });
    const view = (await call('GET', `/jobs/${jobId}`)).json() as Record<string, any>;
    expect(body.files).toHaveLength(1);
    // The same files; the links on the platform's origin (here, the address it listens on: the GET came in as localhost).
    const local = (fs: Array<{ url: string }>) => fs.map((f) => ({ ...f, url: new URL(f.url).pathname + new URL(f.url).search }));
    expect(local(body.files)).toEqual(local(view.files));
    expect(new URL(body.files[0].url).origin).toBe(`http://127.0.0.1:${(app!.server.address() as { port: number }).port}`);
    await new Promise((r) => setTimeout(r, 300));
    expect(receiver.hits).toHaveLength(2);
  });

  it('undelivered events survive a restart and are retried with the same eventId', async () => {
    const { call, secret } = await setup();
    receiver.status = () => (receiver.hits.length <= 2 ? 500 : 200);
    await creative(call, 'post-2');
    await vi.waitFor(() => expect(receiver.hits).toHaveLength(1), { timeout: 20_000, interval: 50 });
    shift += 11_000; // the first retry is due 10 s later
    await vi.waitFor(() => expect(receiver.hits).toHaveLength(2), { timeout: 5000, interval: 20 });
    await app!.close();
    app = null;
    shift += 31_000; // the second retry, 30 s later, comes after the restart
    await boot();
    await vi.waitFor(() => expect(receiver.hits).toHaveLength(3), { timeout: 5000, interval: 20 });
    expect(receiver.hits[2]!.body).toBe(receiver.hits[0]!.body);
    expect(receiver.hits.every((h) => verify(secret, h))).toBe(true);
    // Each attempt is signed at its own time.
    expect(Number(receiver.hits[2]!.headers['x-ms-timestamp'])).toBeGreaterThan(Number(receiver.hits[0]!.headers['x-ms-timestamp']));
    await new Promise((r) => setTimeout(r, 300));
    expect(receiver.hits).toHaveLength(3);
  });

  it('a job cut by a shutdown gets job.failed (interrupted) after the restart, once', async () => {
    const { call, secret } = await setup();
    const project = (await call('POST', '/projects', { externalRef: 'p-cut', name: 'Cut' })).json().projectId as string;
    const r = await call('POST', `/projects/${project}/creatives`, { externalRef: 'cut', brief: 'Spring sale', kind: 'single' });
    expect(r.statusCode, r.body).toBe(201);
    const { jobId } = r.json() as { jobId: string };
    await runner.next(runner.runs.length); // the turn runs; the server stops before it ends
    await app!.close();
    app = null;
    expect(receiver.hits).toHaveLength(0);
    await boot();
    await vi.waitFor(() => expect(receiver.hits).toHaveLength(1), { timeout: 20_000, interval: 50 });
    expect(verify(secret, receiver.hits[0]!)).toBe(true);
    expect(JSON.parse(receiver.hits[0]!.body)).toMatchObject({ type: 'job.failed', jobId, status: 'failed', error: { code: 'interrupted' } });
    expect((await call('GET', `/jobs/${jobId}`)).json()).toMatchObject({ status: 'failed', error: { code: 'interrupted' } });
    await new Promise((res) => setTimeout(res, 800)); // several sweeps
    expect(receiver.hits).toHaveLength(1);
  });

  it('a restart while the event waits for the final cost: the event is still delivered after it', async () => {
    const { call } = await setup();
    const project = (await call('POST', '/projects', { externalRef: 'p-wait', name: 'Wait' })).json().projectId as string;
    const r = await call('POST', `/projects/${project}/creatives`, { externalRef: 'wait', brief: 'Spring sale', kind: 'single' });
    const { jobId, creativeId } = r.json() as { jobId: string; creativeId: string };
    const run = await runner.next(runner.runs.length);
    // Only a live estimate, no final usage: the ledger line has no known cost, the job's cost is not final, the event waits.
    run.emit({ kind: 'usage', live: true, tokens: { input: 10, output: 100, cacheRead: 0, cacheWrite: 0 }, costUsd: null });
    const block = parseStudioBlock(run.req.prompt)!;
    for (const f of block.formats) {
      const d = join(run.req.cwd, f.compositionDir!);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'composition.json'), JSON.stringify({ $schema: 'motion-studio/composition@1', width: f.width, height: f.height, fps: 30, duration: 0, background: '#112233', fonts: [], scenes: [], tracks: [] }));
    }
    run.finish({ write: false });
    await vi.waitFor(async () => expect((await call('GET', `/jobs/${jobId}`)).json().status).toBe('done'), { timeout: 20_000, interval: 200 });
    await new Promise((res) => setTimeout(res, 500));
    expect(receiver.hits).toHaveLength(0);
    await app!.close();
    app = null;
    shift += 11 * 60_000; // past the 10 minutes' wait
    await boot();
    await vi.waitFor(() => expect(receiver.hits).toHaveLength(1), { timeout: 20_000, interval: 50 });
    expect(JSON.parse(receiver.hits[0]!.body)).toMatchObject({ type: 'job.done', jobId, versionId: `${creativeId}.v1` });
    await new Promise((res) => setTimeout(res, 800));
    expect(receiver.hits).toHaveLength(1);
  });

  it('after 24 h a failed event is listed for the workspace admins', async () => {
    const { ws, admin, clientId } = await setup();
    receiver.status = () => 500;
    const event = new SvcOutbox(p.db, () => Date.now() + shift).enqueue(clientId, 'job.failed', { jobId: 'j_a', costUsd: 0 });
    shift += WEBHOOK_GIVE_UP_MS + 1000;
    const url = `/api/w/${ws}/service-clients/${clientId}/failed-events`;
    let listed: Array<Record<string, unknown>> = [];
    await vi.waitFor(async () => {
      const r = await admin(url);
      expect(r.statusCode, r.body).toBe(200);
      listed = r.json().events;
      expect(listed).toHaveLength(1);
    }, { timeout: 5000, interval: 50 });
    expect(listed[0]).toMatchObject({ eventId: event.eventId, type: 'job.failed', attempts: 1, lastError: 'http-500', event: { eventId: event.eventId, jobId: 'j_a' } });
    expect((await admin(`/api/w/${ws}/service-clients/nope/failed-events`)).statusCode).toBe(404);
  });
});
