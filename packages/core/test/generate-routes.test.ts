import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { AppConfigStore } from '../src/app-config.ts';
import { ApprovalBroker } from '../src/approvals/broker.ts';
import { PermissionsStore } from '../src/approvals/permissions-store.ts';
import { Git } from '../src/git.ts';
import { LibraryStore } from '../src/library/library-store.ts';
import { NoMediaTools, type MediaTools } from '../src/media/media-tools.ts';
import { checkVideo } from '../src/providers/higgsfield.ts';
import { PendingVideos } from '../src/providers/higgsfield-pending.ts';
import { KeyCheckCache } from '../src/providers/key-check.ts';
import type { LookupFn } from '../src/providers/safe-fetch.ts';
import { MemoryVault } from '../src/secrets/vault.ts';
import type { ServerDeps } from '../src/server/app.ts';
import { buildTestCore, testConfigDir } from './helpers/core-app.ts';
import { testDownloads } from './helpers/downloads.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const OPENAI = 'sk-test-openai-0123456789';
const ELEVEN = 'xi-secret-key-0123456789';
const PNG = Buffer.from('iVBORw0KGgo=', 'base64');
const P = '/api/projects/acme';
let app: FastifyInstance;
let base: string;
let broker: ApprovalBroker;
let keyChecks: KeyCheckCache;
let calls: Array<{ url: string; body: string }>;
let status: number;
let hang: boolean;
let voicesDenied = false;
const media: MediaTools = { ...NoMediaTools, available: true, probe: async () => ({ width: 8, height: 8, durationSec: null }) as never, probeAudio: async () => ({ durationSec: 4.5 }) };

const HIGGS = 'hf-id:hf-secret-0123456789';
const HF = 'https://api.higgsfield.ai';
const CLIP = 'https://cdn.example/clip.mp4';
const publicLookup: LookupFn = async () => [{ address: '142.250.180.3', family: 4 }];
/** Higgsfield's answers: each estimate takes the next figure (the last one stays), each status poll the next state. */
let hfEstimates: number[];
let hfEstimateStatus: number;
let hfStatuses: string[];
let hfCancelled: Set<string>;
let hfRequests: number;
const hfJson = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
function higgsfield(url: string, init?: RequestInit): Response {
  const method = init?.method ?? 'GET';
  if (url === CLIP) return new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), { status: 200, headers: { 'content-type': 'video/mp4' } });
  if (url.startsWith(`${HF}/estimate/`)) return hfEstimateStatus === 200 ? hfJson({ usd: hfEstimates.length > 1 ? hfEstimates.shift() : hfEstimates[0] }) : hfJson({ detail: 'down' }, hfEstimateStatus);
  const cancel = /\/requests\/([^/]+)\/cancel$/.exec(url);
  if (cancel) { hfCancelled.add(cancel[1]!); return hfJson({}); }
  const status = /\/requests\/([^/]+)\/status$/.exec(url);
  if (status) {
    if (hfCancelled.has(status[1]!)) return hfJson({ status: 'canceled' });
    const s = hfStatuses.length > 1 ? hfStatuses.shift()! : hfStatuses[0]!;
    return hfJson(s === 'completed' ? { status: s, video: { url: CLIP } } : { status: s });
  }
  if (method === 'DELETE') return new Response(null, { status: 204 });
  if (method === 'POST') { const id = `req-${++hfRequests}`; return hfJson({ request_id: id, cancel_url: `${HF}/requests/${id}/cancel` }); }
  return new Response('no', { status: 404 });
}

const fakeFetch = (async (url: string, init?: RequestInit) => {
  calls.push({ url, body: typeof init?.body === 'string' ? init.body : '' });
  if (url.startsWith(HF) || url === CLIP) return higgsfield(url, init);
  if (voicesDenied && url.startsWith('https://api.elevenlabs.io/v2/voices')) return new Response(JSON.stringify({ detail: { status: 'missing_permissions', message: 'The API key you used is missing the permission voices_read to execute this operation.' } }), { status: 401 });
  if (hang) return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
  if (status !== 200) return new Response('{"error":"denied"}', { status });
  if (url.startsWith('https://api.openai.com/v1/images')) return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }), { status: 200 });
  if (url.startsWith('https://api.openai.com/v1/audio/speech') || url.startsWith('https://api.elevenlabs.io/v1/')) return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
  if (url.startsWith('https://api.elevenlabs.io/v2/voices')) return new Response(JSON.stringify({ voices: [{ voice_id: 'v1' }] }), { status: 200 });
  return new Response('no', { status: 404 });
}) as unknown as typeof fetch;

