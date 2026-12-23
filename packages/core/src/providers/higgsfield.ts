import { VIDEO_ASPECTS, VIDEO_DEFAULT_DURATION_SEC, VIDEO_MODELS, type VideoModel } from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { redact } from '../secrets/vault.ts';
import { ProviderError, requestJson, requestProbe, type HttpDeps } from './http.ts';
import { safeDownload, safeHttpsUrl } from './safe-url.ts';

const BASE = 'https://api.higgsfield.ai';
const PROVIDER = 'Higgsfield';
const MAX_RETRIES = 3;
const DEFAULT_RETRY_SEC = 10;
/** The longest a submit waits on Higgsfield's `retry_after_seconds` (a larger hint is capped). */
const MAX_RETRY_SEC = 60;
const MAX_DOWNLOAD = 1024 * 1024 * 1024;
const IMAGE_EXT = /\.(?:jpe?g|png|webp|gif)$/i;

export interface VideoRequest { model: VideoModel; mode: 'text' | 'image'; prompt: string; image?: string; durationSec?: number; aspectRatio?: string; resolution?: string; audio?: boolean; name?: string }
export interface CheckedVideo { model: VideoModel; mode: 'text' | 'image'; prompt: string; durationSec: number; endpoint: string; resolution: string; aspectRatio: string | null; audio: boolean | null; image: string | null; name?: string }

const bad = (msg: string) => new ProviderError(400, msg);

/** Validates a request against the model's table; throws ProviderError 400 (translated) for anything outside it. */
export function checkVideo(r: VideoRequest): CheckedVideo {
  const spec = (VIDEO_MODELS as Record<string, (typeof VIDEO_MODELS)[VideoModel] | undefined>)[r.model];
  const m = t().providers.video;
  if (!spec) throw bad(m.invalidModel);
  if (r.mode !== 'text' && r.mode !== 'image') throw bad(m.invalidMode);
  const prompt = (r.prompt ?? '').trim();
  const durationSec = r.durationSec ?? VIDEO_DEFAULT_DURATION_SEC;
  if (!Number.isInteger(durationSec) || durationSec < spec.minSec || durationSec > spec.maxSec) throw bad(m.duration({ min: spec.minSec, max: spec.maxSec }));
  const resolution = r.resolution ?? spec.defaultResolution;
  if (!spec.resolutions.includes(resolution)) throw bad(m.resolution({ allowed: spec.resolutions.join(', ') }));
  if (r.audio !== undefined && !spec.audio) throw bad(m.audioNotSupported);
  let aspectRatio: string | null = null;
  let image: string | null = null;
  if (r.mode === 'text') {
    if (!prompt) throw bad(m.promptRequired);
    aspectRatio = r.aspectRatio ?? '16:9';
    if (!(VIDEO_ASPECTS as readonly string[]).includes(aspectRatio)) throw bad(m.aspect({ allowed: VIDEO_ASPECTS.join(', ') }));
  } else {
    if (r.aspectRatio !== undefined) throw bad(m.aspectNotForImage);
    if (!r.image) throw bad(m.imageRequired);
    // The project path upload_status reports (`assets/<file>`) names the same picture: one leading `assets/` is dropped,
    // then the path is checked as any other (still confined to the Assets).
    const img = r.image.startsWith('assets/') ? r.image.slice('assets/'.length) : r.image;
    const parts = img.split('/');
    if (img.startsWith('/') || img.includes('\\') || parts[0] === 'assets' || parts.some((p) => p === '..' || p === '.' || p === '') || !IMAGE_EXT.test(img)) throw bad(m.invalidImage);
    if (spec.promptRequiredForImage && !prompt) throw bad(m.promptRequired);
    image = img;
  }
  return { model: r.model, mode: r.mode, prompt, durationSec, endpoint: r.mode === 'text' ? spec.text : spec.image, resolution, aspectRatio, audio: spec.audio ? (r.audio ?? true) : null, image, ...(r.name !== undefined ? { name: r.name } : {}) };
}

/** The JSON body Higgsfield takes for a checked request (`imageUrl`: the public URL of the uploaded picture, image mode). */
export function videoBody(c: CheckedVideo, imageUrl: string | null): Record<string, unknown> {
  const body: Record<string, unknown> = { prompt: c.prompt, duration: c.durationSec };
  if (c.model === 'kling-4.5' && c.resolution === '480p-draft') { body.resolution = '480p'; body.draft = true; }
  else body.resolution = c.resolution;
  if (c.model === 'seedance-2.5') body.generate_audio = c.audio ?? true;
  if (c.model === 'minimax-h3') body.aigc_watermark = false;
  if (c.mode === 'text') body.aspect_ratio = c.aspectRatio ?? '16:9';
  else if (imageUrl) body.image_url = imageUrl;
  return body;
}

