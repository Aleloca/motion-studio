/**
 * The transcription in the analysis (spec §6): the method resolution, the dialog's hold and its answers, the settings
 * routes. Fake Whisper scripts (never a real one), a fake fetch (never the network), MemoryVault (never the keychain).
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { copyFile, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { usageRecordSchema, type JobSummary, type TranscriptionStatus, type VideoAnalysisView } from '@motion-studio/shared';
import { parseSidecar } from '../src/analysis/sidecar.ts';
import { WHISPER_MODELS, type WhisperModelManifest } from '../src/transcription/models.ts';
import { estimateSttCost } from '../src/transcription/pricing.ts';
import { usageLedgerFile } from '../src/usage/usage-ledger.ts';
import { analysisApp, analysisHelpers, wholeWrite, type AnalysisApp } from './helpers/analysis-app.ts';
import { hasFfmpeg, twoScenes } from './helpers/analysis-fixtures.ts';
import { fakeWhisper, fixturePath } from './helpers/fake-whisper.ts';

/**
 * Server phase 6: no bundled Whisper any more. A whisper.cpp found on the PATH (here the fake `whisper-cli` in `dir`) is
 * what the model download makes usable: the same flows the bundled one used to drive.
 */
const detectedCpp = (dir: string) => ({ engine: 'whisper.cpp' as const, program: join(dir, 'whisper-cli'), version: null, model: '', gpu: null, source: 'detected' as const });

let fx: { tone: string; silent: string };
const model = randomBytes(32 * 1024);
let server: Server;
let base = '';
beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/ggml-small.bin') { res.writeHead(200, { 'content-length': String(model.length) }); res.end(model); return; }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  if (!hasFfmpeg) return;
  const dir = await mkdtemp(join(tmpdir(), 'ms-tf-fx-'));
  fx = { tone: await twoScenes(join(dir, 'tone.mp4'), 'tone'), silent: await twoScenes(join(dir, 'silent.mp4'), 'silent') };
}, 60_000);
afterAll(() => new Promise<void>((r) => server.close(() => r())));

/** A fetch for the fake loopback server and the fake OpenAI / ElevenLabs answers; anything else fails the test. */
function fakeNet() {
  const calls: Array<{ url: string; form: FormData | null }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(base)) return fetch(input, init);
    calls.push({ url, form: (init?.body as FormData) ?? null });
    if (url === 'https://api.openai.com/v1/audio/transcriptions') {
      return new Response(JSON.stringify({ language: 'italian', segments: [{ start: 0.5, end: 2.5, text: ' Ciao a tutti.' }] }), { status: 200 });
    }
    throw new Error(`test tried to reach ${url}`);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const sidecarOf = async (t: AnalysisApp, name: string) => {
  const text = await readFile(join(t.projectDir, 'assets', '.analysis', `${name}.md`), 'utf8').catch(() => null);
  return text === null ? null : parseSidecar(text);
};
const choose = (t: AnalysisApp, payload: Record<string, unknown>) => t.app.inject({ method: 'POST', url: '/api/projects/acme/video-analyses/transcription-choice', payload });
/** Queues the analysis of `file` and waits for its audio check to end (decision 1547): the view once it asks, or is released. */
async function ensured(t: AnalysisApp, file: string): Promise<VideoAnalysisView> {
  await t.analyses.ensure(t.ref, [file], { from: 'brief' });
  await vi.waitFor(async () => {
    const jobs = (await t.app.inject('/api/jobs')).json() as JobSummary[];
    expect(jobs.some((j) => j.kind === 'video-analysis' && j.waitReason === 'transcription-check')).toBe(false);
  }, { timeout: 10_000 });
  return t.analyses.view(t.ref, file);
}
/** Lets the agent run of an analysis write and end, then waits for the job. */
async function finishRun(t: AnalysisApp, h: ReturnType<typeof analysisHelpers>, jobId: string, index = 0) {
  const run = await t.runner.next(index);
  expect((await h.tool(run, 'write_video_analysis', wholeWrite(8))).statusCode).toBe(200);
  run.finish({ write: false });
  await t.analyses.settled(jobId);
  return run;
}

