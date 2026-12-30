import { classifyRefusal, PERMISSION_WORDS, ProviderError } from '../http.ts';
import { redact } from '../../secrets/vault.ts';

/**
 * The HTTP helper of the LLM modules (design §3). Unlike `send` in ../http.ts it has its own deadline (a `504`), lets the
 * caller's abort through untouched, carries `retry-after` on a `429`, and words its errors in English. Nothing kept: no
 * error ever holds the request or the response body, only the provider's own error `message` field, redacted and cut to
 * 500 characters. Nothing is logged.
 */
export interface LlmPostOptions {
  provider: 'Gemini' | 'Anthropic' | 'OpenAI';
  /** Redacted out of every message (the key). */
  secrets: string[];
  /** The caller's signal: its abort is re-thrown as is. */
  signal: AbortSignal;
  deadlineMs: number;
}

/** The deadline of an LLM call (design §3: a 300 s signal). */
export const LLM_DEADLINE_MS = 300_000;
/** The deadline of an LLM call with audio (design §3: 600 s). The default of a module, whose caller's signal is the real cut. */
export const LLM_AUDIO_DEADLINE_MS = 600_000;

const JSON_MAX = 16 * 1024 * 1024;
const ERROR_BODY_MAX = 64 * 1024;
const DETAIL_MAX = 500;

export async function llmPost(deps: { fetch: typeof fetch }, url: string, headers: Record<string, string>, body: unknown, o: LlmPostOptions): Promise<unknown> {
  return exchange(deps, url, headers, body, o, async (res) => {
    const buf = await readBounded(res, JSON_MAX, true);
    try { return JSON.parse(buf.toString('utf8')) as unknown; }
    catch { throw new ProviderError(502, `${o.provider} answered something that is not JSON`); }
  });
}

/**
 * The same as `llmPost` for a request sent with `stream: true`: reads the server-sent events to the end (16 MB at most,
 * under the same deadline) and answers the JSON `data` of each, in order. An `error` event (`{ type: 'error', error:
 * { message } }`) becomes a `502` with the provider's message only, redacted and cut; an event that is not JSON a `502`
 * that holds nothing of it.
 */
export async function llmPostSse(deps: { fetch: typeof fetch }, url: string, headers: Record<string, string>, body: unknown, o: LlmPostOptions): Promise<unknown[]> {
  return exchange(deps, url, headers, body, o, async (res) => {
    const text = (await readBounded(res, JSON_MAX, true)).toString('utf8');
    const events: unknown[] = [];
    for (const block of text.replace(/\r\n?/g, '\n').split('\n\n')) {
      const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
      if (!data) continue;
      let ev: unknown;
      try { ev = JSON.parse(data); } catch { throw new ProviderError(502, `${o.provider} streamed an event that is not JSON`); }
      if ((ev as { type?: unknown } | null)?.type === 'error') {
        const detail = redact(providerMessage(ev), o.secrets).slice(0, DETAIL_MAX);
        throw new ProviderError(502, redact(`${o.provider} failed while streaming${detail ? `: ${detail}` : ''}`, o.secrets));
      }
      events.push(ev);
    }
    return events;
  });
}

/** Sends the POST under the deadline and hands an OK response to `read`; maps every failure as the header says. */
async function exchange<T>(deps: { fetch: typeof fetch }, url: string, headers: Record<string, string>, body: unknown, o: LlmPostOptions, read: (res: Response) => Promise<T>): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), o.deadlineMs);
  const signal = AbortSignal.any([o.signal, deadline.signal]);
  // Any failure while sending or reading: the caller's abort as is, our deadline as a 504, the rest as unreachable.
  const failed = (e: unknown): unknown => {
    if (e instanceof ProviderError) return e;
    if (o.signal.aborted) return o.signal.reason ?? e;
    if (deadline.signal.aborted) return new ProviderError(504, `${o.provider} did not answer within ${Math.round(o.deadlineMs / 1000)} s`);
    return new ProviderError(502, `${o.provider} could not be reached`);
  };
  try {
    let res: Response;
    try {
      res = await deps.fetch(url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
    } catch (e) { throw failed(e); }
    if (!res.ok) {
      let text = '';
      try { text = (await readBounded(res, ERROR_BODY_MAX, false)).toString('utf8'); } catch (e) { if (o.signal.aborted || deadline.signal.aborted) throw failed(e); }
      throw errorFor(res, text, o);
    }
    try { return await read(res); } catch (e) {
      if (e instanceof TooLarge) throw new ProviderError(502, `${o.provider} answered more than 16 MB`);
      throw failed(e);
    }
  } finally { clearTimeout(timer); }
}

function errorFor(res: Response, text: string, o: LlmPostOptions): ProviderError {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  const detail = redact(providerMessage(parsed), o.secrets).slice(0, DETAIL_MAX);
  const message = redact(`${o.provider} answered ${res.status}${detail ? `: ${detail}` : ''}`, o.secrets);
  if (res.status === 429) return new ProviderError(429, message, 429, 'rateLimited', false, retryAfter(res.headers.get('retry-after'), parsed));
  if (res.status === 401 || res.status === 403) return new ProviderError(401, message, res.status, classifyRefusal(o.provider, res.status, text), PERMISSION_WORDS.test(text));
  return new ProviderError(502, message, res.status);
}

/** The provider's own error `message` (Gemini, Anthropic, OpenAI: `error.message`; else a top-level `message`), or ''. */
function providerMessage(j: unknown): string {
  if (typeof j !== 'object' || j === null) return '';
  const { error, message } = j as { error?: unknown; message?: unknown };
  if (typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string') return (error as { message: string }).message;
  return typeof message === 'string' ? message : '';
}

/**
 * Seconds to wait: the `retry-after` header (seconds, decimals allowed, or an HTTP date; at least 1 from a date), else Gemini's `google.rpc.RetryInfo`
 * (`error.details[].retryDelay`, e.g. "12.5s"), rounded up.
 */
function retryAfter(header: string | null, body: unknown): number | undefined {
  if (header) {
    const h = header.trim();
    if (/^\d+(\.\d+)?$/.test(h)) return Math.ceil(Number(h));
    if (/[A-Za-z]/.test(h)) {
      const at = Date.parse(h);
      if (!Number.isNaN(at)) return Math.max(1, Math.ceil((at - Date.now()) / 1000));
    }
  }
  const details = (body as { error?: { details?: unknown } } | undefined)?.error?.details;
  if (Array.isArray(details)) {
    for (const d of details) {
      const delay = (d as { retryDelay?: unknown } | null)?.retryDelay;
      const m = typeof delay === 'string' ? /^(\d+(?:\.\d+)?)s$/.exec(delay) : null;
      if (m) return Math.ceil(Number(m[1]));
    }
  }
  return undefined;
}

class TooLarge extends Error {}

/** Reads the body up to `max` bytes: over the limit it throws `TooLarge` (strict) or truncates. */
async function readBounded(res: Response, max: number, strict: boolean): Promise<Buffer> {
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      if (strict) throw new TooLarge();
      chunks.push(Buffer.from(value.subarray(0, value.byteLength - (size - max))));
      break;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}
