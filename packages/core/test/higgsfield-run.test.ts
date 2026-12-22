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

  it('a submit answered with a 5xx keeps the placeholder; a 4xx refusal removes it', async () => {
    submitStatus = 502;
    const r = input();
    await expect(runVideo(await deps(), r, new AbortController().signal)).rejects.toBeInstanceOf(ProviderError);
    expect(await pending()).toMatchObject([{ requestId: 'unsubmitted:job-1', jobId: 'job-1', billed: false }]);
    expect(r.release).toHaveBeenCalledTimes(1);
    await new PendingVideos(dir).remove('unsubmitted:job-1');
    submitStatus = 400;
    await expect(runVideo(await deps(), input(), new AbortController().signal)).rejects.toBeInstanceOf(ProviderError);
    expect(await pending()).toEqual([]);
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
    await pendingVideos(dir).add(entry({ requestId: 'unsubmitted:job-0', cancelUrl: null }));
    const queued: PendingVideo[] = [];
    await resumePendingVideos(await deps(), [{ slug: 'acme', dir }], (p) => queued.push(p), () => new Date('2026-12-22T10:00:00Z'));
    await runVideo(await deps(), input({ jobId: 'job-2', resume: queued[0]! }), new AbortController().signal);
    const submits = sent((c) => c.url === `${API}/kling-video/v4.5-preview/text-to-video`);
    expect(submits.map((c) => c.headers['idempotency-key'])).toEqual(['job-0']);
    expect(await usage()).toHaveLength(1);
    expect(await pending()).toEqual([]);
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
