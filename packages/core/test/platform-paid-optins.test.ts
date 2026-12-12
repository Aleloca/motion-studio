/**
 * Server phase 2, Task 2: the core's two opt-ins for the platform — `usageSink` (told every usage record appended) and
 * `paidGate` (asked before every paid provider call). Fake fetches only: no provider is ever called.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { creativeJobKey, usageRecordSchema, workspaceSettingsSchema, type PlatformActor, type UsageRecord } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { AppConfigStore } from '../src/app-config.ts';
import { ApprovalBroker } from '../src/approvals/broker.ts';
import { confirmPaid, type CorePaidGate } from '../src/approvals/confirm-paid.ts';
import type { BridgeContext } from '../src/bridge/bridge.ts';
import { providerTools } from '../src/bridge/provider-tools.ts';
import { Git } from '../src/git.ts';
import { JobQueue } from '../src/jobs/job-queue.ts';
import { NoMediaTools, type MediaTools } from '../src/media/media-tools.ts';
import { MemoryVault } from '../src/secrets/vault.ts';
import { platformHooks, type ServerDeps } from '../src/server/app.ts';
import { buildTestCore, testConfigDir } from './helpers/core-app.ts';
import type { CreativeTurnService } from '../src/creatives/creative-turns.ts';
import { cid, liveApp, type LiveApp } from './helpers/live-app.ts';
import { estimateSttCost } from '../src/transcription/pricing.ts';
import { TranscriptionService } from '../src/transcription/transcriber.ts';
import { writeSilentWav } from '../src/transcription/wav.ts';
import { UsageLedger, usageLedgerFile } from '../src/usage/usage-ledger.ts';
import { CodedError } from '../src/workspace-store.ts';
import { testDownloads } from './helpers/downloads.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const OPENAI = 'sk-test-openai-0123456789';
const PNG = Buffer.from('iVBORw0KGgo=', 'base64');
const ACTOR: PlatformActor = { userId: '11111111-1111-4111-8111-111111111111', label: 'ada@example.com', role: 'member' };
const media: MediaTools = { ...NoMediaTools, available: true, probe: async () => ({ width: 8, height: 8, durationSec: null }) as never };

let base: string;
let app: FastifyInstance | null;
let broker: ApprovalBroker;
let calls: string[];
const fakeFetch = (async (url: string) => {
  calls.push(url);
  if (url.startsWith('https://api.openai.com/v1/images')) return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }), { status: 200 });
  if (url.startsWith('https://api.openai.com/v1/audio/')) return new Response(new Uint8Array([7, 7]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  return new Response('no', { status: 404 });
}) as unknown as typeof fetch;

beforeEach(async () => { base = await mkdtemp(join(tmpdir(), 'ms-optins-')); broker = new ApprovalBroker({ configDir: testConfigDir(), broadcast: () => {} }); calls = []; app = null; });
afterEach(async () => { await app?.close(); vi.restoreAllMocks(); });

/** A core behind a fake platform front (every request acts for ACTOR), with the opt-ins given. */
async function boot(extra: Partial<ServerDeps>, settings: { confirmPaidProviders: boolean } = { confirmPaidProviders: false }) {
  const vault = new MemoryVault();
  await vault.set('openai', OPENAI);
  const a = await buildTestCore({ requireSandbox: false, workspace: join(base, 'ws'), downloads: testDownloads(join(base, 'downloads')),
    sandbox: async () => ({ available: false, reason: 'test' }), appConfig: new AppConfigStore(join(base, 'config')), git: new Git(), doctor: async () => [],
    runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), vault, approvals: broker, media, generateHttp: { fetch: fakeFetch },
    trustedFront: { publicApiBase: '/api', actor: () => ACTOR, authorize: () => undefined },
    ...extra,
  });
  app = a;
  await a.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
  await a.inject({ method: 'PUT', url: '/api/settings', payload: settings });
  return a;
}
const image = (a: FastifyInstance) => a.inject({ method: 'POST', url: '/api/projects/acme/generate', payload: { kind: 'image', provider: 'openai', prompt: 'A blue banner', options: { width: 1024, height: 1024 } } });
const settle = async (a: FastifyInstance, jobId: string) => {
  await vi.waitFor(async () => { const j = (await a.inject('/api/jobs')).json().find((x: { id: string }) => x.id === jobId); expect(['succeeded', 'failed', 'cancelled']).toContain(j.state); }, { timeout: 10_000 });
  return (await a.inject('/api/jobs')).json().find((x: { id: string }) => x.id === jobId);
};
const paidCtx = (projectDir: string) => ({ jobId: 'j1', projectSlug: 'acme', projectDir, creativeSlug: null, signal: new AbortController().signal });

