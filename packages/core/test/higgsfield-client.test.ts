import { describe, expect, it, vi } from 'vitest';
import { checkVideo, hfCancel, hfDelete, hfDownload, hfEstimate, hfStatus, hfSubmit, hfUpload, videoBody, type HfDeps, type VideoRequest } from '../src/providers/higgsfield.ts';
import { ProviderError } from '../src/providers/http.ts';
import { fetchTransport, type LookupFn } from '../src/providers/safe-fetch.ts';
import { t } from '../src/i18n.ts';

const KEY = 'id:sec-ret-9876';
const publicLookup: LookupFn = async () => [{ address: '142.250.180.3', family: 4 }];
interface Call { url: string; method: string; headers: Record<string, string>; body: unknown }
function setup(answers: Array<Response | ((c: Call) => Response)>) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const c: Call = { url, method: init?.method ?? 'GET', headers, body: typeof init?.body === 'string' ? init.body : init?.body };
    calls.push(c);
    const a = answers.shift();
    if (!a) return new Response('no', { status: 404 });
    return typeof a === 'function' ? a(c) : a;
  }) as unknown as typeof fetch;
  const d: HfDeps = { fetch: fetchFn, transport: fetchTransport(fetchFn), lookup: publicLookup, apiKey: KEY, sleep: async (ms) => { sleeps.push(ms); } };
  return { d, calls, sleeps };
}
const json = (o: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(o), { status, headers });
const text = (o: Partial<VideoRequest> & Pick<VideoRequest, 'model'>): VideoRequest => ({ mode: 'text', prompt: 'a cat', ...o });
const fails = (f: () => unknown) => { try { f(); } catch (e) { expect(e).toBeInstanceOf(ProviderError); expect((e as ProviderError).status).toBe(400); return; } throw new Error('did not throw'); };

describe('checkVideo', () => {
  it('accepts each model bounds', () => {
    expect(checkVideo(text({ model: 'kling-4.5', durationSec: 3 })).durationSec).toBe(3);
    expect(checkVideo(text({ model: 'kling-4.5', durationSec: 45 })).durationSec).toBe(45);
    expect(checkVideo(text({ model: 'seedance-2.5', durationSec: 4 })).durationSec).toBe(4);
    expect(checkVideo(text({ model: 'seedance-2.5', durationSec: 30 })).durationSec).toBe(30);
    expect(checkVideo(text({ model: 'minimax-h3', durationSec: 5 })).durationSec).toBe(5);
    expect(checkVideo(text({ model: 'minimax-h3', durationSec: 15 })).durationSec).toBe(15);
  });
  it('refuses anything out of the table', () => {
    fails(() => checkVideo(text({ model: 'kling-4.5', durationSec: 2 })));
    fails(() => checkVideo(text({ model: 'kling-4.5', durationSec: 46 })));
    fails(() => checkVideo(text({ model: 'seedance-2.5', resolution: '2K' })));
    fails(() => checkVideo(text({ model: 'minimax-h3', resolution: '1080p' })));
    fails(() => checkVideo(text({ model: 'kling-4.5', aspectRatio: '4:5' })));
    fails(() => checkVideo({ model: 'kling-4.5', mode: 'image', prompt: '', image: 'generated/x.png', aspectRatio: '16:9' }));
    fails(() => checkVideo({ model: 'minimax-h3', mode: 'image', prompt: '  ', image: 'generated/x.png' }));
    fails(() => checkVideo(text({ model: 'kling-4.5', audio: true })));
    fails(() => checkVideo({ model: 'kling-4.5', mode: 'image', prompt: '', image: '../x.png' }));
    fails(() => checkVideo({ model: 'kling-4.5', mode: 'image', prompt: '', image: 'a.mov' }));
    fails(() => checkVideo({ model: 'kling-4.5', mode: 'image', prompt: '', image: '/etc/a.png' }));
    fails(() => checkVideo({ model: 'kling-4.5', mode: 'image', prompt: '', image: 'assets/assets/a.png' }));
    fails(() => checkVideo({ model: 'kling-4.5', mode: 'image', prompt: '', image: 'assets/../x.png' }));
    fails(() => checkVideo({ model: 'kling-4.5', mode: 'image', prompt: '', image: 'assets/' }));
    fails(() => checkVideo({ model: 'kling-4.5', mode: 'image', prompt: '' }));
  });
  it('takes the project path upload_status reports: one leading assets/ is dropped (final review I5)', () => {
    expect(checkVideo({ model: 'kling-4.5', mode: 'image', prompt: '', image: 'assets/photo.png' }).image).toBe('photo.png');
    expect(checkVideo({ model: 'kling-4.5', mode: 'image', prompt: '', image: 'assets/uploads/photo.png' }).image).toBe('uploads/photo.png');
    expect(checkVideo({ model: 'kling-4.5', mode: 'image', prompt: '', image: 'generated/x.png' }).image).toBe('generated/x.png');
  });
  it('fills the defaults', () => {
    const k = checkVideo(text({ model: 'kling-4.5' }));
    expect(k).toMatchObject({ resolution: '1080p', aspectRatio: '16:9', durationSec: 5, audio: null, endpoint: 'kling-video/v4.5-preview/text-to-video' });
    expect(checkVideo(text({ model: 'seedance-2.5' }))).toMatchObject({ resolution: '720p', audio: true });
    expect(checkVideo(text({ model: 'minimax-h3' })).resolution).toBe('2K');
    const i = checkVideo({ model: 'seedance-2.5', mode: 'image', prompt: '', image: 'generated/x.webp' });
    expect(i).toMatchObject({ aspectRatio: null, endpoint: 'bytedance/seedance-2.5/image-to-video', image: 'generated/x.webp' });
  });
});

