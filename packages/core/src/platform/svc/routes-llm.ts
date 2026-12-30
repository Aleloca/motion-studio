import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ProviderError } from '../../providers/http.ts';
import { LLM_AUDIO_DEADLINE_MS, LLM_DEADLINE_MS } from '../../providers/llm/http.ts';
import { costOf, estimateUsd, priceOf, pricedModels, type ModelPrice } from '../../providers/llm/prices.ts';
import { LlmPaidError, type LlmModule, type LlmPart, type LlmProvider, type LlmRequest, type LlmResult, type LlmSource, type LlmUsage, type LlmWebSearch } from '../../providers/llm/types.ts';
import { schemaProblem, validateAgainst, type SchemaMismatch } from '../../providers/llm/validate.ts';
import type { LookupFn, Transport } from '../../providers/safe-fetch.ts';
import { safeDownload } from '../../providers/safe-url.ts';
import { auditActorOf } from '../audit.ts';
import type { Budgets } from '../budgets.ts';
import { createRateLimit, PlatformError } from '../guards.ts';
import { clientActor } from './clients.ts';
import { SvcError, SVC_MESSAGES, toSvcError } from './errors.ts';
import { registerSvcRoute, type SvcContext } from './facade.ts';
import type { LlmCalls } from './llm-calls.ts';

const MB = 1024 * 1024;

/** The `/llm` limits that can change without a release (design §5). */
export interface LlmLimits {
  /** Requests a minute, per client. */
  rpm: number;
  /** Calls in flight per client; the next one is a 429 at once (no queue). */
  perClient: number;
  /** Calls in flight on the whole server. */
  server: number;
  /** The body limit. The route's own is fixed when this module loads (`LLM_LIMITS.bodyBytes`): this one is informative. */
  bodyBytes: number;
  /** One deadline for the whole call: downloads, the provider (every round) and a schema retry. */
  deadlineMs: number;
  /** The same for a call with an audio part. */
  audioDeadlineMs: number;
}

export const LLM_LIMITS: LlmLimits = { rpm: 600, perClient: 12, server: 16, bodyBytes: 32 * MB, deadlineMs: LLM_DEADLINE_MS, audioDeadlineMs: LLM_AUDIO_DEADLINE_MS };
/** Fixed limits of one call (design §5). */
const MAX_ATTACHMENTS = 20;
const PICTURE_MAX = 10 * MB;
const PDF_MAX = 20 * MB;
const AUDIO_MAX = 20 * MB;
const ATTACHMENTS_MAX = 20 * MB;
/** Web search: the searches allowed when the client gives no `maxUses`, and those the budget estimate counts on OpenAI (no per-call limit there). */
const MAX_USES_DEFAULT = 5;
const OPENAI_SEARCHES_ESTIMATE = 10;
/** Rounds of an Anthropic search call (a `pause_turn` is resent up to 3 times): each may re-read the results. */
const ANTHROPIC_SEARCH_ROUNDS = 4;
const TEXT_MAX = 1_000_000;

/** `SVC_LLM_RPM`, `SVC_LLM_CONCURRENT`, `SVC_LLM_SERVER_CONCURRENT`, `SVC_LLM_AUDIO_DEADLINE_MS` (positive integers), else the defaults. */
export function llmLimitsFromEnv(env: Record<string, string | undefined>): LlmLimits {
  const int = (v: string | undefined, d: number) => (v !== undefined && /^\d+$/.test(v.trim()) && Number(v) > 0 ? Number(v) : d);
  return { ...LLM_LIMITS, rpm: int(env.SVC_LLM_RPM, LLM_LIMITS.rpm), perClient: int(env.SVC_LLM_CONCURRENT, LLM_LIMITS.perClient), server: int(env.SVC_LLM_SERVER_CONCURRENT, LLM_LIMITS.server), audioDeadlineMs: int(env.SVC_LLM_AUDIO_DEADLINE_MS, LLM_LIMITS.audioDeadlineMs) };
}