describe.skipIf(!hasFfmpeg)('transcription in the analysis', () => {
  it('asks: no engine and an OpenAI key → a held job, the offer with the OpenAI cost only; OpenAI chosen → one request, sidecar openai, a usage line', async () => {
    const net = fakeNet();
    const t = await analysisApp({ transcription: { method: 'ask', fetch: net.fetchImpl } });
    const h = analysisHelpers(t);
    await t.vault.set('openai', 'sk-test');
    await copyFile(fx.tone, join(t.projectDir, 'assets', 'tone.mp4'));
    const v = await ensured(t, 'assets/tone.mp4');
    expect(v.state).toBe('waiting');
    expect(v.pending).toMatchObject({ kind: 'transcription', openai: { costUsd: estimateSttCost('openai', 8) }, elevenlabs: null, whisper: { available: false, installed: false, canInstall: false, sizeBytes: WHISPER_MODELS.small.sizeBytes } });
    expect((await h.analysisJobs())[0]).toMatchObject({ state: 'queued', waitReason: 'transcription-choice' });
    // A held analysis never holds a creative's first turn.
    expect(t.analyses.activeFor(t.ref, ['assets/tone.mp4'])).toEqual([]);
    const r = await choose(t, { file: 'assets/tone.mp4', choice: 'openai', remember: false });
    expect(r.statusCode).toBe(200);
    expect((r.json() as VideoAnalysisView).pending).toBeNull();
    await finishRun(t, h, v.jobId!);
    expect(net.calls.map((c) => c.url)).toEqual(['https://api.openai.com/v1/audio/transcriptions']);
    const s = await sidecarOf(t, 'tone.mp4');
    expect(s!.header).toMatchObject({ transcript: 'openai', language: 'it' });
    expect(s!.body).toContain('Ciao a tutti.');
    const lines = (await readFile(usageLedgerFile(t.projectDir), 'utf8')).trim().split('\n').map((l) => usageRecordSchema.parse(JSON.parse(l)));
    expect(lines.filter((l) => l.kind === 'transcription')).toMatchObject([{ jobId: v.jobId, costUsd: estimateSttCost('openai', 8) }]);
  }, 60_000);

  it('"none" remembered: settings never, sidecar none-skipped, the next video is not held', async () => {
    const t = await analysisApp({ transcription: { method: 'ask' } });
    const h = analysisHelpers(t);
    await copyFile(fx.tone, join(t.projectDir, 'assets', 'a.mp4'));
    const v = await ensured(t, 'assets/a.mp4');
    expect(v.pending?.kind).toBe('transcription');
    expect((await choose(t, { file: 'assets/a.mp4', choice: 'none', remember: true })).statusCode).toBe(200);
    expect(((await t.app.inject('/api/transcription')).json() as TranscriptionStatus).settings.method).toBe('never');
    await finishRun(t, h, v.jobId!);
    expect((await sidecarOf(t, 'a.mp4'))!.header.transcript).toBe('none-skipped');
    await copyFile(fx.tone, join(t.projectDir, 'assets', 'b.mp4'));
    await (await import('node:fs/promises')).appendFile(join(t.projectDir, 'assets', 'b.mp4'), Buffer.from([0]));
    const w = await ensured(t, 'assets/b.mp4');
    expect(w.pending).toBeNull();
    expect(w.state).not.toBe('waiting');
  }, 60_000);

  it('remember on one dialog answers the other analyses still asking', async () => {
    const t = await analysisApp({ transcription: { method: 'ask' } });
    await copyFile(fx.tone, join(t.projectDir, 'assets', 'a.mp4'));
    const { appendFile } = await import('node:fs/promises');
    await copyFile(fx.tone, join(t.projectDir, 'assets', 'b.mp4'));
    await appendFile(join(t.projectDir, 'assets', 'b.mp4'), Buffer.from([0]));
    await ensured(t, 'assets/a.mp4');
    await ensured(t, 'assets/b.mp4');
    expect((await t.analyses.view(t.ref, 'assets/b.mp4')).pending?.kind).toBe('transcription');
    await choose(t, { file: 'assets/a.mp4', choice: 'none', remember: true });
    await vi.waitFor(async () => expect((await t.analyses.view(t.ref, 'assets/b.mp4')).pending).toBeNull());
  }, 60_000);

  it('settings whisper with a (fake) Python Whisper set in Settings: no hold, sidecar whisper-small with the speech in the timeline', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-tf-'));
    const program = await fakeWhisper(dir, 'whisper', { fixture: fixturePath('openai-whisper.json') });
    const t = await analysisApp({ transcription: { method: 'whisper' } });
    const h = analysisHelpers(t);
    const put = await t.app.inject({ method: 'PUT', url: '/api/transcription', payload: { custom: { program, engine: 'openai-whisper' } } });
    expect(put.statusCode).toBe(200);
    expect((put.json() as TranscriptionStatus).whisper).toMatchObject({ engine: 'openai-whisper', program, model: 'small', source: 'settings' });
    await copyFile(fx.tone, join(t.projectDir, 'assets', 'tone.mp4'));
    const v = await ensured(t, 'assets/tone.mp4');
    expect(v.pending).toBeNull();
    await finishRun(t, h, v.jobId!);
    const s = await sidecarOf(t, 'tone.mp4');
    expect(s!.header).toMatchObject({ transcript: 'whisper-small', language: 'en' });
    expect(s!.body).toMatch(/Hello everyone, welcome\./);
  }, 60_000);

  it('a saved ElevenLabs method whose key was deleted asks again', async () => {
    const t = await analysisApp({ transcription: { method: 'elevenlabs' } });
    await copyFile(fx.tone, join(t.projectDir, 'assets', 'tone.mp4'));
    const v = await ensured(t, 'assets/tone.mp4');
    expect(v.pending).toMatchObject({ kind: 'transcription', elevenlabs: null });
    const r = await choose(t, { file: 'assets/tone.mp4', choice: 'elevenlabs', remember: false });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: 'transcription-no-key' });
  }, 60_000);

  it('a silent track: none-no-speech, never asks', async () => {
    const t = await analysisApp({ transcription: { method: 'ask' } });
    const h = analysisHelpers(t);
    await copyFile(fx.silent, join(t.projectDir, 'assets', 'silent.mp4'));
    const v = await ensured(t, 'assets/silent.mp4');
    expect(v.pending).toBeNull();
    await finishRun(t, h, v.jobId!);
    expect((await sidecarOf(t, 'silent.mp4'))!.header.transcript).toBe('none-no-speech');
  }, 60_000);

  it('Whisper chosen with a detected (fake) whisper-cli: the model is downloaded with the size shown, then the analysis goes on', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'ms-tf-bin-'));
    await fakeWhisper(binDir, 'whisper-cli', { fixture: fixturePath('whisper-cpp.json') });
    const models: WhisperModelManifest = { ...WHISPER_MODELS, small: { file: 'ggml-small.bin', sizeBytes: model.length, sha256: createHash('sha256').update(model).digest('hex'), url: `${base}/ggml-small.bin` } };
    const t = await analysisApp({ transcription: { method: 'ask', detect: async () => [detectedCpp(binDir)], models, redirectHosts: [] } });
    const h = analysisHelpers(t);
    await copyFile(fx.tone, join(t.projectDir, 'assets', 'tone.mp4'));
    const v = await ensured(t, 'assets/tone.mp4');
    expect(v.pending).toMatchObject({ whisper: { available: true, installed: false, canInstall: true, sizeBytes: model.length } });
    const wrong = await choose(t, { file: 'assets/tone.mp4', choice: 'whisper', remember: true, sizeBytes: model.length + 1 });
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json()).toMatchObject({ code: 'download-size-changed' });
    expect((await choose(t, { file: 'assets/tone.mp4', choice: 'whisper', remember: true, sizeBytes: model.length })).statusCode).toBe(200);
    await finishRun(t, h, v.jobId!);
    expect((await sidecarOf(t, 'tone.mp4'))!.header).toMatchObject({ transcript: 'whisper-small', language: 'it' });
    const st = (await t.app.inject('/api/transcription')).json() as TranscriptionStatus;
    expect(st.settings.method).toBe('whisper');
    expect(st.models.find((m) => m.id === 'small')).toMatchObject({ installed: true });
    expect(st.whisper).toMatchObject({ source: 'detected', engine: 'whisper.cpp' });
    expect(st.download).toMatchObject({ state: 'done', model: 'small' });
  }, 60_000);

  it('remember + a model download: the other analyses asking go ahead once the model is there, not before', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'ms-tf-bin-'));
    await fakeWhisper(binDir, 'whisper-cli', { fixture: fixturePath('whisper-cpp.json') });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const gated = (async (input: string | URL | Request, init?: RequestInit) => { await gate; return fetch(input, init); }) as typeof fetch;
    const models: WhisperModelManifest = { ...WHISPER_MODELS, small: { file: 'ggml-small.bin', sizeBytes: model.length, sha256: createHash('sha256').update(model).digest('hex'), url: `${base}/ggml-small.bin` } };
    const t = await analysisApp({ transcription: { method: 'ask', detect: async () => [detectedCpp(binDir)], models, redirectHosts: [], fetch: gated } });
    const { appendFile } = await import('node:fs/promises');
    await copyFile(fx.tone, join(t.projectDir, 'assets', 'a.mp4'));
    await copyFile(fx.tone, join(t.projectDir, 'assets', 'b.mp4'));
    await appendFile(join(t.projectDir, 'assets', 'b.mp4'), Buffer.from([0]));
    await ensured(t, 'assets/a.mp4');
    await ensured(t, 'assets/b.mp4');
    expect((await choose(t, { file: 'assets/a.mp4', choice: 'whisper', remember: true, sizeBytes: model.length })).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    expect((await t.analyses.view(t.ref, 'assets/b.mp4')).pending?.kind).toBe('transcription');
    release();
    await vi.waitFor(async () => expect((await t.analyses.view(t.ref, 'assets/b.mp4')).pending).toBeNull(), { timeout: 10_000 });
    await vi.waitFor(async () => expect((await t.analyses.view(t.ref, 'assets/a.mp4')).pending).toBeNull());
  }, 60_000);

  it('a failed model download keeps the dialog with the error', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'ms-tf-bin-'));
    await fakeWhisper(binDir, 'whisper-cli', {});
    const models: WhisperModelManifest = { ...WHISPER_MODELS, small: { file: 'ggml-small.bin', sizeBytes: model.length, sha256: '0'.repeat(64), url: `${base}/ggml-small.bin` } };
    const t = await analysisApp({ transcription: { method: 'ask', detect: async () => [detectedCpp(binDir)], models, redirectHosts: [] } });
    const h = analysisHelpers(t);
    await copyFile(fx.tone, join(t.projectDir, 'assets', 'tone.mp4'));
    await ensured(t, 'assets/tone.mp4');
    await choose(t, { file: 'assets/tone.mp4', choice: 'whisper', remember: false, sizeBytes: model.length });
    await vi.waitFor(async () => expect((await t.analyses.view(t.ref, 'assets/tone.mp4')).pending).toMatchObject({ kind: 'transcription', error: expect.stringMatching(/sha256/) }));
    expect((await h.analysisJobs())[0]).toMatchObject({ state: 'queued', waitReason: 'transcription-choice' });
  }, 60_000);

  it('"Ricontrolla": POST transcription-recheck runs the detection again and answers the held analysis with the new offer', async () => {
    const found: Array<{ engine: 'whisper.cpp'; program: string; version: null; model: string; gpu: null; source: 'detected'; problem: string; needsModel: true }> = [];
    const t = await analysisApp({ transcription: { method: 'ask', detect: async () => [...found] } });
    await copyFile(fx.tone, join(t.projectDir, 'assets', 'tone.mp4'));
    const v = await ensured(t, 'assets/tone.mp4');
    expect(v.pending).toMatchObject({ kind: 'transcription', whisper: { available: false, canInstall: false } });
    // The user installs whisper.cpp from Homebrew while the dialog is open.
    found.push({ engine: 'whisper.cpp', program: '/opt/homebrew/bin/whisper-cli', version: null, model: '', gpu: null, source: 'detected', problem: 'no model', needsModel: true });
    const r = await t.app.inject({ method: 'POST', url: '/api/projects/acme/video-analyses/transcription-recheck', payload: { file: 'assets/tone.mp4' } });
    expect(r.statusCode).toBe(200);
    expect((r.json() as VideoAnalysisView).pending).toMatchObject({ kind: 'transcription', audioSec: v.pending!.kind === 'transcription' ? v.pending!.audioSec : 0, whisper: { available: true, canInstall: true, engine: 'whisper.cpp' } });
    expect((await t.analyses.view(t.ref, 'assets/tone.mp4')).pending).toMatchObject({ whisper: { canInstall: true } });
    expect((await analysisHelpers(t).analysisJobs())[0]).toMatchObject({ state: 'queued', waitReason: 'transcription-choice' });
    // Nothing asks about another video: 409.
    await copyFile(fx.silent, join(t.projectDir, 'assets', 'silent.mp4'));
    const none = await t.app.inject({ method: 'POST', url: '/api/projects/acme/video-analyses/transcription-recheck', payload: { file: 'assets/silent.mp4' } });
    expect(none.statusCode).toBe(409);
    expect(none.json()).toMatchObject({ code: 'transcription-not-asked' });
  }, 60_000);

  it('a download that fails while Ricontrolla searches keeps its error: the recheck does not overwrite a question that changed (decision 1603)', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'ms-tf-bin-'));
    await fakeWhisper(binDir, 'whisper-cli', {});
    const models: WhisperModelManifest = { ...WHISPER_MODELS, small: { file: 'ggml-small.bin', sizeBytes: model.length, sha256: '0'.repeat(64), url: `${base}/ggml-small.bin` } };
    let gate: Promise<void> | null = null;
    const t = await analysisApp({ transcription: { method: 'ask', models, redirectHosts: [], detect: async () => { if (gate) await gate; return [detectedCpp(binDir)]; } } });
    await copyFile(fx.tone, join(t.projectDir, 'assets', 'tone.mp4'));
    await ensured(t, 'assets/tone.mp4');
    let release!: () => void;
    gate = new Promise<void>((r) => { release = r; });
    const recheck = t.app.inject({ method: 'POST', url: '/api/projects/acme/video-analyses/transcription-recheck', payload: { file: 'assets/tone.mp4' } });
    await choose(t, { file: 'assets/tone.mp4', choice: 'whisper', remember: false, sizeBytes: model.length });
    await vi.waitFor(async () => expect((await t.analyses.view(t.ref, 'assets/tone.mp4')).pending).toMatchObject({ error: expect.stringMatching(/sha256/) }), { timeout: 10_000 });
    release();
    expect((await recheck).statusCode).toBe(200);
    expect((await t.analyses.view(t.ref, 'assets/tone.mp4')).pending).toMatchObject({ kind: 'transcription', error: expect.stringMatching(/sha256/) });
  }, 60_000);
});