async function boot(keys: Record<string, string> = { openai: OPENAI, elevenlabs: ELEVEN, higgsfield: HIGGS }, settings: { confirmPaidProviders?: boolean } = { confirmPaidProviders: false }, extra: Partial<ServerDeps> = {}) {
  const vault = new MemoryVault();
  for (const [k, v] of Object.entries(keys)) await vault.set(k as 'openai', v);
  app = await buildTestCore({ requireSandbox: false, workspace: join(base, 'ws'), downloads: testDownloads(join(base, 'downloads')),
    sandbox: async () => ({ available: false, reason: 'test' }), appConfig: new AppConfigStore(join(base, 'config')), git: new Git(), doctor: async () => [],
    runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), vault, approvals: broker, keyChecks, media, generateHttp: { fetch: fakeFetch, lookup: publicLookup }, videoRun: { pollMs: 1 }, ...extra,
  });
  await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
  if (Object.keys(settings).length) await app.inject({ method: 'PUT', url: '/api/settings', payload: settings });
}
const post = (payload: unknown) => app.inject({ method: 'POST', url: `${P}/generate`, payload: payload as never });
const settle = async (jobId: string) => {
  await vi.waitFor(async () => { const j = (await app.inject('/api/jobs')).json().find((x: { id: string }) => x.id === jobId); expect(['succeeded', 'failed', 'cancelled']).toContain(j.state); }, { timeout: 10_000 });
  return (await app.inject('/api/jobs')).json().find((x: { id: string }) => x.id === jobId);
};
const assets = async () => new LibraryStore(join(base, 'ws', 'acme'), media).listAssets();

beforeEach(async () => { base = await mkdtemp(join(tmpdir(), 'ms-gen-')); broker = new ApprovalBroker({ configDir: testConfigDir(), broadcast: () => {} }); keyChecks = new KeyCheckCache(); calls = []; status = 200; hang = false; voicesDenied = false; hfEstimates = [0.245]; hfEstimateStatus = 200; hfStatuses = ['queued', 'in_progress', 'completed']; hfCancelled = new Set(); hfRequests = 0; });
afterEach(async () => { await app.close(); vi.restoreAllMocks(); });