/** What `/llm` works with (`SvcContext.llm`). It calls the provider modules itself: no inner MCP call, no job. */
export interface SvcLlmDeps {
  /** The workspace's provider key, or null. */
  keyOf(ws: string, p: LlmProvider): Promise<string | null>;
  budgets: Pick<Budgets, 'check' | 'recordLlm'>;
  calls: LlmCalls;
  modules: Record<LlmProvider, LlmModule>;
  /** The fetch of the downloads of `url` parts (behind the safe fetch's checks). */
  fetch: typeof fetch;
  /** The safe fetch's seams for those downloads (tests); absent, the real network. */
  download?: { transport?: Transport; lookup?: LookupFn };
  limits: LlmLimits;
  /** The clock of the per-minute limit and of `at`. */
  now: () => number;
  /** The service API's sanitized error log (class, code, frames; never a message): bookkeeping failures go there. */
  logError: (err: unknown) => void;
}

// ── Body ────────────────────────────────────────────────────────────────────────────────────────────────────────────
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;
type ImageType = typeof IMAGE_TYPES[number];
const AUDIO_TYPES = ['audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/aac', 'audio/flac', 'audio/mp4'];
/** A media type without its parameters (`audio/webm;codecs=opus` → `audio/webm`), trimmed and lowercased; null when it is not an audio type the route takes. */
function audioType(raw: string): string | null {
  const t = raw.split(';')[0]!.trim().toLowerCase();
  return AUDIO_TYPES.includes(t) ? t : null;
}
const url = z.string().min(1).max(2048);
const audioMediaType = z.string().max(100);
const part = z.union([
  z.object({ type: z.literal('text'), text: z.string() }).strict(),
  z.object({ type: z.literal('image'), url }).strict(),
  z.object({ type: z.literal('image'), data: z.string(), mediaType: z.enum(IMAGE_TYPES) }).strict(),
  z.object({ type: z.literal('pdf'), url }).strict(),
  z.object({ type: z.literal('pdf'), data: z.string() }).strict(),
  z.object({ type: z.literal('audio'), data: z.string(), mediaType: audioMediaType }).strict(),
  z.object({ type: z.literal('audio'), url, mediaType: audioMediaType.optional() }).strict(),
]);
const place = z.string().min(1).max(100);
const webSearch = z.object({
  type: z.literal('web_search'),
  maxUses: z.number().int().min(1).max(20).optional().describe(`1 to 20 searches; default ${MAX_USES_DEFAULT}. Anthropic only (OpenAI has no such limit).`),
  location: z.object({
    country: z.string().regex(/^[A-Za-z]{2}$/).optional().describe('ISO 3166-1 alpha-2.'),
    city: place.optional(), region: place.optional(), timezone: place.optional().describe('An IANA id.'),
  }).strict().optional().describe("The provider's approximate user location."),
}).strict();
const tags = z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/))
  .refine((t) => Object.keys(t).length <= 4, 'at most 4 tags');