describe('without hooks', () => {
  it('without hooks the ledger and confirmPaid behave as before', async () => {
    const ledger = new UsageLedger();
    const dir = await mkdtemp(join(tmpdir(), 'ms-optins-p-'));
    const record: UsageRecord = usageRecordSchema.parse({
      at: new Date().toISOString(), jobId: 'j1', kind: 'paid', creativeSlug: null, version: null, attempt: null,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.2, models: [], durationMs: null, outcome: 'ok',
      sessionId: null, cumulativeCostUsd: null, cumulativeModels: [],
    });
    expect(await ledger.append(dir, record)).toEqual(record);
    expect((await readFile(usageLedgerFile(dir), 'utf8')).trim()).toBe(JSON.stringify(record));
    // No gate: the confirmation is asked as before, with the detail unchanged; nothing to release afterwards.
    const settings = async () => workspaceSettingsSchema.parse({ schemaVersion: 1, confirmPaidProviders: true });
    const asked = confirmPaid({ approvals: broker, settings }, paidCtx(dir), 'provider:openai-images', 'Title', 'The detail');
    await vi.waitFor(() => expect(broker.pending()).toHaveLength(1));
    expect(broker.pending()[0]).toMatchObject({ toolName: 'provider:openai-images', title: 'Title', detail: 'The detail', kind: 'provider' });
    await broker.decide(broker.pending()[0]!.id, 'once');
    expect(typeof (await asked)).toBe('function');
    // Off: nothing is asked.
    const off = async () => workspaceSettingsSchema.parse({ schemaVersion: 1, confirmPaidProviders: false });
    await confirmPaid({ approvals: broker, settings: off }, paidCtx(dir), 'provider:openai-images', 'Title', 'The detail');
    expect(broker.pending()).toEqual([]);
  });
});

describe('usageSink', () => {
  it('usageSink receives a paid record from a generate job with the actor', async () => {
    const seen: Array<{ projectDir: string; record: UsageRecord; actor: PlatformActor | null }> = [];
    const a = await boot({ usageSink: (e) => { seen.push(e); } });
    const r = await image(a);
    expect(r.statusCode).toBe(202);
    expect((await settle(a, r.json().jobId)).state).toBe('succeeded');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.projectDir).toBe(join(base, 'ws', 'acme'));
    expect(seen[0]!.record).toMatchObject({ jobId: r.json().jobId, kind: 'paid', paid: { provider: 'openai', service: 'images' } });
    expect(seen[0]!.actor).toEqual(ACTOR);
  });
  it('a sink that throws is logged and never fails the job', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const a = await boot({ usageSink: () => { throw new Error('sink down'); } });
    const r = await image(a);
    expect((await settle(a, r.json().jobId)).state).toBe('succeeded');
    expect(warn.mock.calls.some((c) => String(c[0]).includes('sink down'))).toBe(true);
    // The record is in the ledger all the same.
    expect((await readFile(usageLedgerFile(join(base, 'ws', 'acme')), 'utf8')).trim().split('\n')).toHaveLength(1);
  });
});