describe('generate route', () => {
  it('generates an image as an asset-generation job and registers it with provider and model', async () => {
    await boot();
    const r = await post({ kind: 'image', provider: 'openai', prompt: 'A blue banner', options: { width: 1024, height: 1024 } });
    expect(r.statusCode).toBe(202);
    const job = await settle(r.json().jobId);
    expect(job).toMatchObject({ kind: 'asset-generation', state: 'succeeded' });
    expect(calls[0]!.url).toBe('https://api.openai.com/v1/images/generations');
    const [a] = await assets();
    expect(a).toMatchObject({ origin: 'generated', kind: 'image', provider: 'openai', model: 'gpt-image-2', description: 'A blue banner' });
    expect(a!.file).toMatch(/^generated\/.+\.png$/);
    expect(a!.bytes).toBeGreaterThan(0);
  });
  it('generates a voice-over with each provider', async () => {
    await boot();
    const o = await settle((await post({ kind: 'voice', provider: 'openai', text: 'Hello there', options: { voice: 'marin' } })).json().jobId);
    expect(o.state).toBe('succeeded');
    const e = await settle((await post({ kind: 'voice', provider: 'elevenlabs', text: 'Ciao a tutti', options: { voice: 'v1', name: 'ciao' } })).json().jobId);
    expect(e.state).toBe('succeeded');
    const list = await assets();
    expect(list.map((x) => x.provider).sort()).toEqual(['elevenlabs', 'openai']);
    expect(list.find((x) => x.provider === 'elevenlabs')).toMatchObject({ kind: 'audio', durationSec: 4.5, model: 'eleven_multilingual_v2', file: 'audio/ciao.mp3', attribution: 'Voce generata con AI (ElevenLabs)' });
    expect(list.find((x) => x.provider === 'openai')!.model).toBe('gpt-4o-mini-tts');
  });
  it('generates a sound effect and music, probed and attributed', async () => {
    await boot();
    expect((await settle((await post({ kind: 'sfx', provider: 'elevenlabs', prompt: 'Door slam', options: { durationSec: 2, loop: true } })).json().jobId)).state).toBe('succeeded');
    expect((await settle((await post({ kind: 'music', provider: 'elevenlabs', prompt: 'Calm piano', options: { durationSec: 30, instrumental: true } })).json().jobId)).state).toBe('succeeded');
    const list = await assets();
    expect(list.find((x) => x.model === 'eleven_text_to_sound_v3')).toMatchObject({ provider: 'elevenlabs', loop: true, durationSec: 4.5, bytes: 4, attribution: 'Generato con AI (ElevenLabs)' });
    expect(list.find((x) => x.model === 'music_v1')).toMatchObject({ provider: 'elevenlabs', description: 'Calm piano' });
    expect(JSON.parse(calls.find((c) => c.url.includes('/v1/music'))!.body)).toMatchObject({ music_length_ms: 30_000, force_instrumental: true });
    expect(keyChecks.capabilities('elevenlabs')).toMatchObject({ sfx: { status: 'ok' }, music: { status: 'ok' } });
  });
  it('asks for confirmation (the approval card) and runs only after "once"', async () => {
    await boot({ openai: OPENAI, elevenlabs: ELEVEN }, { confirmPaidProviders: true });
    const { jobId } = (await post({ kind: 'music', provider: 'elevenlabs', prompt: 'Calm piano', options: { durationSec: 30 } })).json();
    await vi.waitFor(() => expect(broker.pending()).toHaveLength(1), { timeout: 10_000 });
    expect(broker.pending()[0]).toMatchObject({ jobId, kind: 'provider', toolName: 'provider:music-elevenlabs', projectSlug: 'acme' });
    expect(calls).toEqual([]);
    await broker.decide(broker.pending()[0]!.id, 'once');
    expect((await settle(jobId)).state).toBe('succeeded');
    expect(calls).toHaveLength(1);
  });
  it('"always" stores the per-project rule so the next Generate does not ask', async () => {
    await boot({ openai: OPENAI, elevenlabs: ELEVEN }, { confirmPaidProviders: true });
    const { jobId } = (await post({ kind: 'sfx', provider: 'elevenlabs', prompt: 'Whoosh' })).json();
    await vi.waitFor(() => expect(broker.pending()).toHaveLength(1), { timeout: 10_000 });
    await broker.decide(broker.pending()[0]!.id, 'always');
    await settle(jobId);
    expect(await new PermissionsStore(join(base, 'ws', 'acme')).has('provider:sfx-elevenlabs')).toBe(true);
    const next = await settle((await post({ kind: 'sfx', provider: 'elevenlabs', prompt: 'Whoosh 2' })).json().jobId);
    expect(next.state).toBe('succeeded');
    expect(broker.pending()).toEqual([]);
  });
  it('a denied confirmation makes no provider call and registers nothing', async () => {
    await boot({ openai: OPENAI, elevenlabs: ELEVEN }, { confirmPaidProviders: true });
    const { jobId } = (await post({ kind: 'image', provider: 'openai', prompt: 'x', options: {} })).json();
    await vi.waitFor(() => expect(broker.pending()).toHaveLength(1), { timeout: 10_000 });
    await broker.decide(broker.pending()[0]!.id, 'deny');
    expect((await settle(jobId)).state).toBe('failed');
    expect(calls).toEqual([]);
    expect(await assets()).toEqual([]);
  });
  it('cancelling while the approval is pending drops the card; cancelling during the call aborts it and leaves no file', async () => {
    await boot({ openai: OPENAI, elevenlabs: ELEVEN }, { confirmPaidProviders: true });
    const a = (await post({ kind: 'sfx', provider: 'elevenlabs', prompt: 'Whoosh' })).json().jobId;
    await vi.waitFor(() => expect(broker.pending()).toHaveLength(1), { timeout: 10_000 });
    expect((await app.inject({ method: 'POST', url: `/api/jobs/${a}/cancel` })).json()).toEqual({ cancelled: true });
    expect((await settle(a)).state).toBe('cancelled');
    expect(broker.pending()).toEqual([]);
    await app.inject({ method: 'PUT', url: '/api/settings', payload: { confirmPaidProviders: false } });
    hang = true;
    const b = (await post({ kind: 'sfx', provider: 'elevenlabs', prompt: 'Whoosh' })).json().jobId;
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 10_000 });
    await app.inject({ method: 'POST', url: `/api/jobs/${b}/cancel` });
    expect((await settle(b)).state).toBe('cancelled');
    expect(await assets()).toEqual([]);
    expect(await readdir(join(base, 'ws', 'acme', 'assets')).then((l) => l.filter((f) => f !== '.gitkeep' && f !== 'audio' && f !== 'assets.json'))).toEqual([]);
  });
  it('a 401 or 403 records the capability as missing and fails without the key anywhere', async () => {
    await boot();
    status = 403;
    const job = await settle((await post({ kind: 'music', provider: 'elevenlabs', prompt: 'Calm piano', options: { durationSec: 30 } })).json().jobId);
    expect(job.state).toBe('failed');
    // A bare 403 (a region, an organization verification, a firewall) is unavailable, but names no permission.
    expect(keyChecks.capabilities('elevenlabs').music).toMatchObject({ status: 'missing' });
    expect(keyChecks.capabilities('elevenlabs').music).not.toHaveProperty('permission');
    // A 401 that does not read as a missing permission (here a bare "denied") is not recorded (fix round 2).
    status = 401;
    await settle((await post({ kind: 'image', provider: 'openai', prompt: 'x' })).json().jobId);
    expect(keyChecks.capabilities('openai').images).toBeUndefined();
    const everything = JSON.stringify([(await app.inject('/api/jobs')).json(), keyChecks.get('elevenlabs'), keyChecks.get('openai')]);
    expect(everything).not.toContain(ELEVEN);
    expect(everything).not.toContain(OPENAI);
  });
  it('ElevenLabs voice with no voice id: a refused voice list blames voices_read, not text_to_speech (Review Focus 3 key)', async () => {
    await boot();
    voicesDenied = true;
    const job = await settle((await post({ kind: 'voice', provider: 'elevenlabs', text: 'Ciao a tutti', options: {} })).json().jobId);
    expect(job.state).toBe('failed');
    expect(keyChecks.capabilities('elevenlabs').voices).toMatchObject({ status: 'missing', permission: 'voices_read' });
    expect(keyChecks.capabilities('elevenlabs').tts).toBeUndefined();
    expect(calls.some((c) => c.url.includes('/v1/text-to-speech/'))).toBe(false);
    voicesDenied = false;
    const ok = await settle((await post({ kind: 'voice', provider: 'elevenlabs', text: 'Ciao a tutti', options: {} })).json().jobId);
    expect(ok.state).toBe('succeeded');
    expect(keyChecks.capabilities('elevenlabs')).toMatchObject({ voices: { status: 'ok' }, tts: { status: 'ok' } });
  });
  it('validates before queuing anything: shapes, limits and missing keys, with localized messages', async () => {
    await boot({ elevenlabs: ELEVEN });
    const bad = async (payload: unknown, code = 400) => { const r = await post(payload); expect(r.statusCode).toBe(code); expect((await app.inject('/api/jobs')).json()).toEqual([]); return r.json().error as string; };
    await bad({ kind: 'nope' });
    await bad({ kind: 'sfx', provider: 'openai', prompt: 'x' });
    await bad({ kind: 'sfx', provider: 'elevenlabs', prompt: '   ' });
    expect(await bad({ kind: 'sfx', provider: 'elevenlabs', prompt: 'x', options: { durationSec: 31 } })).toContain('30');
    expect(await bad({ kind: 'music', provider: 'elevenlabs', prompt: 'x', options: { durationSec: 5 } })).toContain('300');
    await bad({ kind: 'music', provider: 'elevenlabs', prompt: 'x', options: {} });
    await bad({ kind: 'sfx', provider: 'elevenlabs', prompt: 'x'.repeat(1001) });
    await bad({ kind: 'voice', provider: 'elevenlabs', text: 'hi', options: { voice: '../x' } });
    await bad({ kind: 'sfx', provider: 'elevenlabs', prompt: 'x', extra: 1 });
    expect(await bad({ kind: 'image', provider: 'openai', prompt: 'x' })).toContain('OpenAI');
    expect((await app.inject({ method: 'POST', url: '/api/projects/ghost/generate', payload: { kind: 'sfx', provider: 'elevenlabs', prompt: 'x' } })).statusCode).toBe(404);
    expect(calls).toEqual([]);
  });
  it('refuses at POST a voice of the other provider, before any job, confirmation or request (final review I1)', async () => {
    await boot(undefined, { confirmPaidProviders: true });
    const refused = async (payload: unknown) => { const r = await post(payload); expect(r.statusCode).toBe(400); return r.json().error as string; };
    expect(await refused({ kind: 'voice', provider: 'openai', text: 'Ciao', options: { voice: 'JBFqnCBsd6RMkjVDRZzb' } })).toBe('La voce JBFqnCBsd6RMkjVDRZzb non è una voce OpenAI: scegline una fra le voci OpenAI');
    expect(await refused({ kind: 'voice', provider: 'elevenlabs', text: 'Ciao', options: { voice: 'alloy' } })).toContain('ElevenLabs');
    expect((await app.inject('/api/jobs')).json()).toEqual([]);
    expect(broker.pending()).toEqual([]);
    expect(calls).toEqual([]);
  });
  it("refuses at POST a text over the provider's limit (4096 OpenAI, 5000 ElevenLabs), before any job, confirmation or request (task 6 M1)", async () => {
    await boot(undefined, { confirmPaidProviders: true });
    const long = (n: number) => 'a'.repeat(n);
    const r1 = await post({ kind: 'voice', provider: 'openai', text: long(4097), options: {} });
    expect(r1.statusCode).toBe(400); expect(r1.json().error).toContain('4096');
    const r2 = await post({ kind: 'voice', provider: 'elevenlabs', text: long(5001), options: {} });
    expect(r2.statusCode).toBe(400);
    // Exactly at the limits it is accepted (and queued).
    expect((await post({ kind: 'voice', provider: 'openai', text: long(4096), options: {} })).statusCode).toBe(202);
    expect(calls).toEqual([]);
  });
  it('ElevenLabs with no voice: the default voice is read before the confirmation, so a key without voices_read gets no approval card (M3)', async () => {
    await boot(undefined, { confirmPaidProviders: true });
    voicesDenied = true;
    const created = vi.spyOn(broker, 'request');
    const job = await settle((await post({ kind: 'voice', provider: 'elevenlabs', text: 'Ciao a tutti', options: {} })).json().jobId);
    expect(job.state).toBe('failed');
    expect(created).not.toHaveBeenCalled();
    expect(calls.some((c) => c.url.includes('/v1/text-to-speech/'))).toBe(false);
  });
  it('a result that comes back after the key was replaced is not recorded for the new key (M2)', async () => {
    await boot(undefined, { confirmPaidProviders: true });
    status = 401;
    const jobId = (await post({ kind: 'image', provider: 'openai', prompt: 'x' })).json().jobId;
    await vi.waitFor(() => expect(broker.pending()).toHaveLength(1), { timeout: 10_000 });
    // The user saves another key while the card waits: the route sets it and forgets what was known.
    expect((await app.inject({ method: 'PUT', url: '/api/secrets/openai', payload: { value: 'sk-test-other-0123456789', check: false } })).statusCode).toBe(200);
    await broker.decide(broker.pending()[0]!.id, 'once');
    expect((await settle(jobId)).state).toBe('failed');
    expect(keyChecks.get('openai')).toBeNull();
  });
  it('accepts an OpenAI voice name in any case and sends it in lower case (review minor)', async () => {
    await boot();
    const job = await settle((await post({ kind: 'voice', provider: 'openai', text: 'Hello', options: { voice: 'Alloy' } })).json().jobId);
    expect(job.state).toBe('succeeded');
    expect(JSON.parse(calls.find((c) => c.url.includes('/v1/audio/speech'))!.body).voice).toBe('alloy');
    expect((await post({ kind: 'voice', provider: 'elevenlabs', text: 'Ciao', options: { voice: 'ALLOY' } })).statusCode).toBe(400);
  });
});