export const llmBody = z.object({
  provider: z.enum(['gemini', 'anthropic', 'openai']).describe('openai: the Responses API, text only.'),
  model: z.string().min(1).max(128).describe('The exact provider id; it must be in the price list.'),
  system: z.string().optional(),
  messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.union([z.string(), z.array(part).min(1)]) }).strict()).min(1).max(200)
    .refine((m) => m[m.length - 1]?.role === 'user', 'the last message must be from the user')
    .describe('1 to 200 messages, alternating as the provider requires, the last one from the user. In all: 1,000,000 text characters, 20 pictures, PDFs and audio parts (base64 `data` without a `data:` prefix, or an https `url`), each picture at most 10 MB, each PDF and each audio part 20 MB decoded, 20 MB together. Audio (Gemini only): `mediaType` audio/webm, audio/ogg, audio/mpeg, audio/mp3, audio/wav, audio/aac, audio/flac or audio/mp4, parameters such as `;codecs=opus` dropped; by `url` the type, when not given, is the response\'s. OpenAI takes text only.'),
  schema: z.record(z.string(), z.unknown()).optional().describe('JSON Schema (2020-12) of the answer, an object at the root. The order of `properties` is kept.'),
  schemaName: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional().describe("Default 'answer'."),
  maxOutputTokens: z.number().int().min(1).max(64_000).optional().describe("Default: the model's entry in the price list."),
  temperature: z.number().min(0).max(2).optional().describe('Passed when the model accepts it.'),
  schemaValidation: z.enum(['retry', 'none']).optional().describe("Default 'retry': a mismatch is tried once more (both charged), a second one is a 502. 'none': 200 with `schemaErrors`."),
  reasoning: z.enum(['none', 'low', 'medium', 'high']).optional().describe("Omitted: the provider's default."),
  cache: z.boolean().optional().describe('Anthropic prompt caching. Default false.'),
  fallback: z.boolean().optional().describe("Anthropic's server-side fallback on overload. Default true."),
  tools: z.array(webSearch).max(1).optional().describe('At most one: the provider\'s web search, on anthropic and openai only (400 tool-not-supported on gemini or with `schema`). The answer then has `sources` and `usage.webSearches`.'),
  tags: tags.optional().describe('At most 4; key [a-z][a-z0-9_]{0,31}, value [A-Za-z0-9_.:-]{1,64}. Echoed, and grouped by in /usage.'),
}).strict();
type LlmBody = z.infer<typeof llmBody>;
type BodyPart = z.infer<typeof part>;

const usageOut = z.object({
  inputTokens: z.number(), outputTokens: z.number(), cachedInputTokens: z.number(), reasoningTokens: z.number(),
  inputByModality: z.object({ text: z.number(), image: z.number(), audio: z.number(), document: z.number() }).partial().optional(),
  webSearches: z.number().optional().describe('The searches billed; only with web search.'),
});
const answerOut = z.object({
  text: z.string(), json: z.unknown().optional(),
  schemaErrors: z.array(z.object({ path: z.string(), rule: z.string() })).optional(),
  stopReason: z.enum(['end', 'max-tokens', 'refusal', 'other']), providerStopReason: z.string(),
  provider: z.enum(['gemini', 'anthropic', 'openai']), model: z.string().describe('The model that answered, as the provider reports it.'),
  sources: z.array(z.object({ url: z.string(), title: z.string().optional(), pageAge: z.string().optional() })).optional()
    .describe('Only with web search: the pages found, deduplicated by URL, in order of first appearance.'),
  usage: usageOut, costUsd: z.number(), tags: z.record(z.string(), z.string()), callId: z.string(), durationMs: z.number(),
});

// ── State (per façade: the limits are the app's own) ────────────────────────────────────────────────────────────────
interface LlmState { rpm: ReturnType<typeof createRateLimit>; byClient: Map<string, number>; server: number }
const states = new WeakMap<SvcLlmDeps, LlmState>();
function stateOf(d: SvcLlmDeps): LlmState {
  let s = states.get(d);
  if (!s) { s = { rpm: createRateLimit(d.now), byClient: new Map(), server: 0 }; states.set(d, s); }
  return s;
}

const bad = (message: string) => new SvcError(400, 'invalid-request', message);
const partNotSupported = (message: string) => new SvcError(400, 'part-not-supported', message);
const toolNotSupported = (message: string) => new SvcError(400, 'tool-not-supported', message);
const ownLimit = (message: string, retryAfterSec?: number) => new SvcError(429, 'rate-limited', `Motion Studio's own limit: ${message}`, retryAfterSec !== undefined ? { retryAfter: retryAfterSec } : undefined, retryAfterSec);
/** Why the call's signal fired. */
class Cancelled extends Error { override name = 'Cancelled'; }
class TimedOut extends Error { override name = 'TimedOut'; }