export type HfDeps = HttpDeps & { apiKey: string; sleep?: (ms: number, signal: AbortSignal) => Promise<void> };

const secretsOf = (d: HfDeps): string[] => {
  const i = d.apiKey.indexOf(':');
  return i >= 0 ? [d.apiKey, d.apiKey.slice(i + 1)] : [d.apiKey];
};
const authHeaders = (d: HfDeps, extra: Record<string, string> = {}): Record<string, string> => ({ authorization: `Key ${d.apiKey}`, accept: 'application/json', ...extra });

interface Seen { status: number; body: string; correlation: string }

/** Wraps fetch to remember what a refusal said (detail, X-Correlation-ID, retry hint), since requestJson drops it. */
function watched(d: HfDeps): { deps: HfDeps; seen: Seen | undefined; get: () => Seen | undefined } {
  let seen: Seen | undefined;
  const f = (async (url: string, init?: RequestInit) => {
    seen = undefined;
    const res = await d.fetch(url, init);
    if (!res.ok) {
      let body = '';
      try { body = (await res.clone().text()).slice(0, 8 * 1024); } catch { /* unreadable */ }
      seen = { status: res.status, body, correlation: res.headers.get('x-correlation-id') ?? '' };
    }
    return res;
  }) as unknown as typeof fetch;
  return { deps: { ...d, fetch: f }, seen, get: () => seen };
}

const parseDetail = (body: string): { text: string; code?: string; retryAfter?: number } => {
  try {
    const j = JSON.parse(body) as { detail?: unknown; error?: unknown; message?: unknown };
    const dt = j.detail ?? j.error ?? j.message;
    if (typeof dt === 'string') return { text: dt };
    if (dt && typeof dt === 'object') {
      const o = dt as { code?: unknown; message?: unknown; retry_after_seconds?: unknown };
      const text = typeof o.message === 'string' ? o.message : typeof o.code === 'string' ? o.code : JSON.stringify(dt);
      return { text, code: typeof o.code === 'string' ? o.code : undefined, retryAfter: typeof o.retry_after_seconds === 'number' && o.retry_after_seconds >= 0 ? o.retry_after_seconds : undefined };
    }
  } catch { /* plain text */ }
  return { text: body };
};

class Retryable extends Error { constructor(public readonly after: number, public readonly cause2: ProviderError) { super('retry'); } }

async function call<T>(d: HfDeps, url: string, init: RequestInit, opts: { retry?: boolean } = {}): Promise<T> {
  const secrets = secretsOf(d);
  const w = watched(d);
  try {
    return await requestJson<T>(w.deps, url, init, { provider: PROVIDER, secrets });
  } catch (e) {
    if (!(e instanceof ProviderError)) throw e;
    const seen = w.get();
    if (e.upstreamStatus === 403) throw new ProviderError(402, t().providers.higgsfieldNoCredit, 403);
    if (e.upstreamStatus === undefined || e.upstreamStatus === 401 || !seen) throw e;
    const det = parseDetail(seen.body);
    if (opts.retry && (seen.status === 503 || (seen.status === 429 && (det.code === 'account_queue_full' || det.code === undefined)))) throw new Retryable(det.retryAfter ?? DEFAULT_RETRY_SEC, e);
    if (seen.status === 429) throw e;
    const detail = `${det.text}${seen.correlation ? ` (X-Correlation-ID: ${seen.correlation})` : ''}`;
    throw new ProviderError(502, redact(t().providers.responded({ provider: PROVIDER, status: seen.status, detail: detail.slice(0, 300) }), secrets), seen.status);
  }
}


const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason); return; }
  const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
  signal.addEventListener('abort', onAbort, { once: true });
});

const jsonInit = (d: HfDeps, method: string, body?: unknown, extra: Record<string, string> = {}, signal?: AbortSignal): RequestInit => ({
  method, headers: authHeaders(d, body === undefined ? extra : { 'content-type': 'application/json', ...extra }),
  ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(signal ? { signal } : {}),
});