describe('videoBody', () => {
  it('maps the per-model fields', () => {
    expect(videoBody(checkVideo(text({ model: 'kling-4.5', resolution: '480p-draft' })), null)).toMatchObject({ resolution: '480p', draft: true, aspect_ratio: '16:9', duration: 5 });
    expect(videoBody(checkVideo(text({ model: 'kling-4.5' })), null)).not.toHaveProperty('draft');
    expect(videoBody(checkVideo(text({ model: 'minimax-h3' })), null)).toMatchObject({ aigc_watermark: false });
    expect(videoBody(checkVideo(text({ model: 'seedance-2.5', audio: false })), null)).toMatchObject({ generate_audio: false });
    const img = videoBody(checkVideo({ model: 'seedance-2.5', mode: 'image', prompt: 'x', image: 'generated/x.png' }), 'https://cdn/x.png');
    expect(img).toMatchObject({ image_url: 'https://cdn/x.png', generate_audio: true });
    expect(img).not.toHaveProperty('aspect_ratio');
  });
});

describe('client calls', () => {
  it('estimates', async () => {
    const s = setup([json({ usd: '0.245' })]);
    expect(await hfEstimate(s.d, 'a/b', { prompt: 'x' })).toBe(0.245);
    expect(s.calls[0]!.url).toBe('https://api.higgsfield.ai/estimate/a/b');
    expect(s.calls[0]!.headers.authorization).toBe(`Key ${KEY}`);
    await expect(hfEstimate(setup([json({ usd: 'abc' })]).d, 'a/b', {})).rejects.toBeInstanceOf(ProviderError);
  });
  it('a description answer (Kling, Seedance, as seen live) is priced from its per-second rates', async () => {
    const kling = { type: 'description', pricing_description: 'Rates in USD per video second: 480p draft: $0.049; 1080p: $0.197. Total price = selected rate × output duration in seconds.\n\nA draft and its finalization are billed separately: the 480p draft at $0.049 per second, then Finalize Draft at $0.197 per second of the draft. Generating at 1080p directly costs $0.197 per second with no draft charge.' };
    const seedance = { type: 'description', pricing_description: 'Standard self-serve rates in USD per video second: 480p: $0.1177; 720p: $0.2647; 1080p: $0.6518, 4K: $1.1052. Total price = selected rate × output duration in seconds.' };
    expect(await hfEstimate(setup([json(kling)]).d, 'kling-video/v4.5-preview/text-to-video', { prompt: 'x', duration: 5, resolution: '480p', draft: true })).toBeCloseTo(0.245, 6);
    expect(await hfEstimate(setup([json(kling)]).d, 'kling-video/v4.5-preview/image-to-video', { duration: 10, resolution: '1080p' })).toBeCloseTo(1.97, 6);
    expect(await hfEstimate(setup([json(seedance)]).d, 'bytedance/seedance-2.5/text-to-video', { prompt: 'x', duration: 5, resolution: '720p' })).toBeCloseTo(1.3235, 6);
    // A text that cannot be read: the rates copied from those answers.
    expect(await hfEstimate(setup([json({ type: 'description', pricing_description: 'see the console' })]).d, 'bytedance/seedance-2.5/text-to-video', { duration: 4, resolution: '1080p' })).toBeCloseTo(2.6072, 6);
    // Neither: no price, refused.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(hfEstimate(setup([json({ type: 'description', pricing_description: 'n/a' })]).d, 'minimax/h3/text-to-video', { duration: 5, resolution: '2K' })).rejects.toBeInstanceOf(ProviderError);
    } finally { warn.mockRestore(); }
  });
  it('an unreadable estimate names the fields received, and logs the answer without the key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const err = await hfEstimate(setup([json({ price: { amount: 0.25, currency: 'USD' }, credits: 12, note: `key ${KEY}` })]).d, 'a/b', {}).catch((e: Error) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as Error).message).toContain('price:object, credits:number, note:string');
      const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('"credits":12');
      expect(logged).not.toContain(KEY);
    } finally { warn.mockRestore(); }
  });
  it('submits with an idempotency key and retries 429 and 503', async () => {
    const ac = new AbortController();
    const s = setup([json({ detail: { code: 'account_queue_full', retry_after_seconds: 2 } }, 429), json({ request_id: 'r1', cancel_url: 'https://c' })]);
    expect(await hfSubmit(s.d, 'a/b', {}, 'key-1', ac.signal)).toEqual({ requestId: 'r1', cancelUrl: 'https://c' });
    expect(s.sleeps).toEqual([2000]);
    expect(s.calls.map((c) => c.headers['idempotency-key'])).toEqual(['key-1', 'key-1']);
    const s2 = setup([new Response('busy', { status: 503 }), json({ request_id: 'r2' })]);
    expect(await hfSubmit(s2.d, 'a/b', {}, 'k', ac.signal)).toEqual({ requestId: 'r2', cancelUrl: null });
    expect(s2.sleeps).toEqual([10_000]);
  });
  it("caps Higgsfield's retry hint at 60 s, and a wait ends at once on the sleep signal (final review I4)", async () => {
    const s = setup([json({ detail: { code: 'account_queue_full', retry_after_seconds: 3600 } }, 429), json({ request_id: 'r1' })]);
    expect(await hfSubmit(s.d, 'a/b', {}, 'k', new AbortController().signal)).toEqual({ requestId: 'r1', cancelUrl: null });
    expect(s.sleeps).toEqual([60_000]);
    const busy = setup([new Response('busy', { status: 503 }), json({ request_id: 'r2' })]);
    const stop = new AbortController();
    stop.abort(new Error('stopping'));
    const { sleep: _ignored, ...real } = busy.d;
    const e = await hfSubmit(real, 'a/b', {}, 'k', new AbortController().signal, stop.signal).catch((x: unknown) => x);
    expect(e).toBe(stop.signal.reason);
    expect(busy.calls).toHaveLength(1);
  });
  it('gives up after 3 retries', async () => {
    const q = () => json({ detail: { code: 'account_queue_full' } }, 429);
    const s = setup([q(), q(), q(), q(), json({ request_id: 'late' })]);
    await expect(hfSubmit(s.d, 'a/b', {}, 'k', new AbortController().signal)).rejects.toBeInstanceOf(ProviderError);
    expect(s.calls).toHaveLength(4);
    expect(s.sleeps).toHaveLength(3);
  });
  it('403 reads as no credit, and no error shows the secret', async () => {
    const s = setup([json({ detail: 'out of credit sec-ret-9876' }, 403)]);
    const e = await hfSubmit(s.d, 'a/b', {}, 'k', new AbortController().signal).catch((x: ProviderError) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect((e as ProviderError).status).toBe(402);
    expect((e as ProviderError).message).toBe(t().providers.higgsfieldNoCredit);
    const s2 = setup([json({ detail: 'bad value sec-ret-9876' }, 422, { 'x-correlation-id': 'corr-1' })]);
    const e2 = (await hfSubmit(s2.d, 'a/b', {}, 'k', new AbortController().signal).catch((x: ProviderError) => x)) as ProviderError;
    expect(e2.message).toContain('bad value');
    expect(e2.message).toContain('corr-1');
    expect(e2.message).not.toContain('sec-ret-9876');
    expect(e2.message).not.toContain(KEY);
  });
  it('maps the statuses', async () => {
    const st = (o: unknown) => hfStatus(setup([json(o)]).d, 'r');
    expect(await st({ status: 'queued' })).toEqual({ state: 'queued' });
    expect(await st({ status: 'in_progress' })).toEqual({ state: 'in_progress' });
    expect(await st({ status: 'completed', video: { url: 'https://v/x.mp4' } })).toEqual({ state: 'completed', videoUrl: 'https://v/x.mp4' });
    expect(await st({ status: 'failed', error: 'boom' })).toEqual({ state: 'failed', detail: 'boom' });
    expect(await st({ status: 'nsfw' })).toEqual({ state: 'nsfw' });
    expect(await st({ status: 'canceled' })).toEqual({ state: 'canceled' });
  });
  it('uploads without credentials', async () => {
    const s = setup([json({ upload_url: 'https://up.example/put', public_url: 'https://cdn.example/p.png', upload_headers: { 'x-amz': '1' } }), new Response('', { status: 200 })]);
    expect(await hfUpload(s.d, Buffer.from([1, 2]), 'image/png')).toBe('https://cdn.example/p.png');
    expect(s.calls[0]!.url).toContain('generate-upload-url');
    expect(s.calls[0]!.headers.authorization).toBe(`Key ${KEY}`);
    expect(s.calls[1]).toMatchObject({ url: 'https://up.example/put', method: 'PUT' });
    expect(s.calls[1]!.headers.authorization).toBeUndefined();
    expect(s.calls[1]!.headers['x-amz']).toBe('1');
  });
  it('cancel and delete never throw; download sends no key', async () => {
    const s = setup([new Response('x', { status: 500 }), new Response('x', { status: 500 })]);
    await hfCancel(s.d, 'https://api.higgsfield.ai/requests/r/cancel'); await hfDelete(s.d, 'r');
    expect(s.calls.map((c) => c.method)).toEqual(['POST', 'DELETE']);
    expect(s.calls[0]!.headers.authorization).toBe(`Key ${KEY}`);
    const o = setup([new Response('x')]);
    await hfCancel(o.d, 'https://evil.example/cancel'); await hfCancel(o.d, 'not a url');
    expect(o.calls).toHaveLength(0);
    const s2 = setup([new Response(new Uint8Array([1, 2, 3]), { status: 200 })]);
    expect([...(await hfDownload(s2.d, 'https://v.example/x.mp4'))]).toEqual([1, 2, 3]);
    expect(s2.calls[0]!.headers.authorization).toBeUndefined();
  });
});