async function handle(ctx: SvcContext, req: FastifyRequest, reply: FastifyReply): Promise<{ status: number; body: unknown }> {
  const llm = ctx.llm;
  if (!llm) throw new SvcError(500, 'internal', SVC_MESSAGES.internal);
  const { limits } = llm;
  const st = stateOf(llm);
  const clientId = ctx.client.id;
  try { st.rpm(clientId, limits.rpm, 60_000); } catch (e) {
    throw ownLimit(`at most ${limits.rpm} /llm requests a minute.`, e instanceof PlatformError ? e.retryAfterSec : undefined);
  }
  const mine = st.byClient.get(clientId) ?? 0;
  if (mine >= limits.perClient) throw ownLimit(`at most ${limits.perClient} /llm calls in flight per client.`);
  if (st.server >= limits.server) throw ownLimit('the server has too many /llm calls in flight: retry shortly.');
  st.byClient.set(clientId, mine + 1);
  st.server++;
  try {
    return await run(ctx, llm, req.body as LlmBody, reply);
  } finally {
    const left = (st.byClient.get(clientId) ?? 1) - 1;
    if (left > 0) st.byClient.set(clientId, left); else st.byClient.delete(clientId);
    st.server--;
  }
}

async function run(ctx: SvcContext, llm: SvcLlmDeps, body: LlmBody, reply: FastifyReply): Promise<{ status: number; body: unknown }> {
  const started = performance.now();
  const ws = ctx.client.workspaceId;
  const price = priceOf(body.provider, body.model);
  if (!price) {
    const list = pricedModels(body.provider);
    throw new SvcError(400, 'model-not-priced', list.length
      ? `The model is not in the price list. Priced ${body.provider} models: ${list.join(', ')}.`
      : `No ${body.provider} model is priced yet.`);
  }
  const provider = body.provider;
  if (body.schema && body.schema.type !== 'object') throw bad('schema: the root must be an object schema (type "object").');
  const problem = body.schema ? schemaProblem(body.schema) : null;
  if (problem !== null) throw bad(`schema${problem.startsWith('/') ? '' : ': '}${problem}.`);
  const counted = countParts(body, price);
  // Web search (at most one tool, checked by the body schema): a provider that has none, or a schema, is refused.
  const search: LlmWebSearch | undefined = body.tools?.[0] && {
    type: 'web_search', maxUses: body.tools[0].maxUses ?? MAX_USES_DEFAULT,
    ...(body.tools[0].location ? { location: { ...body.tools[0].location, ...(body.tools[0].location.country ? { country: body.tools[0].location.country.toUpperCase() } : {}) } } : {}),
  };
  if (search && !price.accepts.webSearch) throw toolNotSupported(`tools.0: ${provider} has no web search here.`);
  if (search && body.schema) throw toolNotSupported('tools.0: web search does not go with a schema: ask for JSON in the prompt and parse the text.');
  const deadlineMs = counted.audio ? llm.limits.audioDeadlineMs : llm.limits.deadlineMs;
  const key = await llm.keyOf(ws, provider);
  if (!key) throw new SvcError(409, 'provider-not-configured', `The workspace has no ${provider} key: an admin of the workspace adds it in its settings.`);

  // One signal for the whole call: the client going away, or the deadline (downloads, the provider, a schema retry).
  const closed = new AbortController();
  const onClose = () => { if (!reply.raw.writableEnded) closed.abort(new Cancelled()); };
  reply.raw.on('close', onClose);
  if (reply.raw.destroyed) onClose(); // gone before the listener was there
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new TimedOut()), deadlineMs);
  const signal = AbortSignal.any([closed.signal, deadline.signal]);
  const failure = (e: unknown): { status: string; error: unknown } => {
    if (closed.signal.aborted) return { status: 'cancelled', error: new SvcError(499, 'cancelled', 'The client closed the request.') };
    if (deadline.signal.aborted) return { status: 'timeout', error: new SvcError(504, 'timeout', `The call took over ${Math.round(deadlineMs / 1000)} s.`) };
    const s = toSvcError(e);
    // Why a paid call stopped (`search-unfinished`): at the top of `error`, next to `code`, as the other extras.
    if (e instanceof LlmPaidError && e.reason !== undefined) return { status: s.code, error: new SvcError(s.status, s.code, s.message, { ...s.extra, reason: e.reason }, s.retryAfterSec) };
    // An unexpected error goes to the façade as it is: its sanitized log writes the class and the frames, never the message.
    return { status: s.code, error: s.code === 'internal' ? e : s };
  };
  try {
    let messages: LlmRequest['messages'];
    try { messages = await readMessages(body, llm, signal); } catch (e) { throw e instanceof SvcError ? e : failure(e).error; }
    const maxOutputTokens = body.maxOutputTokens ?? price.defaultMaxOutput;
    const retry = body.schema !== undefined && (body.schemaValidation ?? 'retry') === 'retry';
    const callId = `l_${randomBytes(16).toString('base64url')}`;
    // An upper bound: a retry may double the call; an Anthropic search may take 4 rounds, each re-reading the results, and up
    // to `maxUses` searches; an OpenAI search has no limit, 10 are counted. (A schema, hence a retry, never goes with a search.)
    const tokens = estimateUsd(price, counted.textChars, counted.attachments, maxOutputTokens) * (search && provider === 'anthropic' ? ANTHROPIC_SEARCH_ROUNDS : 1);
    const searches = !search ? 0 : provider === 'anthropic' ? search.maxUses : OPENAI_SEARCHES_ESTIMATE;
    const estimate = (tokens + estimateUsd(price, 0, 0, 0, searches)) * (retry ? 2 : 1);
    const gate = llm.budgets.check(ws, provider, estimate, { jobId: callId });
    // The gate's own text is in the server's language; the API's is English.
    if (!gate.ok) throw new SvcError(409, 'budget-exceeded', `The workspace's monthly budget does not allow this call (estimated at most $${estimate.toFixed(4)}): an admin of the workspace can raise the cap.`);
    try {
      const request: LlmRequest = {
        model: body.model, ...(body.system !== undefined ? { system: body.system } : {}), messages,
        ...(body.schema ? { schema: body.schema } : {}), schemaName: body.schemaName ?? 'answer', maxOutputTokens,
        ...(body.temperature !== undefined && price.accepts.temperature ? { temperature: body.temperature } : {}),
        ...(body.reasoning !== undefined && price.accepts.reasoning ? { reasoning: body.reasoning } : {}),
        cache: body.cache ?? false, fallback: body.fallback ?? true,
        ...(search ? { tools: [search] } : {}),
      };
      const tally = new Tally(provider, body.model, price);
      let status = 'ok';
      try {
        const attempt = async (): Promise<LlmResult> => {
          if (signal.aborted) throw signal.reason;
          let r: LlmResult;
          try { r = await llm.modules[provider].call(request, key, signal); } catch (e) {
            // Rounds the provider billed before the call failed are charged all the same.
            if (e instanceof LlmPaidError) tally.addPaid(e.paid);
            throw e;
          }
          tally.add(r);
          return r;
        };
        let res = await attempt();
        let checked = body.schema ? checkAnswer(body.schema, res.text) : null;
        // Only a finished answer is tried again: a cut one (max-tokens), a refusal or another stop is the client's to judge.
        // A schema the validator could not use (`broken`) is not the model's fault: no retry, the answer goes back as it is.
        if (checked?.errors.length && !checked.broken && retry && res.stopReason === 'end') {
          res = await attempt();
          checked = checkAnswer(body.schema!, res.text);
          if (checked.errors.length && !checked.broken && res.stopReason === 'end') {
            throw new SvcError(502, 'provider-error', 'The answer did not match the schema, twice.', { schemaErrors: checked.errors });
          }
        }
        status = tally.okStatus(res);
        return {
          status: 200,
          body: {
            text: res.text,
            ...(checked && checked.json !== undefined ? { json: checked.json } : {}),
            ...(checked?.errors.length ? { schemaErrors: checked.errors } : {}),
            stopReason: res.stopReason, providerStopReason: res.providerStopReason, provider, model: res.model,
            ...(search ? { sources: tally.sources ?? [] } : {}),
            usage: tally.usageOut(search !== undefined), costUsd: tally.cost(), tags: body.tags ?? {}, callId, durationMs: Math.round(performance.now() - started),
          },
        };
      } catch (e) {
        const f = failure(e);
        status = f.status;
        throw f.error;
      } finally {
        // A paid answer is never lost to bookkeeping: a failure here is logged (sanitized) and the answer still goes back.
        if (tally.billed) {
          try { llm.budgets.recordLlm(ws, { provider, model: tally.model, costUsd: tally.cost(), callId, actorId: `client:${ctx.client.id}`, actor: auditActorOf(clientActor(ctx.client)) }); } catch (err) { llm.logError(err); }
        }
        const u = tally.usage;
        try {
          llm.calls.add({
            id: callId, clientId: ctx.client.id, workspaceId: ws, provider, model: tally.model,
            inputTokens: u.inputTokens, cachedInputTokens: u.cachedInputTokens, outputTokens: u.outputTokens, costUsd: tally.cost(),
            tags: body.tags ?? {}, status, durationMs: Math.round(performance.now() - started), at: llm.now(),
            webSearches: u.webSearches ?? 0,
          });
        } catch (err) { llm.logError(err); }
      }
    } finally {
      gate.release?.();
    }
  } finally {
    clearTimeout(timer);
    reply.raw.off('close', onClose);
  }
}