/** The top-level field names of an answer with their JSON types (`usd:number, credits:object`), or what it is when not an object. */
export function answerFields(v: unknown): string {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
  const entries = Object.entries(v as Record<string, unknown>).slice(0, 12);
  if (!entries.length) return 'none';
  return entries.map(([k, x]) => `${k.slice(0, 40)}:${x === null ? 'null' : Array.isArray(x) ? 'array' : typeof x}`).join(', ');
}
const safeJson = (v: unknown): string => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };

/**
 * Seen live on 2026-12-23: for some models (Kling 4.5, Seedance 2.5) `/estimate` answers no figure but
 * `{ "type": "description", "pricing_description": "Rates in USD per video second: 480p draft: $0.049; 1080p: $0.197. ..." }`.
 * The rates are read from that text; when it cannot be read, from these, copied from those answers.
 */
export const HF_RATES_USD_PER_SEC: Record<string, Record<string, number>> = {
  'kling-video/v4.5-preview': { '480p draft': 0.049, '1080p': 0.197 },
  'bytedance/seedance-2.5': { '480p': 0.1177, '720p': 0.2647, '1080p': 0.6518 },
};

/** The rate key of a body: its resolution, with ` draft` for a draft (`480p draft`). */
const rateKey = (body: Record<string, unknown>): string | null =>
  typeof body.resolution === 'string' ? `${body.resolution}${body.draft === true ? ' draft' : ''}`.toLowerCase() : null;

/** The per-second rate for `key` in a pricing description (`480p draft: $0.049; 1080p: $0.197`), or null. */
export function rateFromDescription(text: string, key: string): number | null {
  for (const m of text.matchAll(/(\d+p|\dk)(\s+draft)?\s*:\s*\$\s*(\d+(?:\.\d+)?)/gi)) {
    if (`${m[1]}${m[2] ? ' draft' : ''}`.toLowerCase() === key) return Number(m[3]);
  }
  return null;
}

/** The price of a body from a description answer: the rate for its resolution × its duration; null when unknown. */
function priceFromDescription(endpoint: string, body: Record<string, unknown>, description: unknown): number | null {
  const key = rateKey(body);
  const seconds = typeof body.duration === 'number' ? body.duration : null;
  if (!key || seconds === null) return null;
  const family = endpoint.split('/').slice(0, -1).join('/');
  const rate = (typeof description === 'string' ? rateFromDescription(description, key) : null) ?? HF_RATES_USD_PER_SEC[family]?.[key] ?? null;
  return rate === null ? null : Math.round(rate * seconds * 1e6) / 1e6;
}

export async function hfEstimate(d: HfDeps, endpoint: string, body: Record<string, unknown>): Promise<number> {
  const r = await call<{ usd?: unknown; type?: unknown; pricing_description?: unknown }>(d, `${BASE}/estimate/${endpoint}`, jsonInit(d, 'POST', body));
  const quoted = typeof r.usd === 'string' && r.usd.trim() !== '' ? Number(r.usd) : r.usd;
  const n = quoted === undefined && r.type === 'description' ? priceFromDescription(endpoint, body, r.pricing_description) : quoted;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) {
    // The documented answer is `{ "usd": "0.094" }`. Anything else: its field names and types go in the message, and the
    // answer itself (redacted, cut short) in the server log, so the real format can be read without the key.
    const fields = answerFields(r);
    console.warn(`Motion Studio: unexpected Higgsfield estimate answer for ${endpoint}: ${redact(safeJson(r), secretsOf(d)).slice(0, 500)}`);
    throw new ProviderError(502, t().providers.video.invalidEstimate({ fields }));
  }
  return n;
}

/** Uploads a picture to Higgsfield storage and returns its public URL. The PUT carries no credentials. */
export async function hfUpload(d: HfDeps, bytes: Buffer, contentType: string): Promise<string> {
  const r = await call<{ upload_url?: unknown; public_url?: unknown; upload_headers?: unknown }>(d, `${BASE}/files/generate-upload-url`, jsonInit(d, 'POST', { content_type: contentType }));
  if (typeof r.upload_url !== 'string' || typeof r.public_url !== 'string') throw new ProviderError(502, t().providers.invalidResponse({ provider: PROVIDER }));
  safeHttpsUrl(r.upload_url, PROVIDER);
  const headers: Record<string, string> = {};
  if (r.upload_headers && typeof r.upload_headers === 'object') for (const [k, v] of Object.entries(r.upload_headers)) if (typeof v === 'string' && k.toLowerCase() !== 'authorization') headers[k] = v;
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = contentType;
  const put = await requestProbe(d, r.upload_url, { method: 'PUT', headers, body: new Uint8Array(bytes) }, { provider: PROVIDER, secrets: secretsOf(d) });
  if (put.status < 200 || put.status >= 300) throw new ProviderError(502, t().providers.responded({ provider: PROVIDER, status: put.status, detail: '' }), put.status);
  return r.public_url;
}

