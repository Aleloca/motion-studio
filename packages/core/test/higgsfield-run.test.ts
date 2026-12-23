import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LibraryStore } from '../src/library/library-store.ts';
import { NoMediaTools, type MediaTools } from '../src/media/media-tools.ts';
import { checkVideo, type VideoRequest } from '../src/providers/higgsfield.ts';
import { PendingVideos, type PendingVideo } from '../src/providers/higgsfield-pending.ts';
import { pendingVideos, resumePendingVideos, runVideo, type VideoRunDeps, type VideoRunInput } from '../src/providers/higgsfield-run.ts';
import { ProviderError } from '../src/providers/http.ts';
import { fetchTransport, type LookupFn } from '../src/providers/safe-fetch.ts';
import { MemoryVault } from '../src/secrets/vault.ts';
import { recordPaidUsage, videoBill } from '../src/usage/paid-usage.ts';
import { UsageLedger } from '../src/usage/usage-ledger.ts';
import { JobQueue } from '../src/jobs/job-queue.ts';
import { resumeVideoJobs } from '../src/server/generate-routes.ts';
import { jobCostUsd } from '../src/usage/job-cost.ts';
import { t } from '../src/i18n.ts';

const KEY = 'kid:ksecret-0123456789';
const API = 'https://api.higgsfield.ai';
const CLIP = 'https://cdn.example/clip.mp4';
const CANCEL = `${API}/requests/req-1/cancel`;
const publicLookup: LookupFn = async () => [{ address: '142.250.180.3', family: 4 }];
const media: MediaTools = { ...NoMediaTools, available: true, probe: async () => ({ width: 1920, height: 1080, durationSec: 5 }) as never };

interface Call { url: string; method: string; headers: Record<string, string>; body: string }
let dir: string;
let calls: Call[];
let statuses: string[];
let downloadStatus: number;
let onSubmit: () => void;
let submitStatus: number;
let ledger: UsageLedger;
let git: { commitAll: ReturnType<typeof vi.fn> };
let broadcasts: unknown[];

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
const fakeFetch = (async (url: string, init?: RequestInit) => {
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
  const method = init?.method ?? 'GET';
  calls.push({ url, method, headers, body: typeof init?.body === 'string' ? init.body : '' });
  if (url === `${API}/files/generate-upload-url`) return json({ upload_url: 'https://up.example/put', public_url: 'https://cdn.example/pic.png', upload_headers: { 'x-amz-acl': 'public-read' } });
  if (url === 'https://up.example/put') return new Response('', { status: 200 });
  if (url === CANCEL) return json({});
  if (url === `${API}/requests/req-gone/status`) return json({ detail: 'Not found' }, 404);
  if (url.endsWith('/status')) {
    const s = statuses.length > 1 ? statuses.shift()! : statuses[0]!;
    return json(s === 'completed' ? { status: s, video: { url: CLIP } } : { status: s });
  }
  if (method === 'DELETE') return new Response(null, { status: 204 });
  if (url === CLIP) return downloadStatus === 200 ? new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), { status: 200, headers: { 'content-type': 'video/mp4' } }) : new Response('gone', { status: downloadStatus });
  if (url.startsWith(API) && method === 'POST') { onSubmit(); return submitStatus === 200 ? json({ request_id: 'req-1', cancel_url: CANCEL }) : json({ detail: 'no' }, submitStatus); }
  return new Response('no', { status: 404 });
}) as unknown as typeof fetch;

async function deps(over: Partial<VideoRunDeps> = {}): Promise<VideoRunDeps> {
  const vault = new MemoryVault();
  await vault.set('higgsfield', KEY);
  let clock = 0;
  return {
    http: { fetch: fakeFetch, transport: fetchTransport(fakeFetch), lookup: publicLookup }, vault, ledger, media, git: git as never,
    broadcast: (m) => { broadcasts.push(m); }, pollMs: 1, sleep: async (ms) => { clock += ms; }, now: () => clock, ...over,
  };
}
const kling = (o: Partial<VideoRequest> = {}) => checkVideo({ model: 'kling-4.5', mode: 'text', prompt: 'A red fox in the snow', durationSec: 5, resolution: '480p-draft', ...o });
function input(o: Partial<VideoRunInput> = {}): VideoRunInput & { release: ReturnType<typeof vi.fn> } {
  return { projectSlug: 'acme', projectDir: dir, jobId: 'job-1', checked: kling(), confirmedUsd: 0.245, actor: null, creativeSlug: null, release: vi.fn(), ...o } as never;
}
const usage = async () => (await ledger.read(dir)).filter((r) => r.paid?.service === 'video');
const pending = () => new PendingVideos(dir).list();
const sent = (pred: (c: Call) => boolean) => calls.filter(pred);
const entry0 = (o: Partial<PendingVideo>): PendingVideo => ({ requestId: 'req-1', jobId: 'job-0', checked: kling(), confirmedUsd: 0.245, cancelUrl: CANCEL, actor: null, creativeSlug: null, createdAt: new Date().toISOString(), billed: false, ...o });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ms-hf-run-'));
  calls = []; statuses = ['completed']; downloadStatus = 200; onSubmit = () => {}; submitStatus = 200; broadcasts = [];
  ledger = new UsageLedger();
  git = { commitAll: vi.fn(async () => {}) };
});
afterEach(() => { vi.restoreAllMocks(); });