/**
 * The text characters and the attachments of the body, and whether one is audio, checked against the limits and what the
 * model accepts (a part it does not take is a `part-not-supported`).
 */
function countParts(body: LlmBody, price: ModelPrice): { textChars: number; attachments: number; audio: boolean } {
  let textChars = body.system?.length ?? 0;
  let attachments = 0;
  let audio = false;
  body.messages.forEach((m, i) => {
    if (typeof m.content === 'string') { textChars += m.content.length; return; }
    m.content.forEach((p, j) => {
      if (p.type === 'text') { textChars += p.text.length; return; }
      attachments++;
      const at = `messages.${i}.content.${j}`;
      if (p.type === 'image' && !price.accepts.images) throw partNotSupported(`${at}: this model takes no pictures.`);
      if (p.type === 'pdf' && !price.accepts.pdf) throw partNotSupported(`${at}: this model takes no PDF.`);
      if (p.type === 'audio') {
        if (!price.accepts.audio) throw partNotSupported(`${at}: this model takes no audio.`);
        if (p.mediaType !== undefined && !audioType(p.mediaType)) throw bad(`${at}.mediaType: one of ${AUDIO_TYPES.join(', ')} (parameters such as ;codecs= are dropped).`);
        audio = true;
      }
    });
  });
  if (textChars > TEXT_MAX) throw bad(`messages: at most ${TEXT_MAX.toLocaleString('en')} text characters in all, the system text included.`);
  if (attachments > MAX_ATTACHMENTS) throw bad(`messages: at most ${MAX_ATTACHMENTS} pictures, PDFs and audio parts in all.`);
  return { textChars, attachments, audio };
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const decodedSize = (b64: string) => (b64.length / 4) * 3 - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);