describe('generate route · paid usage (report 66)', () => {
  const lines = async () => (await readFile(join(base, 'ws', 'acme', '.studio', 'usage.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  it('each generation that succeeds writes one paid record; the Usage report shows it apart from Claude', async () => {
    await boot();
    for (const p of [
      { kind: 'image', provider: 'openai', prompt: 'A blue banner', options: { width: 1024, height: 1024, quality: 'low' } },
      { kind: 'voice', provider: 'elevenlabs', text: 'Ciao a tutti', options: { voice: 'v1' } },
      { kind: 'sfx', provider: 'elevenlabs', prompt: 'Door slam', options: {} },
      { kind: 'music', provider: 'elevenlabs', prompt: 'Calm piano', options: { durationSec: 30 } },
    ]) expect((await settle((await post(p)).json().jobId)).state).toBe('succeeded');
    expect((await lines()).map((l) => [l.kind, l.creativeSlug, l.paid])).toEqual([
      ['paid', null, { provider: 'openai', service: 'images', model: 'gpt-image-2', units: { amount: 1, unit: 'images' } }],
      ['paid', null, { provider: 'elevenlabs', service: 'voice', model: 'eleven_multilingual_v2', units: { amount: 12, unit: 'characters' } }],
      ['paid', null, { provider: 'elevenlabs', service: 'sfx', model: 'eleven_text_to_sound_v3', units: { amount: 5, unit: 'seconds', estimated: true } }],
      ['paid', null, { provider: 'elevenlabs', service: 'music', model: 'music_v1', units: { amount: 30, unit: 'seconds' } }],
    ]);
    const report = (await app.inject('/api/usage')).json();
    expect(report.total.tokens).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(report.total.costUsd).toBeNull();
    expect(report.paid).toMatchObject({ calls: 4, costUsd: expect.closeTo(0.006 + 0.00096 + 0.12 + 0.075, 6) });
    expect(report.paid.byProject).toEqual([{ slug: 'acme', name: 'Acme', calls: 4, costUsd: expect.closeTo(0.20196, 6) }]);
  });
  it('a failed generation writes nothing', async () => {
    await boot();
    status = 500;
    expect((await settle((await post({ kind: 'music', provider: 'elevenlabs', prompt: 'Calm piano', options: { durationSec: 30 } })).json().jobId)).state).toBe('failed');
    expect(await lines()).toEqual([]);
  });
});

describe('generate route: video', () => {
  const KLING = { kind: 'video', provider: 'higgsfield', prompt: 'A red fox in the snow', options: { model: 'kling-4.5', mode: 'text', durationSec: 5, resolution: '480p-draft' } } as const;
  const hfCalls = () => calls.filter((c) => c.url.startsWith(HF));
  const submits = () => hfCalls().filter((c) => !c.url.includes('/estimate/') && /\/(text|image)-to-video$/.test(c.url));
  it("estimate:true answers Higgsfield's estimate with no job", async () => {
    await boot();
    const r = await post({ ...KLING, estimate: true });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ estimatedUsd: 0.245, provider: 'higgsfield', title: expect.any(String), detail: expect.stringContaining('A red fox in the snow') });
    expect(hfCalls().map((c) => c.url)).toEqual([`${HF}/estimate/kling-video/v4.5-preview/text-to-video`]);
    expect(JSON.parse(hfCalls()[0]!.body)).toMatchObject({ prompt: 'A red fox in the snow', duration: 5, resolution: '480p', draft: true, aspect_ratio: '16:9' });
    expect((await app.inject('/api/jobs')).json()).toEqual([]);
  });
  it('estimates an image-to-video request with the placeholder picture URL, and refuses a picture not in the Assets', async () => {
    await boot();
    const img = { ...KLING, options: { model: 'kling-4.5', mode: 'image', image: 'photos/fox.png' } };
    const missing = await post({ ...img, estimate: true });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toContain('photos/fox.png');
    expect(hfCalls()).toEqual([]);
    const dir = join(base, 'ws', 'acme', 'assets', 'photos');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'fox.png'), PNG);
    await new LibraryStore(join(base, 'ws', 'acme'), media).registerAssets([{ file: 'photos/fox.png', origin: 'upload' }]);
    expect((await post({ ...img, estimate: true })).statusCode).toBe(200);
    expect(JSON.parse(hfCalls()[0]!.body)).toMatchObject({ image_url: 'https://example.com/estimate.png' });
    // The project path upload_status reports names the same picture (final review I5).
    expect((await post({ ...img, options: { ...img.options, image: 'assets/photos/fox.png' }, estimate: true })).statusCode).toBe(200);
  });
  it('generates a Kling clip as a video-lane job and registers it', async () => {
    await boot();
    const r = await post(KLING);
    expect(r.statusCode).toBe(202);
    const job = await settle(r.json().jobId);
    expect(job).toMatchObject({ kind: 'asset-generation', state: 'succeeded', label: 'Generazione · clip video' });
    expect(submits()).toHaveLength(1);
    const [a] = await assets();
    expect(a).toMatchObject({ origin: 'generated', kind: 'video', provider: 'higgsfield', model: 'kling-video/v4.5-preview/text-to-video' });
    expect(a!.file).toMatch(/^generated\/.+\.mp4$/);
    const usage = (await readFile(join(base, 'ws', 'acme', '.studio', 'usage.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(usage).toEqual([expect.objectContaining({ kind: 'paid', costUsd: 0.245, paid: expect.objectContaining({ provider: 'higgsfield', service: 'video' }) })]);
  });
  it('refuses a bad field before any Higgsfield call', async () => {
    await boot();
    const r = await post({ ...KLING, options: { model: 'seedance-2.5', mode: 'text', resolution: '2K' } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain('480p');
    expect(hfCalls()).toEqual([]);
    expect((await app.inject('/api/jobs')).json()).toEqual([]);
  });
  it('refuses without a Higgsfield key', async () => {
    await boot({ openai: OPENAI });
    const r = await post(KLING);
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('Configura la chiave Higgsfield nelle Impostazioni di Motion Studio');
    expect(hfCalls()).toEqual([]);
  });
  it('an estimate that fails refuses the generation', async () => {
    await boot();
    hfEstimateStatus = 500;
    const r = await post(KLING);
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toContain('Higgsfield');
    expect((await app.inject('/api/jobs')).json()).toEqual([]);
    expect(submits()).toEqual([]);
  });
  it('asks the approval card with rule provider:video-higgsfield', async () => {
    await boot(undefined, { confirmPaidProviders: true });
    const { jobId } = (await post(KLING)).json();
    await vi.waitFor(() => expect(broker.pending()).toHaveLength(1), { timeout: 10_000 });
    expect(broker.pending()[0]).toMatchObject({ jobId, kind: 'provider', toolName: 'provider:video-higgsfield', projectSlug: 'acme', alwaysRule: 'provider:video-higgsfield' });
    expect(submits()).toEqual([]);
    await broker.decide(broker.pending()[0]!.id, 'once');
    expect((await settle(jobId)).state).toBe('succeeded');
    expect(submits()).toHaveLength(1);
  });
  it('shows the phase on the job while it runs, and a cancel after the submit cancels at Higgsfield', async () => {
    await boot();
    hfStatuses = ['in_progress'];
    const { jobId } = (await post(KLING)).json();
    await vi.waitFor(async () => expect((await app.inject('/api/jobs')).json().find((x: { id: string }) => x.id === jobId).notes).toEqual(['Generazione in corso']), { timeout: 10_000 });
    await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/cancel` });
    expect((await settle(jobId)).state).toBe('cancelled');
    expect(hfCalls().some((c) => c.url === `${HF}/requests/req-1/cancel`)).toBe(true);
    expect(await assets()).toEqual([]);
  });
  it('video jobs do not take the generate lane', async () => {
    await boot();
    hfStatuses = ['in_progress'];
    const a = (await post(KLING)).json().jobId;
    const b = (await post(KLING)).json().jobId;
    await vi.waitFor(() => expect(submits()).toHaveLength(2), { timeout: 10_000 });
    const img = await settle((await post({ kind: 'image', provider: 'openai', prompt: 'A blue banner', options: {} })).json().jobId);
    expect(img.state).toBe('succeeded');
    const jobs = (await app.inject('/api/jobs')).json();
    expect(jobs.filter((j: { id: string }) => j.id === a || j.id === b).map((j: { state: string }) => j.state)).toEqual(['running', 'running']);
  });
  it('resumes a pending request at open as a video job under its actor, with no card, billing it once', async () => {
    await boot(undefined, { confirmPaidProviders: true });
    await app.close();
    const dir = join(base, 'ws', 'acme');
    const checked = checkVideo({ model: 'kling-4.5', mode: 'text', prompt: 'A red fox in the snow', durationSec: 5, resolution: '480p-draft' });
    const actor = { userId: 'u-bob', label: 'bob@x.test', role: 'member' as const };
    await new PendingVideos(dir).add({ requestId: 'req-old', jobId: 'job-old', checked, confirmedUsd: 0.3, cancelUrl: null, actor, creativeSlug: null, createdAt: new Date().toISOString(), billed: false });
    const ask = vi.spyOn(broker, 'request');
    const sunk: Array<{ record: { jobId: string }; actor: unknown }> = [];
    await boot(undefined, {}, { usageSink: (e) => { sunk.push(e); } });
    const job = (await app.inject('/api/jobs')).json()[0];
    expect(job).toMatchObject({ kind: 'asset-generation', startedBy: 'u-bob' });
    expect((await settle(job.id)).state).toBe('succeeded');
    expect(ask).not.toHaveBeenCalled();
    expect(submits()).toEqual([]);
    expect(await new PendingVideos(dir).list()).toEqual([]);
    expect(await assets()).toEqual([expect.objectContaining({ kind: 'video', provider: 'higgsfield' })]);
    const usage = (await readFile(join(dir, '.studio', 'usage.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    // The usage line is the resume job's own, so the platform sees whose clip it is (final review I3).
    expect(usage).toEqual([expect.objectContaining({ jobId: job.id, costUsd: 0.3 })]);
    expect(sunk).toEqual([expect.objectContaining({ record: expect.objectContaining({ jobId: job.id }), actor: actor })]);
  });
  it('a pending request written while the core runs is picked up by the periodic sweep (final review I1)', async () => {
    await boot(undefined, {}, { videoResumeEveryMs: 50 });
    expect((await app.inject('/api/jobs')).json()).toEqual([]);
    const dir = join(base, 'ws', 'acme');
    const checked = checkVideo({ model: 'kling-4.5', mode: 'text', prompt: 'A red fox in the snow', durationSec: 5, resolution: '480p-draft' });
    hfStatuses = ['completed'];
    await new PendingVideos(dir).add({ requestId: 'req-late', jobId: 'job-late', checked, confirmedUsd: 0.3, cancelUrl: null, actor: null, creativeSlug: null, createdAt: new Date().toISOString(), billed: false });
    await vi.waitFor(async () => expect((await app.inject('/api/jobs')).json()).toHaveLength(1), { timeout: 10_000 });
    const job = (await app.inject('/api/jobs')).json()[0];
    expect((await settle(job.id)).state).toBe('succeeded');
    expect(await new PendingVideos(dir).list()).toEqual([]);
    expect(await assets()).toEqual([expect.objectContaining({ kind: 'video', provider: 'higgsfield' })]);
    // Later sweeps find nothing more to do: one job, one usage line.
    await new Promise((r) => setTimeout(r, 150));
    expect((await app.inject('/api/jobs')).json()).toHaveLength(1);
    const usage = (await readFile(join(dir, '.studio', 'usage.jsonl'), 'utf8')).split('\n').filter(Boolean);
    expect(usage).toHaveLength(1);
  });
  it('closing the core while a clip is made stops it without cancelling it at Higgsfield; the next open lands it in Assets', async () => {
    await boot();
    hfStatuses = ['in_progress'];
    const { jobId } = (await post(KLING)).json();
    await vi.waitFor(async () => expect((await app.inject('/api/jobs')).json().find((x: { id: string }) => x.id === jobId).notes).toEqual(['Generazione in corso']), { timeout: 10_000 });
    const started = Date.now();
    await app.close();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(hfCalls().filter((c) => c.url.endsWith('/cancel'))).toEqual([]);
    const dir = join(base, 'ws', 'acme');
    expect(await new PendingVideos(dir).list()).toEqual([expect.objectContaining({ requestId: 'req-1', billed: false })]);
    hfStatuses = ['completed'];
    await boot(undefined, {});
    const resumed = (await app.inject('/api/jobs')).json()[0];
    expect((await settle(resumed.id)).state).toBe('succeeded');
    expect(submits()).toHaveLength(1);
    expect(await assets()).toEqual([expect.objectContaining({ kind: 'video', provider: 'higgsfield' })]);
    expect(await new PendingVideos(dir).list()).toEqual([]);
    const usage = (await readFile(join(dir, '.studio', 'usage.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(usage).toEqual([expect.objectContaining({ jobId: resumed.id, costUsd: 0.245 })]);
  });
});