describe.skipIf(!hasFfmpeg)('askPaid: a paid transcription only with the person\'s choice (remote MCP)', () => {
  /** A copy of the tone video with its own content. */
  const tone = async (t: AnalysisApp, name: string, salt = 0) => {
    const { appendFile } = await import('node:fs/promises');
    await copyFile(fx.tone, join(t.projectDir, 'assets', name));
    await appendFile(join(t.projectDir, 'assets', name), Buffer.alloc(salt));
    return `assets/${name}`;
  };
  const checked = async (t: AnalysisApp, file: string) => {
    await vi.waitFor(async () => {
      const jobs = (await t.app.inject('/api/jobs')).json() as JobSummary[];
      expect(jobs.some((j) => j.kind === 'video-analysis' && j.waitReason === 'transcription-check')).toBe(false);
    }, { timeout: 10_000 });
    return t.analyses.view(t.ref, file);
  };
  const paid = async (o: { precheckMaxMs?: number } = {}) => {
    const net = fakeNet();
    const t = await analysisApp({ ...o, transcription: { method: 'openai', fetch: net.fetchImpl } });
    await t.vault.set('openai', 'sk-test');
    return { t, net, h: analysisHelpers(t) };
  };

  it('the start route with askPaid: the saved paid method is asked; without it, it runs', async () => {
    const { t, net, h } = await paid();
    const a = await tone(t, 'a.mp4'), b = await tone(t, 'b.mp4', 1);
    const start = (payload: object) => t.app.inject({ method: 'POST', url: '/api/projects/acme/video-analyses', payload });
    expect((await start({ file: a, askPaid: true })).statusCode).toBe(202);
    expect((await checked(t, a)).pending).toMatchObject({ kind: 'transcription', openai: { costUsd: estimateSttCost('openai', 8) } });
    expect((await start({ file: b })).statusCode).toBe(202);
    const v = await checked(t, b);
    expect(v.pending).toBeNull();
    await finishRun(t, h, v.jobId!);
    expect(net.calls).toHaveLength(1);
    expect((await t.analyses.view(t.ref, a)).state).toBe('waiting');
  }, 60_000);

  it('the app joining an askPaid job does not release it, nor does "remember" on another video', async () => {
    const { t, net } = await paid();
    const a = await tone(t, 'a.mp4');
    await t.analyses.ensure(t.ref, [a], { from: 'library', overwrite: true, askPaid: true });
    await checked(t, a);
    await t.analyses.ensure(t.ref, [a], { from: 'library', overwrite: true });
    expect((await t.analyses.view(t.ref, a)).pending?.kind).toBe('transcription');
    const b = await tone(t, 'b.mp4', 1);
    await t.analyses.ensure(t.ref, [b], { from: 'library', overwrite: true, askPaid: true });
    await checked(t, b);
    expect((await choose(t, { file: b, choice: 'openai', remember: true })).statusCode).toBe(200);
    expect((await t.analyses.view(t.ref, a)).pending?.kind).toBe('transcription');
    await t.runner.next(0);
    expect(net.calls).toHaveLength(1); // b's alone
  }, 60_000);

  it('askPaid joining a job the app started leaves it as it is: one transcription, as the app asked', async () => {
    const { t, net, h } = await paid();
    const a = await tone(t, 'a.mp4');
    await t.analyses.ensure(t.ref, [a], { from: 'library', overwrite: true });
    await t.analyses.ensure(t.ref, [a], { from: 'library', overwrite: true, askPaid: true });
    const v = await checked(t, a);
    expect(v.pending).toBeNull();
    await finishRun(t, h, v.jobId!);
    expect(net.calls).toHaveLength(1);
    expect(await h.analysisJobs()).toHaveLength(1);
  }, 60_000);

  it('a paid method saved while the job is queued is not run', async () => {
    const net = fakeNet();
    const dir = await mkdtemp(join(tmpdir(), 'ms-tf-'));
    const program = await fakeWhisper(dir, 'whisper', { fixture: fixturePath('openai-whisper.json') });
    const t = await analysisApp({ transcription: { method: 'whisper', fetch: net.fetchImpl } });
    const h = analysisHelpers(t);
    await t.vault.set('openai', 'sk-test');
    expect((await t.app.inject({ method: 'PUT', url: '/api/transcription', payload: { custom: { program, engine: 'openai-whisper' } } })).statusCode).toBe(200);
    // Another analysis of the project runs: `b` waits for its turn (one at a time), its audio checked.
    const a = await tone(t, 'a.mp4'), b = await tone(t, 'b.mp4', 1);
    const [first] = await t.analyses.ensure(t.ref, [a], { from: 'library', overwrite: true, askPaid: true });
    await t.runner.next(0);
    const [second] = await t.analyses.ensure(t.ref, [b], { from: 'library', overwrite: true, askPaid: true });
    expect((await checked(t, b)).pending).toBeNull();
    expect((await t.app.inject({ method: 'PUT', url: '/api/transcription', payload: { method: 'openai' } })).statusCode).toBe(200);
    await finishRun(t, h, first!.jobId!);
    await finishRun(t, h, second!.jobId!, 1);
    expect((await sidecarOf(t, 'a.mp4'))!.header.transcript).toBe('whisper-small');
    expect((await sidecarOf(t, 'b.mp4'))!.header.transcript).toBe('none-skipped');
    expect(net.calls).toEqual([]);
  }, 60_000);

  it('a video replaced during the analysis is analysed again, and asks again', async () => {
    const { t, net, h } = await paid();
    const a = await tone(t, 'a.mp4');
    const [v] = await t.analyses.ensure(t.ref, [a], { from: 'library', overwrite: true, askPaid: true });
    await checked(t, a);
    await choose(t, { file: a, choice: 'none', remember: false });
    const run = await t.runner.next(0);
    await tone(t, 'a.mp4', 5);
    await h.tool(run, 'write_video_analysis', wholeWrite(8));
    run.finish({ write: false });
    await t.analyses.settled(v!.jobId!);
    await vi.waitFor(async () => expect((await t.analyses.view(t.ref, a)).pending?.kind).toBe('transcription'), { timeout: 10_000 });
    expect(net.calls).toEqual([]);
  }, 60_000);

  it('an audio check out of time: no question, and the paid method is not run', async () => {
    const { t, net, h } = await paid({ precheckMaxMs: -1600 }); // plus 0.2 s per second of the 8 s video: no time at all
    const a = await tone(t, 'a.mp4');
    const [v] = await t.analyses.ensure(t.ref, [a], { from: 'library', overwrite: true, askPaid: true });
    expect((await checked(t, a)).pending).toBeNull();
    await finishRun(t, h, v!.jobId!);
    expect((await sidecarOf(t, 'a.mp4'))!.header.transcript).toBe('none-skipped');
    expect(net.calls).toEqual([]);
  }, 60_000);
});