describe('paidGate', () => {
  it('paidGate ok:false aborts an image generation before any provider fetch (fake fetch never called) with 409 budget-exceeded', async () => {
    const gate = vi.fn((_e: Parameters<NonNullable<ServerDeps['paidGate']>>[0]) => ({ ok: false as const, code: 'budget-exceeded' as const, message: 'Monthly OpenAI budget reached.' }));
    const a = await boot({ paidGate: gate });
    const r = await image(a);
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ code: 'budget-exceeded', error: 'Monthly OpenAI budget reached.' });
    expect(calls).toEqual([]);
    expect(gate).toHaveBeenCalledWith({ provider: 'openai', operation: 'provider:openai-images', estimatedUsd: expect.any(Number), actor: ACTOR, jobId: expect.any(String) });
    expect(gate.mock.calls[0]![0].estimatedUsd).toBeGreaterThan(0);
    expect((await a.inject('/api/jobs')).json()).toEqual([]);
  });
  it('a gate that refuses once the job runs fails it with the message, before any fetch; every pass is released', async () => {
    const release = vi.fn();
    let n = 0;
    const a = await boot({ paidGate: () => (n++ === 0 ? { ok: true, release } : { ok: false, code: 'budget-exceeded', message: 'Budget reached meanwhile.' }) });
    const r = await image(a);
    expect(r.statusCode).toBe(202);
    const job = await settle(a, r.json().jobId);
    expect(job).toMatchObject({ state: 'failed', error: 'Budget reached meanwhile.' });
    expect(calls).toEqual([]);
    expect(release).toHaveBeenCalledTimes(1);
  });
  it('paidGate warn text appears in the approval request', async () => {
    const releases: string[] = [];
    const a = await boot({ paidGate: (e) => ({ ok: true, warn: 'This workspace has used 85% of its OpenAI budget.', release: () => { releases.push(`${e.operation}:${calls.length}`); } }) }, { confirmPaidProviders: true });
    const r = await image(a);
    expect(r.statusCode).toBe(202);
    await vi.waitFor(() => expect(broker.pending()).toHaveLength(1), { timeout: 10_000 });
    expect(broker.pending()[0]!.detail).toContain('This workspace has used 85% of its OpenAI budget.');
    expect(calls).toEqual([]);
    await broker.decide(broker.pending()[0]!.id, 'once');
    expect((await settle(a, r.json().jobId)).state).toBe('succeeded');
    // The POST's check is released at once (no call yet), the job's once the provider has answered.
    expect(releases).toEqual(['provider:openai-images:0', 'provider:openai-images:1']);
  });
  it('a declined confirmation releases the pass without a call', async () => {
    const release = vi.fn();
    const gate: CorePaidGate = () => ({ ok: true, release });
    const dir = await mkdtemp(join(tmpdir(), 'ms-optins-p-'));
    const settings = async () => workspaceSettingsSchema.parse({ schemaVersion: 1, confirmPaidProviders: true });
    const asked = confirmPaid({ approvals: broker, settings, paidGate: gate }, paidCtx(dir), 'provider:openai-images', 'Title', 'The detail', undefined, { provider: 'openai', estimatedUsd: 0.2 });
    await vi.waitFor(() => expect(broker.pending()).toHaveLength(1));
    await broker.decide(broker.pending()[0]!.id, 'deny');
    await expect(asked).rejects.toMatchObject({ status: 403 });
    expect(release).toHaveBeenCalledTimes(1);
  });
  it('the agent tools ask the gate with the job, the operation and an estimate; a refusal sends nothing', async () => {
    const seen: unknown[] = [];
    const gate: CorePaidGate = (e) => { seen.push(e); return { ok: false, code: 'budget-exceeded', message: 'No budget left.' }; };
    const projectDir = await mkdtemp(join(tmpdir(), 'ms-optins-p-'));
    const ctx: BridgeContext = { jobId: 'agent-1', kind: 'creative', projectSlug: 'acme', projectDir, creativeSlug: 'c1', sandboxed: false, autoApproveAtStart: false, emit: () => {}, signal: new AbortController().signal };
    const tools = providerTools({
      vault: new MemoryVault({ OPENAI_API_KEY: 'sk-test' }), approvals: broker, media: NoMediaTools, fetch: fakeFetch, broadcast: () => {}, paidGate: gate,
      lookup: async () => [{ address: '93.184.216.34', family: 4 as const }],
      settings: async () => workspaceSettingsSchema.parse({ schemaVersion: 1, confirmPaidProviders: false }),
    });
    const err = await tools.generate_image!(ctx, { prompt: 'x', width: 1024, height: 1024 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CodedError);
    expect(err).toMatchObject({ status: 409, apiCode: 'budget-exceeded', message: 'No budget left.' });
    const tts = await tools.tts!(ctx, { text: 'Ciao a tutti', provider: 'openai' }).catch((e: unknown) => e);
    expect(tts).toMatchObject({ status: 409, apiCode: 'budget-exceeded' });
    expect(calls).toEqual([]);
    expect(seen).toEqual([
      { jobId: 'agent-1', provider: 'openai', operation: 'provider:openai-images', estimatedUsd: expect.any(Number) },
      { jobId: 'agent-1', provider: 'openai', operation: 'provider:tts-openai', estimatedUsd: expect.any(Number) },
    ]);
  });
});