/**
 * Submits a generation. 429 account_queue_full and 503 wait (Higgsfield's `retry_after_seconds`, at most 60 s) and resubmit
 * with the same Idempotency-Key, at most 3 times. `signal` goes to the requests; `sleepSignal` (default `signal`) ends a wait
 * early, rejecting with its reason, so a stop or a cancel never waits on Higgsfield's hint. As a function it is asked before
 * each wait, with the status that caused it (429 or 503), so the caller can choose by what the answer proves.
 */
export async function hfSubmit(d: HfDeps, endpoint: string, body: Record<string, unknown>, idempotencyKey: string, signal: AbortSignal,
  sleepSignal: AbortSignal | ((status: number) => AbortSignal) = signal): Promise<{ requestId: string; cancelUrl: string | null }> {
  const sleep = d.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await call<{ request_id?: unknown; cancel_url?: unknown }>(d, `${BASE}/${endpoint}`, jsonInit(d, 'POST', body, { 'idempotency-key': idempotencyKey }, signal), { retry: attempt < MAX_RETRIES });
      if (typeof r.request_id !== 'string' || !r.request_id) throw new ProviderError(502, t().providers.invalidResponse({ provider: PROVIDER }));
      return { requestId: r.request_id, cancelUrl: typeof r.cancel_url === 'string' ? r.cancel_url : null };
    } catch (e) {
      if (!(e instanceof Retryable)) throw e;
      const waitOn = typeof sleepSignal === 'function' ? sleepSignal(e.cause2.upstreamStatus ?? 0) : sleepSignal;
      await sleep(Math.min(e.after, MAX_RETRY_SEC) * 1000, waitOn);
    }
  }
}

export type HfStatus = { state: 'queued' | 'in_progress' } | { state: 'completed'; videoUrl: string } | { state: 'failed' | 'nsfw' | 'canceled'; detail?: string };

export async function hfStatus(d: HfDeps, requestId: string): Promise<HfStatus> {
  const r = await call<{ status?: unknown; video?: { url?: unknown }; error?: unknown; detail?: unknown }>(d, `${BASE}/requests/${encodeURIComponent(requestId)}/status`, jsonInit(d, 'GET'));
  switch (r.status) {
    case 'queued': case 'in_progress': return { state: r.status };
    case 'completed':
      if (typeof r.video?.url !== 'string') throw new ProviderError(502, t().providers.invalidResponse({ provider: PROVIDER }));
      return { state: 'completed', videoUrl: r.video.url };
    case 'failed': case 'nsfw': case 'canceled': {
      const raw = r.error ?? r.detail;
      return { state: r.status, ...(typeof raw === 'string' ? { detail: redact(raw, secretsOf(d)).slice(0, 300) } : {}) };
    }
    default: throw new ProviderError(502, t().providers.invalidResponse({ provider: PROVIDER }));
  }
}

/** Best effort: POSTs to the cancel_url the submit answer gave; the key goes only to Higgsfield's own origin, any other origin is ignored. */
export async function hfCancel(d: HfDeps, cancelUrl: string): Promise<void> {
  try {
    if (new URL(cancelUrl).origin !== BASE) return;
    await requestProbe(d, cancelUrl, jsonInit(d, 'POST'), { provider: PROVIDER, secrets: secretsOf(d) });
  } catch { /* best effort */ }
}

export async function hfDelete(d: HfDeps, requestId: string): Promise<void> {
  try { await requestProbe(d, `${BASE}/requests/${encodeURIComponent(requestId)}`, jsonInit(d, 'DELETE'), { provider: PROVIDER, secrets: secretsOf(d) }); } catch { /* best effort */ }
}

/** Downloads the finished clip: no credentials, 1 GiB at most. */
export async function hfDownload(d: HfDeps, url: string): Promise<Buffer> {
  const r = await safeDownload(d, url, {}, { provider: PROVIDER, secrets: secretsOf(d), maxBytes: MAX_DOWNLOAD });
  return r.bytes;
}