/** The messages as the modules take them: base64 decoded, `url` parts downloaded into memory (never to disk). */
async function readMessages(body: LlmBody, llm: SvcLlmDeps, signal: AbortSignal): Promise<LlmRequest['messages']> {
  let total = 0;
  const out: LlmRequest['messages'] = [];
  for (const [i, m] of body.messages.entries()) {
    const content: BodyPart[] = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    const parts: LlmPart[] = [];
    for (const [j, p] of content.entries()) {
      const at = `messages.${i}.content.${j}`;
      if (p.type === 'text') { parts.push({ type: 'text', text: p.text }); continue; }
      const max = p.type === 'image' ? PICTURE_MAX : p.type === 'pdf' ? PDF_MAX : AUDIO_MAX;
      const what = p.type === 'image' ? 'a picture' : p.type === 'pdf' ? 'a PDF' : 'an audio part';
      const tooBig = () => bad(`${at}: ${what} is at most ${max / MB} MB, and the pictures, PDFs and audio ${ATTACHMENTS_MAX / MB} MB together (decoded).`);
      let bytes: Buffer;
      let mediaType: ImageType | null = null;
      // Checked by countParts when given.
      let audio: string | null = p.type === 'audio' && p.mediaType !== undefined ? audioType(p.mediaType) : null;
      if ('data' in p) {
        if (!BASE64.test(p.data) || p.data.length % 4 !== 0) throw bad(`${at}.data: not base64 (send the bare base64 text, with no data: prefix).`);
        const size = decodedSize(p.data);
        if (size > max || total + size > ATTACHMENTS_MAX) throw tooBig();
        if (size === 0) throw bad(`${at}.data: empty.`);
        bytes = Buffer.from(p.data, 'base64');
        if (p.type === 'image') mediaType = p.mediaType;
      } else {
        const got = await download(llm, p.url, Math.min(max, ATTACHMENTS_MAX - total), signal, at, tooBig);
        bytes = got.bytes;
        if (p.type === 'image') {
          const type = got.contentType.split(';')[0]!.trim().toLowerCase();
          if (!(IMAGE_TYPES as readonly string[]).includes(type)) throw bad(`${at}.url: not a JPEG, PNG, WebP or GIF picture.`);
          mediaType = type as ImageType;
        }
        if (p.type === 'audio' && !audio) {
          audio = audioType(got.contentType);
          if (!audio) throw bad(`${at}.url: not an audio file of a known type (give its mediaType: ${AUDIO_TYPES.join(', ')}).`);
        }
      }
      if (p.type === 'pdf' && bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw bad(`${at}: not a PDF.`);
      total += bytes.length;
      parts.push(p.type === 'image' ? { type: 'image', bytes, mediaType: mediaType! } : p.type === 'pdf' ? { type: 'pdf', bytes } : { type: 'audio', bytes, mediaType: audio! });
    }
    out.push({ role: m.role, parts });
  }
  return out;
}

async function download(llm: SvcLlmDeps, raw: string, maxBytes: number, signal: AbortSignal, at: string, tooBig: () => SvcError): Promise<{ bytes: Buffer; contentType: string }> {
  try {
    return await safeDownload({ fetch: llm.fetch, ...llm.download }, raw, { signal }, { provider: 'download', secrets: [], maxBytes });
  } catch (e) {
    if (signal.aborted) throw e;
    if (e instanceof ProviderError && e.status === 413) throw tooBig();
    // The reason stays here: the safe fetch's text may name the address.
    throw bad(`${at}.url: the file could not be fetched (https on a public address only, answering 200 within the size limit).`);
  }
}

/**
 * The answer parsed and checked. Never throws: a schema the validator cannot use (the pre-check missed it) gives
 * `[{ path: '', rule: 'schema' }]` with `broken`, which is never retried.
 */
export function checkAnswer(schema: Record<string, unknown>, text: string): { json?: unknown; errors: SchemaMismatch[]; broken?: true } {
  let json: unknown;
  try { json = JSON.parse(text); } catch { return { errors: [{ path: '', rule: 'json' }] }; }
  try { return { json, errors: validateAgainst(schema, json) }; } catch { return { json, errors: [{ path: '', rule: 'schema' }], broken: true }; }
}

const ZERO: LlmUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };

/**
 * What a call cost and used over its attempts (a schema retry, an Anthropic fallback's declined attempts, the paid rounds of a
 * failed search): each at its own model's prices, or the requested model's when the provider reports one that is not priced.
 */
class Tally {
  usage: LlmUsage = { ...ZERO };
  /** Something was billed (an answer, or the paid rounds of a failed call). */
  billed = false;
  /** The model of the last billed attempt (the requested one until there is one). */
  model: string;
  /** The sources of the last answer (web search). */
  sources: LlmSource[] | undefined;
  private usd = 0;
  private unpriced = false;

  constructor(private readonly provider: LlmProvider, private readonly requested: string, private readonly price: ModelPrice) { this.model = requested; }

  add(r: LlmResult): void {
    this.charge([...(r.otherAttempts ?? []), { model: r.model, usage: r.usage }]);
    if (r.sources) this.sources = r.sources;
  }

  /** The rounds a failed call was billed for (`LlmPaidError.paid`). */
  addPaid(paid: { model: string; usage: LlmUsage }[]): void {
    if (paid.length) this.charge(paid);
  }

  private charge(attempts: { model: string; usage: LlmUsage }[]): void {
    for (const a of attempts) {
      const own = priceOf(this.provider, a.model);
      if (!own && a.model !== this.requested) this.unpriced = true;
      this.usd += costOf(own ?? this.price, a.usage);
      const u = this.usage;
      u.inputTokens += a.usage.inputTokens; u.outputTokens += a.usage.outputTokens; u.cachedInputTokens += a.usage.cachedInputTokens;
      u.cacheWriteTokens += a.usage.cacheWriteTokens; u.reasoningTokens += a.usage.reasoningTokens;
      if (a.usage.webSearches) u.webSearches = (u.webSearches ?? 0) + a.usage.webSearches;
      if (a.usage.inputByModality) {
        const m = (u.inputByModality ??= {});
        for (const k of ['text', 'image', 'audio', 'document'] as const) if (a.usage.inputByModality[k] !== undefined) m[k] = (m[k] ?? 0) + a.usage.inputByModality[k];
      }
    }
    this.billed = true;
    this.model = attempts[attempts.length - 1]!.model;
  }