describe('runVideo', () => {
  it('text to video lands in Assets with one usage line', async () => {
    statuses = ['queued', 'in_progress', 'completed'];
    const r = input();
    const phases: string[] = [];
    const out = await runVideo(await deps(), { ...r, progress: (p) => phases.push(p) }, new AbortController().signal);
    expect(out).toEqual({ file: 'generated/a-red-fox-in-the-snow.mp4', lateCancel: false });
    const [a] = await new LibraryStore(dir, media).listAssets();
    expect(a).toMatchObject({ file: 'generated/a-red-fox-in-the-snow.mp4', origin: 'generated', provider: 'higgsfield', model: 'kling-video/v4.5-preview/text-to-video', tags: ['video', 'Kling 4.5'], description: 'A red fox in the snow' });
    const lines = await usage();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ jobId: 'job-1', costUsd: 0.245, paid: { provider: 'higgsfield', service: 'video', model: 'kling-video/v4.5-preview/text-to-video', units: { amount: 5, unit: 'seconds' } } });
    expect(await pending()).toEqual([]);
    expect(sent((c) => c.method === 'DELETE' && c.url === `${API}/requests/req-1`)).toHaveLength(1);
    const submit = sent((c) => c.url === `${API}/kling-video/v4.5-preview/text-to-video`)[0]!;
    expect(submit.headers['idempotency-key']).toBe('job-1');
    expect(JSON.parse(submit.body)).toMatchObject({ prompt: 'A red fox in the snow', duration: 5, resolution: '480p', draft: true });
    expect(r.release).toHaveBeenCalledTimes(1);
    expect(git.commitAll).toHaveBeenCalledTimes(1);
    expect(broadcasts).toContainEqual({ type: 'library', project: 'acme' });
    expect(phases).toEqual(['queued', 'generating', 'downloading']);
  });

  it('keeps the request pending while it is being submitted', async () => {
    let during: PendingVideo[] = [];
    onSubmit = () => { void pendingVideos(dir).list().then((l) => { during = l; }); };
    await runVideo(await deps(), input(), new AbortController().signal);
    expect(during).toHaveLength(1);
    expect(during[0]).toMatchObject({ jobId: 'job-1', billed: false });
  });

  it('image to video uploads the picture without credentials', async () => {
    await mkdir(join(dir, 'assets', 'generated'), { recursive: true });
    await writeFile(join(dir, 'assets', 'generated', 'pic.png'), Buffer.from('iVBORw0KGgo=', 'base64'));
    const checked = checkVideo({ model: 'kling-4.5', mode: 'image', prompt: 'make it move', image: 'generated/pic.png' });
    await runVideo(await deps(), input({ checked }), new AbortController().signal);
    const put = sent((c) => c.method === 'PUT')[0]!;
    expect(put.url).toBe('https://up.example/put');
    expect(put.headers.authorization).toBeUndefined();
    expect(put.headers['content-type']).toBe('image/png');
    const submit = sent((c) => c.url === `${API}/kling-video/v4.5-preview/image-to-video`)[0]!;
    expect(JSON.parse(submit.body).image_url).toBe('https://cdn.example/pic.png');
  });

  it('refuses a picture over 20 MB or outside the Assets before spending anything', async () => {
    await mkdir(join(dir, 'assets', 'generated'), { recursive: true });
    await writeFile(join(dir, 'assets', 'generated', 'big.png'), Buffer.alloc(20 * 1024 * 1024 + 1));
    const big = checkVideo({ model: 'kling-4.5', mode: 'image', prompt: '', image: 'generated/big.png' });
    const r = input({ checked: big });
    await expect(runVideo(await deps(), r, new AbortController().signal)).rejects.toThrow(t().providers.video.imageTooLarge);
    const missing = checkVideo({ model: 'kling-4.5', mode: 'image', prompt: '', image: 'generated/none.png' });
    await expect(runVideo(await deps(), input({ checked: missing }), new AbortController().signal)).rejects.toThrow(t().providers.video.imageUnreadable({ file: 'generated/none.png' }));
    expect(calls).toEqual([]);
    expect(r.release).toHaveBeenCalledTimes(1);
    expect(await pending()).toEqual([]);
  });

  it('nsfw and failed are not billed', async () => {
    for (const s of ['nsfw', 'failed']) {
      statuses = [s];
      const r = input();
      const err = await runVideo(await deps(), r, new AbortController().signal).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      if (s === 'nsfw') expect((err as Error).message).toBe(t().providers.higgsfieldNsfw);
      else expect((err as Error).message).toContain('Higgsfield');
      expect(await usage()).toEqual([]);
      expect(await pending()).toEqual([]);
      expect(r.release).toHaveBeenCalledTimes(1);
    }
    expect(await readdir(dir)).not.toContain('assets');
  });

  it('a cancel that comes too late keeps the clip', async () => {
    const ac = new AbortController();
    statuses = ['in_progress', 'in_progress', 'completed'];
    onSubmit = () => ac.abort();
    const out = await runVideo(await deps(), input(), ac.signal);
    expect(out).toMatchObject({ lateCancel: true });
    expect(sent((c) => c.url === CANCEL)).toHaveLength(1);
    expect(await usage()).toHaveLength(1);
    expect(await new LibraryStore(dir, media).listAssets()).toHaveLength(1);
  });

  it('a cancel Higgsfield honours ends cancelled', async () => {
    const ac = new AbortController();
    statuses = ['in_progress', 'canceled'];
    onSubmit = () => ac.abort();
    const r = input();
    expect(await runVideo(await deps(), r, ac.signal)).toBe('cancelled');
    expect(sent((c) => c.url === CANCEL)).toHaveLength(1);
    expect(await usage()).toEqual([]);
    expect(await pending()).toEqual([]);
    expect(r.release).toHaveBeenCalledTimes(1);
  });

  it('a server stop after the submit neither cancels nor polls on: the entry stays for the resume', async () => {
    const stop = new AbortController();
    const job = new AbortController();
    statuses = ['in_progress'];
    // The server stops (its signal first, then every job's), as the core's preClose does.
    onSubmit = () => { stop.abort(); job.abort(); };
    const r = input();
    expect(await runVideo(await deps({ shutdown: stop.signal }), r, job.signal)).toBe('stopped');
    expect(sent((c) => c.url === CANCEL)).toEqual([]);
    expect(sent((c) => c.url.endsWith('/status'))).toEqual([]);
    expect(await pending()).toEqual([expect.objectContaining({ requestId: 'req-1', billed: false })]);
    expect(await usage()).toEqual([]);
    expect(r.release).toHaveBeenCalledTimes(1);
  });

  it('a server stop once billed leaves the download to the resume', async () => {
    const stop = new AbortController();
    statuses = ['completed'];
    const d = await deps({ shutdown: stop.signal });
    const r = input({ progress: (p) => { if (p === 'downloading') throw new Error('should not download'); } });
    const ledgerAppend = ledger.append.bind(ledger);
    vi.spyOn(ledger, 'append').mockImplementation(async (...a: Parameters<typeof ledger.append>) => { const out = await ledgerAppend(...a); stop.abort(); return out; });
    expect(await runVideo(d, r, new AbortController().signal)).toBe('stopped');
    expect(sent((c) => c.url === CLIP)).toEqual([]);
    expect(await pending()).toEqual([expect.objectContaining({ requestId: 'req-1', billed: true })]);
    expect(await usage()).toHaveLength(1);
  });

  it('a cancel before the submit spends nothing', async () => {
    const ac = new AbortController();
    ac.abort();
    const r = input();
    expect(await runVideo(await deps(), r, ac.signal)).toBe('cancelled');
    expect(calls).toEqual([]);
    expect(await pending()).toEqual([]);
    expect(r.release).toHaveBeenCalledTimes(1);
  });

  it('a submit answered with a 5xx is tried 3 times, then keeps the placeholder and says it may still go out', async () => {
    submitStatus = 502;
    const r = input();
    const sleeps: number[] = [];
    const err = await runVideo(await deps({ sleep: async (ms) => { sleeps.push(ms); } }), r, new AbortController().signal).catch((e: unknown) => e as ProviderError);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toContain(t().providers.video.submitUncertain);
    const submits = sent((c) => c.url === `${API}/kling-video/v4.5-preview/text-to-video`);
    expect(submits.map((c) => c.headers['idempotency-key'])).toEqual(['job-1', 'job-1', 'job-1']);
    expect(sleeps).toEqual([2000, 5000]);
    expect(await pending()).toMatchObject([{ requestId: 'unsubmitted:job-1', jobId: 'job-1', billed: false }]);
    expect(r.release).toHaveBeenCalledTimes(1);
  });

  it('a 5xx then an answer lands the clip with one request (final review I2a)', async () => {
    let n = 0;
    onSubmit = () => { submitStatus = ++n === 1 ? 500 : 200; };
    const out = await runVideo(await deps(), input(), new AbortController().signal);
    expect(out).toMatchObject({ file: 'generated/a-red-fox-in-the-snow.mp4' });
    expect(sent((c) => c.url === `${API}/kling-video/v4.5-preview/text-to-video`)).toHaveLength(2);
    expect(await usage()).toHaveLength(1);
  });

  it('after an uncertain try, a 429 queue full to the end keeps the placeholder (residual R1)', async () => {
    let n = 0;
    onSubmit = () => { submitStatus = ++n === 1 ? 502 : 429; };
    const err = await runVideo(await deps(), input(), new AbortController().signal).catch((e: unknown) => e as Error);
    expect((err as Error).message).toContain(t().providers.video.submitUncertain);
    expect(await pending()).toMatchObject([{ requestId: 'unsubmitted:job-1' }]);
  });

  it('after an uncertain try, a 400 still removes the placeholder (residual R1)', async () => {
    let n = 0;
    onSubmit = () => { submitStatus = ++n === 1 ? 502 : 400; };
    await expect(runVideo(await deps(), input(), new AbortController().signal)).rejects.toBeInstanceOf(ProviderError);
    expect(await pending()).toEqual([]);
  });

  it('a cancel during the wait after a 502 keeps the placeholder; a request that then answers is cancelled at Higgsfield (residual R1)', async () => {
    const job = new AbortController();
    const cancelSleep = async (_ms: number, s: AbortSignal) => { job.abort(); if (s.aborted) throw s.reason; };
    submitStatus = 502;
    expect(await runVideo(await deps({ sleep: cancelSleep }), input(), job.signal)).toBe('cancelled-unsent');
    expect(await pending()).toMatchObject([{ requestId: 'unsubmitted:job-1', cancelRequested: true }]);
    expect(sent((c) => c.url === `${API}/kling-video/v4.5-preview/text-to-video`)).toHaveLength(3);
    await new PendingVideos(dir).remove('unsubmitted:job-1');

    const job2 = new AbortController();
    const cancelSleep2 = async (_ms: number, s: AbortSignal) => { job2.abort(); if (s.aborted) throw s.reason; };
    let n = 0;
    onSubmit = () => { submitStatus = ++n === 1 ? 502 : 200; };
    statuses = ['canceled'];
    expect(await runVideo(await deps({ sleep: cancelSleep2 }), input({ jobId: 'job-2' }), job2.signal)).toBe('cancelled');
    expect(sent((c) => c.url === CANCEL)).toHaveLength(1);
    expect(await pending()).toEqual([]);
    expect(await usage()).toEqual([]);
  });

  it('a stop with no answer to the end is remembered: the resume learns the request and cancels it (round 2, item 1)', async () => {
    const job = new AbortController();
    submitStatus = 502;
    const out = await runVideo(await deps({ sleep: async () => { job.abort(); } }), input(), job.signal);
    expect(out).toBe('cancelled-unsent');
    const [p] = await pending();
    expect(p).toMatchObject({ requestId: 'unsubmitted:job-1', cancelRequested: true });

    submitStatus = 200;
    statuses = ['in_progress', 'canceled'];
    calls = [];
    const r = input({ jobId: 'job-2', resume: p! });
    expect(await runVideo(await deps(), r, new AbortController().signal)).toBe('cancelled');
    const submits = sent((c) => c.url === `${API}/kling-video/v4.5-preview/text-to-video`);
    expect(submits.map((c) => c.headers['idempotency-key'])).toEqual(['job-1']);
    expect(sent((c) => c.url === CANCEL)).toHaveLength(1);
    expect(calls.findIndex((c) => c.url === CANCEL)).toBeLessThan(calls.findIndex((c) => c.url.endsWith('/status')));
    expect(await usage()).toEqual([]);
    expect(await pending()).toEqual([]);
    expect(await readdir(dir)).not.toContain('assets');
    expect(r.release).toHaveBeenCalledTimes(1);
  });

  it('a resume from a sweep copy taken before the stop was marked still cancels (round 3)', async () => {
    const snapshot = entry0({ requestId: 'unsubmitted:job-0', cancelUrl: null });
    await pendingVideos(dir).add({ ...snapshot, cancelRequested: true });
    statuses = ['in_progress', 'canceled'];
    const r = input({ jobId: 'job-2', resume: snapshot });
    expect(await runVideo(await deps(), r, new AbortController().signal)).toBe('cancelled');
    expect(sent((c) => c.url === CANCEL)).toHaveLength(1);
    expect(await usage()).toEqual([]);
    expect(await pending()).toEqual([]);
  });

  it('a remembered stop whose clip still completes is saved and billed once', async () => {
    const job = new AbortController();
    submitStatus = 502;
    await runVideo(await deps({ sleep: async () => { job.abort(); } }), input(), job.signal);
    const [p] = await pending();
    submitStatus = 200;
    statuses = ['completed'];
    const out = await runVideo(await deps(), input({ jobId: 'job-2', resume: p! }), new AbortController().signal);
    expect(out).toMatchObject({ lateCancel: true });
    expect(await usage()).toHaveLength(1);
    expect(await pending()).toEqual([]);
  });

  it('a remembered stop answered 400 on resume is removed', async () => {
    await pendingVideos(dir).add(entry0({ requestId: 'unsubmitted:job-0', cancelUrl: null, cancelRequested: true }));
    const [p] = await pending();
    submitStatus = 400;
    await expect(runVideo(await deps(), input({ jobId: 'job-2', resume: p! }), new AbortController().signal)).rejects.toBeInstanceOf(ProviderError);
    expect(await pending()).toEqual([]);
  });

  it('a cancel inside the 429 wait after a 502 keeps the placeholder, marked (round 2, item 2)', async () => {
    const job = new AbortController();
    let n = 0;
    onSubmit = () => { submitStatus = ++n === 1 ? 502 : 429; };
    // The first wait is the job's own backoff after the 502; the next ones are Higgsfield's 429 waits: cancel in the first of those.
    let waits = 0;
    const sleep = async (_ms: number, s: AbortSignal) => { if (++waits === 2) job.abort(); if (s.aborted) throw s.reason; };
    expect(await runVideo(await deps({ sleep }), input(), job.signal)).toBe('cancelled-unsent');
    expect(n).toBe(5);
    expect(await pending()).toMatchObject([{ requestId: 'unsubmitted:job-1', cancelRequested: true }]);
  });

  it('only a refusal removes the placeholder: 400/401/402/403/422 and a final 429 do; 408/409/425 keep it (final review I6)', async () => {
    for (const status of [400, 401, 402, 403, 422, 429]) {
      submitStatus = status;
      await expect(runVideo(await deps(), input({ jobId: `job-${status}` }), new AbortController().signal)).rejects.toBeInstanceOf(ProviderError);
      expect(await pending()).toEqual([]);
    }
    for (const status of [408, 409, 425]) {
      submitStatus = status;
      await expect(runVideo(await deps(), input({ jobId: `job-${status}` }), new AbortController().signal)).rejects.toBeInstanceOf(ProviderError);
      expect((await pending()).map((p) => p.requestId)).toContain(`unsubmitted:job-${status}`);
    }
    expect(await usage()).toEqual([]);
  });

  it("a stop during Higgsfield's retry wait keeps the placeholder; a cancel there removes it (final review I4)", async () => {
    submitStatus = 503;
    const stop = new AbortController();
    const stopSleep = async (_ms: number, s: AbortSignal) => { stop.abort(); if (s.aborted) throw s.reason; };
    expect(await runVideo(await deps({ shutdown: stop.signal, sleep: stopSleep }), input(), new AbortController().signal)).toBe('stopped-unsent');
    expect(await pending()).toMatchObject([{ requestId: 'unsubmitted:job-1' }]);
    await new PendingVideos(dir).remove('unsubmitted:job-1');

    // A 429 queue full proves nothing was made: a cancel during its wait ends the job and removes the placeholder.
    submitStatus = 429;

    const job = new AbortController();
    const cancelSleep = async (_ms: number, s: AbortSignal) => { job.abort(); if (s.aborted) throw s.reason; };
    const r = input();
    expect(await runVideo(await deps({ sleep: cancelSleep }), r, job.signal)).toBe('cancelled');
    expect(await pending()).toEqual([]);
    expect(sent((c) => c.url === `${API}/kling-video/v4.5-preview/text-to-video`)).toHaveLength(2);
    expect(r.release).toHaveBeenCalledTimes(1);
    expect(await usage()).toEqual([]);
  });

  it('a download that fails after billing keeps the pending entry billed', async () => {
    downloadStatus = 500;
    await expect(runVideo(await deps(), input(), new AbortController().signal)).rejects.toBeInstanceOf(ProviderError);
    expect(await usage()).toHaveLength(1);
    const [p] = await pending();
    expect(p).toMatchObject({ requestId: 'req-1', billed: true, cancelUrl: CANCEL });
  });

  it('gives up after maxPollMs keeping the pending entry', async () => {
    statuses = ['in_progress'];
    const r = input();
    const err = await runVideo(await deps({ pollMs: 5000, maxPollMs: 30 * 60_000 }), r, new AbortController().signal).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toContain('req-1');
    expect(await pending()).toMatchObject([{ requestId: 'req-1', billed: false }]);
    expect(sent((c) => c.url.endsWith('/status')).length).toBe(361);
    expect(await usage()).toEqual([]);
    expect(r.release).toHaveBeenCalledTimes(1);
  });

  it('never puts the key in a message', async () => {
    statuses = ['failed'];
    const err = await runVideo(await deps(), input(), new AbortController().signal).catch((e: unknown) => e as Error);
    expect((err as Error).message).not.toContain('ksecret');
  });
});