describe('paid transcription', () => {
  it('paid STT goes through the gate with an estimate', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-optins-stt-'));
    const cfg = new AppConfigStore(join(dir, 'config'));
    const vault = new MemoryVault();
    await vault.set('openai', 'k');
    const wav = join(dir, 'audio.wav');
    await writeSilentWav(wav, 90);
    const sttCalls: string[] = [];
    const fetchImpl = (async (url: string) => {
      sttCalls.push(url);
      return new Response(JSON.stringify({ language: 'italian', duration: 90, text: 'Ciao.', segments: [{ id: 0, seek: 0, start: 0, end: 2, text: ' Ciao.' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const seen: unknown[] = [];
    const release = vi.fn();
    let refuse = false;
    const gate: CorePaidGate = (e) => {
      seen.push({ ...e, calls: sttCalls.length });
      return refuse ? { ok: false, code: 'budget-exceeded', message: 'STT budget reached.' } : { ok: true, release };
    };
    const svc = new TranscriptionService({ config: cfg, vault, ledger: new UsageLedger(), appDataDir: null, fetch: fetchImpl, detect: async () => [], paidGate: gate });
    const r = await svc.transcribe({ ref: { projectDir: dir }, jobId: 'an-1', wav, durationSec: 90, signal: new AbortController().signal, method: 'openai' });
    expect(r.kind).toBe('openai');
    expect(seen).toEqual([{ jobId: 'an-1', provider: 'openai', operation: 'transcription:openai', estimatedUsd: estimateSttCost('openai', 90), calls: 0 }]);
    expect(release).toHaveBeenCalledTimes(1);
    // Refused: no request, and the refusal is not turned into a silent skip.
    refuse = true;
    const err = await svc.transcribe({ ref: { projectDir: dir }, jobId: 'an-2', wav, durationSec: 90, signal: new AbortController().signal, method: 'openai' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 409, apiCode: 'budget-exceeded', message: 'STT budget reached.' });
    expect(sttCalls).toHaveLength(1);
  });
});

describe('the actor of background jobs', () => {
  it('a job keeps the actor of the scope it was queued in, runs inside it, and its own jobs inherit it', async () => {
    const scope = new AsyncLocalStorage<PlatformActor | null>();
    const queue = new JobQueue({ concurrency: 1, actorScope: scope });
    const OTHER = { ...ACTOR, userId: '22222222-2222-4222-8222-222222222222', label: 'bob@example.com' };
    const seenInRun: Array<PlatformActor | null | undefined> = [];
    let childId = '';
    let releaseFirst: (() => void) | null = null;
    const first = scope.run(OTHER, () => queue.enqueue({ key: 'a', kind: 'asset-generation', label: 'a', run: () => new Promise<void>((res) => { releaseFirst = res; }) }));
    const second = scope.run(ACTOR, () => queue.enqueue({
      key: 'b', kind: 'asset-generation', label: 'b',
      run: async () => {
        seenInRun.push(scope.getStore());
        childId = queue.enqueue({ key: 'c', kind: 'asset-generation', label: 'c', run: async () => { seenInRun.push(scope.getStore()); } }).id;
      },
    }));
    const outside = queue.enqueue({ key: 'd', kind: 'asset-generation', label: 'd', run: async () => {} });
    expect(queue.actorOf(first.id)).toEqual(OTHER);
    expect(queue.actorOf(second.id)).toEqual(ACTOR);
    expect(queue.actorOf(outside.id)).toBeNull();
    expect(queue.actorOf('unknown')).toBeUndefined();
    // The second job starts when the first (OTHER's) ends: it still runs as ACTOR, never as whoever freed the slot.
    await vi.waitFor(() => expect(releaseFirst).not.toBeNull());
    scope.run(OTHER, () => releaseFirst!());
    await queue.whenIdle();
    expect(seenInRun).toEqual([ACTOR, ACTOR]);
    expect(queue.actorOf(childId)).toEqual(ACTOR);
  });
});

describe('the actor of queued requests (fix round 1)', () => {
  const B_ACTOR: PlatformActor = { userId: '33333333-3333-4333-8333-333333333333', label: 'bea@example.com', role: 'member' };
  /** A live app behind a fake front: a request with `x-test-user: b` acts for B, any other for ACTOR. */
  const twoUsers = async () => {
    let turns: CreativeTurnService | null = null;
    const s = await liveApp({
      onSubtitles: (_sub, t) => { turns = t; },
      extra: { trustedFront: { publicApiBase: '/api', actor: (req) => (req.headers['x-test-user'] === 'b' ? B_ACTOR : ACTOR), authorize: () => undefined } },
    });
    const queue = (turns! as unknown as { deps: { queue: JobQueue } }).deps.queue;
    return { s, turns: turns!, queue };
  };
  let live: LiveApp | null = null;
  afterEach(async () => { await live?.app.close(); live = null; });

  it('a request B queues while A\'s turn runs becomes a turn that acts for B', async () => {
    const { s, queue } = await twoUsers();
    live = s;
    const first = (await s.app.inject({ method: 'POST', url: `${s.url}/turns`, payload: { text: 'Primo' } })).json();
    const run = await s.runner.next(0);
    const q = await s.app.inject({ method: 'POST', url: `${s.url}/messages`, headers: { 'x-test-user': 'b' }, payload: { clientId: cid(), text: 'Dopo', mode: 'queued' } });
    expect(q.json().outcome).toBe('queued');
    run.finish(); // A's turn ends: B's request starts by itself, from the end of A's turn
    const second = await s.runner.next(1);
    expect(second.req.prompt).toContain('Dopo');
    const next = (await s.jobs()).find((j: { id: string }) => j.id !== first.id)!;
    expect(queue.actorOf(first.id)).toEqual(ACTOR);
    expect(queue.actorOf(next.id)).toEqual(B_ACTOR);
    second.finish();
    await s.waitIdle();
  });

  it('a queue resumed when a translation ends starts B\'s request as B, not as whoever ended the translation', async () => {
    const { s, turns, queue } = await twoUsers();
    live = s;
    const ref = (turns as unknown as { refs: Map<string, unknown> }).refs;
    const key = creativeJobKey(join(s.base, 'ws'), 'acme', s.slug);
    // A translation of the creative (same job key), queued and ended in A's scope.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    queue.runAs(ACTOR, () => queue.enqueue({ id: 'loc-1', key, kind: 'localize', label: 'x', run: async () => { await gate; } }));
    const q = await s.app.inject({ method: 'POST', url: `${s.url}/messages`, headers: { 'x-test-user': 'b' }, payload: { clientId: cid(), text: 'Dopo la traduzione', mode: 'queued' } });
    expect(q.json().outcome).toBe('queued');
    expect(ref.has(key)).toBe(true);
    // B's own request also tries to start the queue (nothing starts: the translation runs); let that attempt end first, so
    // only the translation's end can start it.
    await new Promise((r) => setTimeout(r, 50));
    await (turns as unknown as { locks: { run: (k: string, fn: () => Promise<void>) => Promise<void> } }).locks.run(key, async () => {});
    expect(s.runner.runs).toHaveLength(0);
    queue.runAs(ACTOR, () => release());
    const run = await s.runner.next(0);
    expect(run.req.prompt).toContain('Dopo la traduzione');
    const turn = (await s.jobs()).find((j: { kind: string }) => j.kind !== 'localize')!;
    expect(queue.actorOf(turn.id)).toEqual(B_ACTOR);
    run.finish();
    await s.waitIdle();
  });

  it('job listeners run in no one\'s scope', async () => {
    const scope = new AsyncLocalStorage<PlatformActor | null>();
    const seen: Array<PlatformActor | null | undefined> = [];
    const queue = new JobQueue({ concurrency: 1, actorScope: scope, onUpdate: () => { seen.push(scope.getStore()); } });
    scope.run(ACTOR, () => queue.enqueue({ key: 'a', kind: 'asset-generation', label: 'a', run: async () => {} }));
    await queue.whenIdle();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((a) => a === null)).toBe(true);
    expect(scope.run(ACTOR, () => queue.currentActor())).toEqual(ACTOR);
    expect(queue.runAs(B_ACTOR, () => queue.currentActor())).toEqual(B_ACTOR);
  });

  it('the hooks name the job\'s actor, null for a job the queue does not know (never the calling scope\'s)', async () => {
    const scope = new AsyncLocalStorage<PlatformActor | null>();
    const queue = new JobQueue({ concurrency: 1, actorScope: scope });
    const job = scope.run(B_ACTOR, () => queue.enqueue({ key: 'a', kind: 'asset-generation', label: 'a', run: async () => {} }));
    const gate = vi.fn((_e: Parameters<NonNullable<ServerDeps['paidGate']>>[0]) => ({ ok: true as const }));
    const sink = vi.fn();
    const hooks = platformHooks(queue, { paidGate: gate, usageSink: sink });
    const e = { provider: 'openai' as const, operation: 'provider:openai-images', estimatedUsd: 0.2 };
    scope.run(ACTOR, () => {
      hooks.paidGate!({ jobId: job.id, ...e });
      hooks.paidGate!({ jobId: 'gone', ...e });
      hooks.paidGate!({ jobId: 'not-yet', ...e, actor: ACTOR });
      hooks.onAppend!('/p', { jobId: 'gone' } as UsageRecord);
      hooks.onAppend!('/p', { jobId: job.id } as UsageRecord);
    });
    expect(gate.mock.calls.map((c) => c[0].actor)).toEqual([B_ACTOR, null, ACTOR]);
    // The job is passed on: the platform's budgets key the call's reservation by it (Task 3).
    expect(gate.mock.calls.map((c) => c[0].jobId)).toEqual([job.id, 'gone', 'not-yet']);
    expect(sink.mock.calls.map((c) => c[0].actor)).toEqual([null, B_ACTOR]);
    expect(platformHooks(queue, {})).toEqual({});
    await queue.whenIdle();
  });
});