  cost(): number { return Math.round(this.usd * 1e6) / 1e6; }

  /** `ok-no-usage` when the answer reports no token, `ok-unpriced-fallback` when an unpriced model was charged at the requested one's prices. */
  okStatus(last: LlmResult): string {
    if (last.usage.inputTokens === 0 && last.usage.outputTokens === 0) return 'ok-no-usage';
    return this.unpriced ? 'ok-unpriced-fallback' : 'ok';
  }

  /** `webSearches` only for a call with web search. */
  usageOut(searched: boolean): z.infer<typeof usageOut> {
    const u = this.usage;
    return {
      inputTokens: u.inputTokens, outputTokens: u.outputTokens, cachedInputTokens: u.cachedInputTokens, reasoningTokens: u.reasoningTokens,
      ...(u.inputByModality ? { inputByModality: u.inputByModality } : {}), ...(searched ? { webSearches: u.webSearches ?? 0 } : {}),
    };
  }
}

registerSvcRoute({
  method: 'POST', path: '/llm', schema: llmBody, bodyLimit: LLM_LIMITS.bodyBytes, idempotency: false, ownRateLimit: true,
  openapi: {
    summary: 'Call a Gemini, Anthropic or OpenAI model',
    description: [
      "One synchronous call with the workspace's own provider key; the cost goes to the workspace's usage and budget (OpenAI's",
      'under the workspace\'s openai cap). Nothing of the request or the answer is kept. `Idempotency-Key` is refused: a retry is',
      'a new call, charged again. OpenAI (the Responses API) takes text only; audio is Gemini only. `tools: [{ type:',
      "'web_search' }]` runs the provider's own web search on Anthropic and OpenAI: the answer adds `sources` and",
      '`usage.webSearches`, and `costUsd` the search fees.',
      'Limits per client: 600 requests a minute and 12 calls in flight (the next one is a 429 at once), a 32 MB body, 300 s',
      '(600 s when a part is audio: wait at least 11 minutes for those).',
      'Refusals: 400 invalid-request (a field, a size, a count, or a `url` that cannot be fetched); 400 model-not-priced (the',
      'message lists the priced models of the provider); 400 tool-not-supported (web search on Gemini, or with `schema`); 400',
      'part-not-supported (a part the model does not take: audio on Anthropic or OpenAI, pictures or PDF on OpenAI); 409',
      'provider-not-configured (no key in the workspace); 409',
      "budget-exceeded; 429 rate-limited (Motion Studio's limit or the provider's, with Retry-After); 502 provider-error (the",
      'provider refused or failed, with providerStatus; or the answer mismatched the schema twice, with',
      "error.schemaErrors as paths and rules only; or a web search still unfinished after 4 rounds, with error.reason",
      "'search-unfinished'); 504 timeout; 413 when the body is over 32 MB. Rounds billed before a failure are charged, and the",
      'error carries no text and no sources. A schema with an invalid pattern',
      'or a $ref that does not resolve inside it is a 400 before any call.',
    ].join(' '),
    responses: { 200: { description: 'The answer, its usage and cost', schema: answerOut } },
  },
  handler: handle,
});