describe('resumePendingVideos', () => {
  const entry = (o: Partial<PendingVideo>): PendingVideo => ({ requestId: 'req-1', jobId: 'job-0', checked: kling(), confirmedUsd: 0.245, cancelUrl: CANCEL, actor: null, creativeSlug: null, createdAt: new Date('2026-12-21T10:00:00Z').toISOString(), billed: false, ...o });

  it('resumes a pending request after a restart without billing twice', async () => {
    const store = pendingVideos(dir);
    await store.add(entry({ billed: true }));
    await store.add(entry({ requestId: 'req-old', jobId: 'job-old', createdAt: new Date('2026-12-14T09:00:00Z').toISOString() }));
    await recordPaidUsage(ledger, dir, { jobId: 'job-0', bill: videoBill('kling-video/v4.5-preview/text-to-video', 5, 0.245) });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const queued: Array<{ p: PendingVideo; slug: string; dir: string }> = [];
    await resumePendingVideos(await deps(), [{ slug: 'acme', dir }], (p, slug, d) => queued.push({ p, slug, dir: d }), () => new Date('2026-12-22T10:00:00Z'));
    expect(queued.map((q) => q.p.requestId)).toEqual(['req-1']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('req-old');
    expect((await pending()).map((p) => p.requestId)).toEqual(['req-1']);

    const q = queued[0]!;
    const r = input({ jobId: 'job-2', checked: q.p.checked, confirmedUsd: q.p.confirmedUsd, resume: q.p });
    const out = await runVideo(await deps(), r, new AbortController().signal);
    expect(out).toMatchObject({ file: 'generated/a-red-fox-in-the-snow.mp4' });
    expect(await usage()).toHaveLength(1);
    expect(await pending()).toEqual([]);
    expect(sent((c) => c.url.startsWith(`${API}/kling-video`) || c.url.includes('generate-upload-url'))).toEqual([]);
    expect(r.release).toHaveBeenCalledTimes(1);
  });

  it('a resumed request not yet billed is billed once', async () => {
    await pendingVideos(dir).add(entry({}));
    const queued: PendingVideo[] = [];
    await resumePendingVideos(await deps(), [{ slug: 'acme', dir }], (p) => queued.push(p), () => new Date('2026-12-22T10:00:00Z'));
    await runVideo(await deps(), input({ jobId: 'job-2', resume: queued[0]! }), new AbortController().signal);
    expect(await usage()).toMatchObject([{ jobId: 'job-2', costUsd: 0.245 }]);
  });

  it('two followers of the same request bill it once', async () => {
    await pendingVideos(dir).add(entry({}));
    const [p] = await pending();
    statuses = ['in_progress', 'completed'];
    const outs = await Promise.all([
      runVideo(await deps(), input({ jobId: 'job-2', resume: p! }), new AbortController().signal),
      runVideo(await deps(), input({ jobId: 'job-3', resume: p! }), new AbortController().signal),
    ]);
    expect(outs.filter((o) => o === 'cancelled')).toHaveLength(1);
    expect(await usage()).toHaveLength(1);
    expect(await new LibraryStore(dir, media).listAssets()).toHaveLength(1);
  });

  it('skips a request a run already follows', async () => {
    statuses = ['in_progress', 'completed'];
    const queued: PendingVideo[] = [];
    let checked = false;
    const d = await deps({ sleep: async () => {
      if (checked) return;
      checked = true;
      await resumePendingVideos(d, [{ slug: 'acme', dir }], (p) => queued.push(p), () => new Date());
    } });
    await runVideo(d, input(), new AbortController().signal);
    expect(checked).toBe(true);
    expect(queued).toEqual([]);
    expect(await usage()).toHaveLength(1);
  });

  it('a resumed request Higgsfield no longer knows is dropped with a warning', async () => {
    await pendingVideos(dir).add(entry({ requestId: 'req-gone' }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const [p] = await pending();
    const r = input({ jobId: 'job-2', resume: p! });
    await expect(runVideo(await deps(), r, new AbortController().signal)).rejects.toThrow('req-gone');
    expect(warn).toHaveBeenCalled();
    expect(await pending()).toEqual([]);
    expect(await usage()).toEqual([]);
  });

  it('a request whose submit answer was never written is submitted again with the same idempotency key', async () => {
    await pendingVideos(dir).add(entry({ requestId: 'unsubmitted:job-0', cancelUrl: null, createdAt: new Date('2026-12-22T09:30:00Z').toISOString() }));
    const queued: PendingVideo[] = [];
    await resumePendingVideos(await deps(), [{ slug: 'acme', dir }], (p) => queued.push(p), () => new Date('2026-12-22T10:00:00Z'));
    expect(queued).toHaveLength(1);
    await runVideo(await deps(), input({ jobId: 'job-2', resume: queued[0]! }), new AbortController().signal);
    const submits = sent((c) => c.url === `${API}/kling-video/v4.5-preview/text-to-video`);
    expect(submits.map((c) => c.headers['idempotency-key'])).toEqual(['job-0']);
    expect(await usage()).toHaveLength(1);
    expect(await pending()).toEqual([]);
  });

  it('a resumed placeholder answered 403 is kept: the first try may have made it (residual R1)', async () => {
    await pendingVideos(dir).add(entry({ requestId: 'unsubmitted:job-0', cancelUrl: null }));
    const [p] = await pending();
    submitStatus = 403;
    const err = await runVideo(await deps(), input({ jobId: 'job-2', resume: p! }), new AbortController().signal).catch((e: unknown) => e as Error);
    expect((err as Error).message).toContain(t().providers.video.submitUncertain);
    expect(await pending()).toMatchObject([{ requestId: 'unsubmitted:job-0' }]);
  });

  it('a resume whose entry is gone meanwhile does nothing and bills nothing (residual R2)', async () => {
    const r = input({ jobId: 'job-2', resume: entry({}) });
    expect(await runVideo(await deps(), r, new AbortController().signal)).toBe('cancelled');
    expect(calls).toEqual([]);
    expect(await usage()).toEqual([]);
    expect(r.release).toHaveBeenCalledTimes(1);
  });

  it('a resumed placeholder past the hour when its job runs is dropped, not sent (residual R3)', async () => {
    await pendingVideos(dir).add(entry({ requestId: 'unsubmitted:job-0', cancelUrl: null, createdAt: new Date('2026-12-22T08:00:00Z').toISOString() }));
    const [p] = await pending();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await runVideo(await deps({ now: () => Date.parse('2026-12-22T10:00:00Z') }), input({ jobId: 'job-2', resume: p! }), new AbortController().signal);
    expect(out).toBe('cancelled');
    expect(calls).toEqual([]);
    expect(await pending()).toEqual([]);
    expect(String(warn.mock.calls[0]![0])).toContain('job-0');
  });

  it('a placeholder older than an hour is dropped with a warning, never sent again (final review I2b)', async () => {
    await pendingVideos(dir).add(entry({ requestId: 'unsubmitted:job-0', cancelUrl: null, createdAt: new Date('2026-12-22T08:59:00Z').toISOString() }));
    await pendingVideos(dir).add(entry({ requestId: 'unsubmitted:job-9', jobId: 'job-9', cancelUrl: null, createdAt: new Date('2026-12-22T09:30:00Z').toISOString() }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const queued: PendingVideo[] = [];
    await resumePendingVideos(await deps(), [{ slug: 'acme', dir }], (p) => queued.push(p), () => new Date('2026-12-22T10:00:00Z'));
    expect(queued.map((p) => p.requestId)).toEqual(['unsubmitted:job-9']);
    expect((await pending()).map((p) => p.requestId)).toEqual(['unsubmitted:job-9']);
    expect(String(warn.mock.calls[0]![0])).toContain('job-0');
  });

  it('one bad entry or project does not stop the others (final review M-d)', async () => {
    const other = await mkdtemp(join(tmpdir(), 'ms-hf-run-other-'));
    await mkdir(join(other, '.studio'), { recursive: true });
    await pendingVideos(dir).add(entry({ requestId: 'req-a' }));
    await pendingVideos(dir).add(entry({ requestId: 'req-b', jobId: 'job-b' }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const queued: string[] = [];
    vi.spyOn(pendingVideos(other), 'list').mockRejectedValueOnce(new Error('disk gone'));
    await resumePendingVideos(await deps(), [{ slug: 'broken', dir: other }, { slug: 'acme', dir }], (p) => {
      if (p.requestId === 'req-a') throw new Error('queue refused');
      queued.push(p.requestId);
    }, () => new Date('2026-12-22T10:00:00Z'));
    expect(queued).toEqual(['req-b']);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/broken[\s\S]*disk gone[\s\S]*acme[\s\S]*queue refused/);
  });

  it('drops a leftover placeholder of a request whose submit answer was written', async () => {
    await pendingVideos(dir).add(entry({}));
    await pendingVideos(dir).add(entry({ requestId: 'unsubmitted:job-0', cancelUrl: null }));
    const queued: PendingVideo[] = [];
    await resumePendingVideos(await deps(), [{ slug: 'acme', dir }], (p) => queued.push(p), () => new Date('2026-12-22T10:00:00Z'));
    expect(queued.map((p) => p.requestId)).toEqual(['req-1']);
    expect((await pending()).map((p) => p.requestId)).toEqual(['req-1']);
  });
});

describe('final review I4: a clip of an automatic turn stays in the turn\'s cost across restarts', () => {
  it('the pending entry keeps the parent; the resume links the clip again and its line names the parent', async () => {
    // Before the restart: the clip's job (a child of turn-1) writes its parent into the pending entry.
    let during: PendingVideo[] = [];
    onSubmit = () => { void pendingVideos(dir).list().then((l) => { during = l; }); };
    await runVideo(await deps(), input({ jobId: 'job-p', parentJobId: 'turn-1' }), new AbortController().signal);
    expect(during[0]).toMatchObject({ jobId: 'job-p', parentJobId: 'turn-1' });

    // A request sent, not billed yet, when the server stopped: resumed in a fresh process (no link in memory).
    await pendingVideos(dir).add(entry0({ jobId: 'job-0', parentJobId: 'turn-1', billed: false }));
    const queue = new JobQueue({ concurrency: 1, lanes: { video: 1 } });
    ledger = new UsageLedger({ parentOf: (id) => queue.parentOf(id) });
    await resumeVideoJobs({ queue, videoDeps: await deps() }, [{ slug: 'acme', dir }]);
    await queue.whenIdle();
    const resumed = queue.list().find((j) => j.kind === 'asset-generation')!;
    expect(resumed.state).toBe('succeeded');
    expect(queue.childrenOf('turn-1')).toEqual(['job-0', resumed.id]);
    expect((await usage()).find((l) => l.jobId === resumed.id)).toMatchObject({ parentJobId: 'turn-1', costUsd: 0.245 });
    // Another restart: the queue knows nothing, the line still counts in the turn's cost.
    expect((await jobCostUsd(ledger, dir, 'turn-1', () => [])).costUsd).toBe(0.245);
  });

  it('the ledger names the queue\'s parent on each line of a child job; a line without one is nobody\'s child', async () => {
    const queue = new JobQueue({ concurrency: 1 });
    queue.addChild('turn-9', 'clip-9');
    queue.addChild('turn-9', 'clip-9');
    expect(queue.childrenOf('turn-9')).toEqual(['clip-9']);
    expect(queue.parentOf('clip-9')).toBe('turn-9');
    ledger = new UsageLedger({ parentOf: (id) => queue.parentOf(id) });
    await recordPaidUsage(ledger, dir, { jobId: 'clip-9', bill: videoBill('kling-video/v4.5-preview/text-to-video', 5, 0.5) });
    await recordPaidUsage(ledger, dir, { jobId: 'other', bill: videoBill('kling-video/v4.5-preview/text-to-video', 5, 1) });
    const lines = await ledger.read(dir);
    expect(lines.find((l) => l.jobId === 'clip-9')?.parentJobId).toBe('turn-9');
    expect(lines.find((l) => l.jobId === 'other')?.parentJobId).toBeUndefined();
    expect((await jobCostUsd(ledger, dir, 'turn-9', () => [])).costUsd).toBe(0.5);
  });
});