describe('transcription settings routes', () => {
  it('PUT a custom program that fails its test-run → 400 naming the problem; nothing saved', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-tf-'));
    const program = await fakeWhisper(dir, 'whisper', { stderr: 'Traceback\nModuleNotFoundError: No module named torch\n', exit: 1, broken: true });
    const t = await analysisApp({ transcription: { method: 'ask' } });
    const r = await t.app.inject({ method: 'PUT', url: '/api/transcription', payload: { custom: { program, engine: 'openai-whisper' } } });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toMatchObject({ code: 'whisper-probe-failed', error: expect.stringContaining('No module named torch') });
    expect(((await t.app.inject('/api/transcription')).json() as TranscriptionStatus).settings.custom).toBeNull();
  });
  it('"Cerca di nuovo": POST detect runs the detection and answers the status with it', async () => {
    const found = { engine: 'openai-whisper' as const, program: '/opt/homebrew/bin/whisper', version: null, model: 'small', gpu: null, source: 'detected' as const, problem: 'No module named torch' };
    let calls = 0;
    const t = await analysisApp({ transcription: { detect: async () => { calls++; return [found]; } } });
    const atStart = calls;
    expect(((await t.app.inject('/api/transcription')).json() as TranscriptionStatus).detection.state).not.toBe('idle');
    expect(calls).toBe(atStart);
    const r = (await t.app.inject({ method: 'POST', url: '/api/transcription/detect' })).json() as TranscriptionStatus;
    expect(calls).toBe(atStart + 1);
    expect(r).toMatchObject({ detected: [found], detection: { state: 'done' }, whisper: null });
  });
  it('probe infers the engine from the name; a relative program is refused', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-tf-'));
    const program = await fakeWhisper(dir, 'whisper-ctranslate2', { fixture: fixturePath('faster-whisper.json') });
    const t = await analysisApp();
    expect((await t.app.inject({ method: 'POST', url: '/api/transcription/probe', payload: { program } })).json()).toMatchObject({ engine: 'faster-whisper', gpu: null });
    expect((await t.app.inject({ method: 'POST', url: '/api/transcription/probe', payload: { program: 'whisper' } })).statusCode).toBe(400);
  });
  it('model download: a wrong size → 409 before any request; no consent → 400; an unknown model → 404', async () => {
    const net = fakeNet();
    const t = await analysisApp({ transcription: { fetch: net.fetchImpl } });
    const wrong = await t.app.inject({ method: 'POST', url: '/api/transcription/models/small/download', payload: { consent: true, sizeBytes: 1 } });
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json()).toMatchObject({ code: 'download-size-changed' });
    expect((await t.app.inject({ method: 'POST', url: '/api/transcription/models/small/download', payload: { sizeBytes: WHISPER_MODELS.small.sizeBytes } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: 'POST', url: '/api/transcription/models/huge/download', payload: { consent: true, sizeBytes: 1 } })).statusCode).toBe(404);
    expect(net.calls).toEqual([]);
    const st = (await t.app.inject('/api/transcription')).json() as TranscriptionStatus;
    expect(st).toMatchObject({ whisper: null, detected: [], download: { state: 'idle' }, providers: { openai: false, elevenlabs: false }, prices: { openai: 0.006 } });
    expect(st.models.map((m) => [m.id, m.installed])).toEqual([['small', false], ['large-v3-turbo', false]]);
    expect((await t.app.inject({ method: 'DELETE', url: '/api/transcription/models/small' })).statusCode).toBe(204);
  });
  it('a choice for a video that does not ask → 409', async () => {
    const t = await analysisApp();
    await (await import('node:fs/promises')).writeFile(join(t.projectDir, 'assets', 'x.mp4'), 'not really');
    const r = await choose(t, { file: 'assets/x.mp4', choice: 'none', remember: false });
    expect([404, 409]).toContain(r.statusCode);
  });
});
