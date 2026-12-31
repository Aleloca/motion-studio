import { ProviderError } from '../http.ts';
import { LLM_DEADLINE_MS, llmPost, llmPostSse } from './http.ts';
import { priceOf } from './prices.ts';
import { LlmPaidError, type LlmModule, type LlmPart, type LlmRequest, type LlmResult, type LlmSource, type LlmUsage, type LlmWebSearch } from './types.ts';

/**
 * Claude through the Messages API (design §3), with no SDK. Shapes checked 2026-12-29 on platform.claude.com/docs:
 * - `/api/messages/create` and the `claude-api` skill: `system` as text blocks, `image` and `document` blocks with a
 *   `base64` source, `output_config.format` `{ type: 'json_schema', schema }` (structured outputs) and
 *   `output_config.effort` (`low` | `medium` | `high` | …), `cache_control: { type: 'ephemeral' }` on a block.
 * - `/build-with-claude/refusals-and-fallback/server-side-fallback/{requests,responses,pricing}`: the beta
 *   `server-side-fallback-2026-07-01` takes `fallbacks: "default"` (the `"default"` form needs this beta). The top-level
 *   `model` names the model that produced the message; `fallback` blocks come before its content (in a stream, after the
 *   declined text), so only the text after the last one is the answer. The top-level `usage` is that model's attempt.
 * - `/build-with-claude/handling-stop-reasons`: `end_turn`, `max_tokens`, `stop_sequence`, `tool_use`, `pause_turn`,
 *   `refusal`, `model_context_window_exceeded`, `server_timeout`, `schema_enforcement_failed`.
 * - `/build-with-claude/streaming`: `message_start`, `content_block_start|delta|stop`, `message_delta` (its `usage` is
 *   cumulative), `message_stop`, `ping`, `error`.
 *
 * - `/agents-and-tools/tool-use/web-search-tool` and the server tools page (2026-12-30): tool `web_search_20260318` with
 *   `max_uses` and `user_location: { type: 'approximate', … }`; dynamic filtering (the default `allowed_callers`) runs
 *   searches through code execution, so the content can hold `server_tool_use` blocks of `code_execution`, their result
 *   blocks, and `web_search_tool_result` blocks with a `caller`. `pause_turn`: send the paused assistant content back
 *   unchanged in a new request. Searches billed: `usage.server_tool_use.web_search_requests`. Streaming: a tool's
 *   `input` comes as `input_json_delta` chunks, citations as `citations_delta`, result blocks whole in `content_block_start`.
 *   "Keep the container": a paused response's `container` (`{ id, … }`) goes back as `container: id` on the next round,
 *   or that round runs in a new code-execution container.
 * - `/build-with-claude/refusals-and-fallback/server-side-fallback/responses`, "Send the turn back" (2026-12-31): before
 *   the last `fallback` block, leave out `thinking`, `redacted_thinking`, `connector_text`, `tool_use`, and a
 *   `server_tool_use` with no result; keep the rest, the `fallback` blocks where they appeared, and all after the last one.
 *
 * Usage: `input_tokens` leaves out cache reads and cache writes, so `inputTokens` adds them back (types.ts: the whole
 * prompt). Thinking is inside `output_tokens` (`REASONING_ON_TOP.anthropic` is false), so `reasoningTokens` is 0.
 */
const MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
const VERSION = '2023-06-01';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/**
 * The models that take `fallbacks` (the beta's supported models, 2026-12-29). Claude Haiku 5.5 has no fallback model;
 * Claude Opus 4.8 and Claude Sonnet 5 are not listed for the beta, so they are called without it.
 */
const SERVER_FALLBACK = new Set(['claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);

/**
 * Above this `max_tokens` the call is streamed. The API documents no hard limit; the SDKs refuse a non-streaming call
 * whose `max_tokens` lets it run past 10 minutes ("streaming is required for operations that may take longer than 10
 * minutes", Go SDK page), estimating one hour for 128,000 tokens: 600 s × 128,000 / 3,600 s = 21,333 tokens.
 */
export const STREAM_ABOVE_MAX_TOKENS = 21_333;

const EPHEMERAL = { type: 'ephemeral' } as const;

const WEB_SEARCH_TOOL = 'web_search_20260318';
/** `pause_turn` continuations: at most 3, so 4 rounds (design §4, as Trion does). */
const MAX_ROUNDS = 4;

const webSearchTool = (t: LlmWebSearch): Record<string, unknown> => ({
  type: WEB_SEARCH_TOOL, name: 'web_search', max_uses: t.maxUses,
  ...(t.location ? { user_location: { type: 'approximate', ...t.location } } : {}),
});

const block = (p: LlmPart): Record<string, unknown> => {
  if (p.type === 'text') return { type: 'text', text: p.text };
  if (p.type === 'image') return { type: 'image', source: { type: 'base64', media_type: p.mediaType, data: p.bytes.toString('base64') } };
  return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: p.bytes.toString('base64') } };
};

/**
 * Structured outputs refuse an object schema that does not set `additionalProperties: false` (live check 2026-12-30:
 * "For 'object' type, 'additionalProperties' must be explicitly set to false"). A copy of the schema with that set on
 * every object that leaves it out; a value the client set is kept, and Anthropic judges it.
 */
export function closeObjects(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(closeObjects);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    // `properties`, `$defs` and `definitions` map names to schemas: close each value, never the map itself.
    if ((k === 'properties' || k === '$defs' || k === 'definitions' || k === 'patternProperties') && v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = Object.fromEntries(Object.entries(v).map(([n, sub]) => [n, closeObjects(sub)]));
    } else if (k === 'enum' || k === 'const' || k === 'default' || k === 'examples' || k === 'required') out[k] = v;
    else out[k] = closeObjects(v);
  }
  const s = schema as Record<string, unknown>;
  const isObject = s.type === 'object' || (Array.isArray(s.type) && s.type.includes('object')) || ('properties' in s && s.type === undefined);
  if (isObject && !('additionalProperties' in s)) out.additionalProperties = false;
  return out;
}

export function anthropicBody(req: LlmRequest): Record<string, unknown> {
  const price = priceOf('anthropic', req.model);
  const messages = req.messages.map((m) => ({ role: m.role, content: m.parts.map(block) }));
  if (req.cache) {
    // The conversation so far: the last block of the last message closes the cached prefix.
    const last = messages.at(-1)?.content.at(-1);
    if (last) last.cache_control = EPHEMERAL;
  }
  const outputConfig: Record<string, unknown> = {};
  if (req.schema) outputConfig.format = { type: 'json_schema', schema: closeObjects(req.schema) };
  // 'none' sends nothing: the model's default (thinking cannot be turned off on Claude Opus 5.5).
  if (req.reasoning && req.reasoning !== 'none' && (price?.accepts.reasoning ?? true)) outputConfig.effort = req.reasoning;
  return {
    model: req.model,
    max_tokens: req.maxOutputTokens,
    ...(req.system ? { system: [{ type: 'text', text: req.system, ...(req.cache ? { cache_control: EPHEMERAL } : {}) }] } : {}),
    messages,
    ...(req.temperature !== undefined && price?.accepts.temperature ? { temperature: req.temperature } : {}),
    ...(Object.keys(outputConfig).length ? { output_config: outputConfig } : {}),
    ...(req.tools?.length ? { tools: req.tools.map(webSearchTool) } : {}),
    ...(useFallback(req) ? { fallbacks: 'default' } : {}),
    ...(req.maxOutputTokens > STREAM_ABOVE_MAX_TOKENS ? { stream: true } : {}),
  };
}

const useFallback = (req: LlmRequest) => req.fallback && SERVER_FALLBACK.has(req.model);

function stopReason(raw: string): LlmResult['stopReason'] {
  if (raw === 'end_turn' || raw === 'stop_sequence') return 'end';
  // model_context_window_exceeded: the answer filled the context window, cut as with max_tokens.
  if (raw === 'max_tokens' || raw === 'model_context_window_exceeded') return 'max-tokens';
  if (raw === 'refusal') return 'refusal';
  return 'other';
}

interface AnthropicUsage {
  input_tokens?: unknown; output_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown; iterations?: unknown;
  server_tool_use?: { web_search_requests?: unknown };
}
interface AnthropicIteration extends AnthropicUsage { type?: unknown; model?: unknown }
interface AnthropicBlock { type?: unknown; text?: unknown; to?: { model?: unknown }; [k: string]: unknown }
interface AnthropicMessage { model?: unknown; content?: unknown; stop_reason?: unknown; usage?: AnthropicUsage; container?: unknown }

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function usageOf(u: AnthropicUsage | undefined): LlmUsage {
  const read = n(u?.cache_read_input_tokens);
  const write = n(u?.cache_creation_input_tokens);
  return { inputTokens: n(u?.input_tokens) + read + write, cachedInputTokens: read, cacheWriteTokens: write, outputTokens: n(u?.output_tokens), reasoningTokens: 0 };
}

/** After a fallback, only what follows the last `fallback` block is the answer. */
function answered(blocks: AnthropicBlock[]): AnthropicBlock[] {
  let from = 0;
  blocks.forEach((b, i) => { if (b?.type === 'fallback') from = i + 1; });
  return blocks.slice(from);
}

/** The id of a message's code-execution container (`{ id, expires_at }`, or the bare id), if any. */
function containerId(c: unknown): string | undefined {
  if (typeof c === 'string' && c) return c;
  const id = (c as { id?: unknown } | null | undefined)?.id;
  return typeof id === 'string' && id ? id : undefined;
}

const DROPPED_BEFORE_FALLBACK = new Set(['thinking', 'redacted_thinking', 'connector_text', 'tool_use']);

/** A round's content as the next round sends it back ("Send the turn back"; unchanged when no fallback ran). */
function sendBack(blocks: AnthropicBlock[]): AnthropicBlock[] {
  let last = -1;
  blocks.forEach((b, i) => { if (b?.type === 'fallback') last = i; });
  if (last < 0) return blocks;
  const withResult = new Set(blocks.map((b) => b?.tool_use_id).filter((id): id is string => typeof id === 'string'));
  return blocks.filter((b, i) => i >= last || b?.type === 'fallback'
    || !(DROPPED_BEFORE_FALLBACK.has(String(b?.type)) || (b?.type === 'server_tool_use' && !withResult.has(String(b.id)))));
}

export function readMessage(j: AnthropicMessage, requested: string): LlmResult {
  if (!Array.isArray(j.content)) throw new ProviderError(502, 'Anthropic answered without a message');
  const text = answered(j.content as AnthropicBlock[]).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text as string).join('');
  const model = typeof j.model === 'string' && j.model ? j.model : requested;
  const raw = typeof j.stop_reason === 'string' ? j.stop_reason : '';
  const result: LlmResult = { text, stopReason: stopReason(raw), providerStopReason: raw, model, usage: usageOf(j.usage) };
  const others = otherAttempts(j.usage, requested);
  if (others.length) result.otherAttempts = others;
  return result;
}

/**
 * The attempts before the one that answered, from `usage.iterations` (server-side fallback pricing and responses pages,
 * 2026-12-31): each attempt is billed at its own model's prices, and the top-level `usage` is only the answering one's.
 * The iterations hold "a `message` entry for each model that declined, then `fallback_message`", and "an attempt that
 * runs server tools has more than one entry": so the answering attempt starts at the first `fallback_message` entry and
 * every entry from there on is its own (already in the top-level `usage`); the entries before it are the declined
 * attempts, each billed with its searches. With no `fallback_message` no fallback ran: every entry is the answering one's.
 */
function otherAttempts(u: AnthropicUsage | undefined, requested: string): { model: string; usage: LlmUsage }[] {
  const it = Array.isArray(u?.iterations) ? (u.iterations as (AnthropicIteration | null)[]) : [];
  const answering = it.findIndex((e) => e?.type === 'fallback_message');
  return it.slice(0, Math.max(0, answering)).filter((e): e is AnthropicIteration => typeof e === 'object' && e !== null)
    .map((e) => {
      const usage = usageOf(e);
      if (e.server_tool_use && typeof e.server_tool_use === 'object') usage.webSearches = n(e.server_tool_use.web_search_requests);
      return { model: typeof e.model === 'string' && e.model ? e.model : requested, usage };
    });
}

/** Builds the final message from the stream's events, as the non-streaming call would answer it. */
export function accumulate(events: unknown[]): AnthropicMessage {
  let msg: AnthropicMessage | undefined;
  const content: AnthropicBlock[] = [];
  let startUsage: Record<string, unknown> = {};
  let deltaUsage: Record<string, unknown> = {};
  // A tool's `input`, as the `input_json_delta` chunks of each block index have joined it so far.
  const json = new Map<number, string>();
  let stopped = false;
  for (const e of events as { type?: unknown; [k: string]: any }[]) {
    if (e?.type === 'message_start' && typeof e.message === 'object' && e.message) {
      msg = { model: e.message.model, stop_reason: e.message.stop_reason, ...(e.message.container ? { container: e.message.container } : {}) };
      startUsage = { ...(e.message.usage ?? {}) };
    } else if (e?.type === 'content_block_start' && Number.isInteger(e.index) && e.content_block) {
      content[e.index] = { ...e.content_block };
    } else if (e?.type === 'content_block_delta' && Number.isInteger(e.index) && content[e.index] && e.delta) {
      // Every block is rebuilt whole, as the non-streaming call answers it: a `pause_turn` round sends it back unchanged.
      const b = content[e.index]!;
      const d = e.delta;
      if (d.type === 'text_delta' && typeof d.text === 'string') b.text = String(b.text ?? '') + d.text;
      else if (d.type === 'thinking_delta' && typeof d.thinking === 'string') b.thinking = String(b.thinking ?? '') + d.thinking;
      else if (d.type === 'signature_delta' && typeof d.signature === 'string') b.signature = String(b.signature ?? '') + d.signature;
      else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') json.set(e.index, (json.get(e.index) ?? '') + d.partial_json);
      else if (d.type === 'citations_delta' && d.citation) b.citations = [...(Array.isArray(b.citations) ? b.citations : []), d.citation];
    } else if (e?.type === 'content_block_stop' && Number.isInteger(e.index) && content[e.index]) {
      const b = content[e.index]!;
      const raw = json.get(e.index);
      json.delete(e.index);
      if (raw !== undefined) {
        try { b.input = raw.trim() ? JSON.parse(raw) : {}; }
        catch { throw new ProviderError(502, 'Anthropic streamed a tool input that is not JSON'); }
      } else if ((b.type === 'server_tool_use' || b.type === 'tool_use') && b.input === undefined) b.input = {};
    } else if (e?.type === 'message_delta') {
      if (msg && e.delta && 'stop_reason' in e.delta) msg.stop_reason = e.delta.stop_reason;
      if (msg && e.delta?.container) msg.container = e.delta.container;
      // Cumulative counts: the latest value of each field wins.
      if (e.usage && typeof e.usage === 'object') deltaUsage = { ...deltaUsage, ...e.usage };
    } else if (e?.type === 'message_stop') stopped = true;
  }
  if (!msg || !stopped) throw new ProviderError(502, 'Anthropic ended the stream before the message was complete');
  const blocks = content.filter(Boolean);
  // After a fallback partway through, `message_start` named the declined model: the last fallback block names the new one.
  const handover = blocks.filter((b) => b.type === 'fallback').at(-1)?.to?.model;
  // `message_start` then holds the declined attempt's counts: the answering one's are only in the `message_delta` usage.
  const usage = blocks.some((b) => b.type === 'fallback') ? deltaUsage : { ...startUsage, ...deltaUsage };
  return { ...msg, model: typeof handover === 'string' && handover ? handover : msg.model, content: blocks, usage };
}

/**
 * The pages a search found, into `into` by URL (the first appearance wins): the entries of every `web_search_tool_result`
 * wherever it sits (one called from code execution included) and the `web_search_result_location` citations of text.
 * The cited text and the encrypted content are never taken.
 */
function collectSources(v: unknown, into: Map<string, LlmSource>): void {
  if (Array.isArray(v)) { for (const x of v) collectSources(x, into); return; }
  if (!v || typeof v !== 'object') return;
  const o = v as Record<string, unknown>;
  const add = (url: unknown, title: unknown, pageAge: unknown) => {
    if (typeof url !== 'string' || !url || into.has(url)) return;
    into.set(url, { url, ...(typeof title === 'string' ? { title } : {}), ...(typeof pageAge === 'string' ? { pageAge } : {}) });
  };
  if (o.type === 'web_search_tool_result') {
    // An error result has an object as `content`: nothing found.
    if (Array.isArray(o.content)) for (const r of o.content as Record<string, unknown>[]) if (r && typeof r === 'object') add(r.url, r.title, r.page_age);
    return;
  }
  if (o.type === 'web_search_result_location') { add(o.url, o.title, undefined); return; }
  for (const x of Object.values(o)) collectSources(x, into);
}

/**
 * A web search call (design §4): each `pause_turn` answer goes back unchanged as an assistant turn and the call goes on,
 * 4 rounds at most. Every round is a request of its own, billed and priced apart (a long-context tier applies to one
 * request's prompt, never to the rounds summed): the answer's `usage` is the last round's, and every earlier round, as
 * every round's declined attempts, joins `otherAttempts` at its own model. A round that fails after a billed one, a 4th
 * round still paused, the caller's abort after a billed round (its reason as `cause`) or any other error after one throws
 * `LlmPaidError` listing the same attempts; an abort before any billed round goes through as it is.
 */
async function searchRounds(body: Record<string, unknown>, requested: string, signal: AbortSignal, send: (body: Record<string, unknown>) => Promise<AnthropicMessage>): Promise<LlmResult> {
  const rounds: { result: LlmResult; blocks: AnthropicBlock[] }[] = [];
  const turns: { role: 'assistant'; content: AnthropicBlock[] }[] = [];
  let container: string | undefined;
  const paid = () => rounds.flatMap(({ result: r }) => [...(r.otherAttempts ?? []), { model: r.model, usage: r.usage }]);
  try {
    for (;;) {
      const j = await send({ ...body, messages: [...(body.messages as unknown[]), ...turns], ...(container ? { container } : {}) });
      const result = readMessage(j, requested);
      result.usage.webSearches = n(j.usage?.server_tool_use?.web_search_requests);
      const content = j.content as AnthropicBlock[];
      // The answer's sources, like its text, are what follows the last `fallback` block.
      rounds.push({ result, blocks: answered(content) });
      container = containerId(j.container) ?? container;
      if (result.providerStopReason !== 'pause_turn') break;
      if (rounds.length === MAX_ROUNDS) throw new LlmPaidError(502, `Anthropic was still searching after ${MAX_ROUNDS} rounds`, undefined, paid(), 'search-unfinished');
      turns.push({ role: 'assistant', content: sendBack(content) });
    }
  } catch (e) {
    if (e instanceof LlmPaidError || !rounds.length) throw e;
    // The caller's abort after a billed round: the route tells cancel from timeout by its own signals, the rounds are billed.
    if (signal.aborted) {
      const paidError = new LlmPaidError(502, 'Anthropic search interrupted', undefined, paid());
      paidError.cause = signal.reason ?? e;
      throw paidError;
    }
    // Anything else (no provider error): the rounds are billed all the same; its message may hold content, so it stays out.
    if (!(e instanceof ProviderError)) throw new LlmPaidError(502, 'Anthropic search failed', undefined, paid());
    throw new LlmPaidError(e.status, e.message, e.upstreamStatus, paid(), undefined, e.retryAfterSec);
  }
  const last = rounds.at(-1)!.result;
  const attempts = paid();
  // The last attempt is the last round's answer: the rest are billed apart, each at its own model's prices.
  attempts.pop();
  const sources = new Map<string, LlmSource>();
  for (const { blocks } of rounds) collectSources(blocks, sources);
  return {
    text: rounds.map((r) => r.result.text).join(''), stopReason: last.stopReason, providerStopReason: last.providerStopReason,
    model: last.model, usage: last.usage, ...(attempts.length ? { otherAttempts: attempts } : {}), sources: [...sources.values()],
  };
}

export function makeAnthropic(deps: { fetch: typeof fetch; deadlineMs?: number }): LlmModule {
  return {
    async call(req, key, signal) {
      const body = anthropicBody(req);
      const headers: Record<string, string> = { 'x-api-key': key, 'anthropic-version': VERSION };
      if (useFallback(req)) headers['anthropic-beta'] = FALLBACK_BETA;
      // Each request's own deadline (Anthropic takes no audio, so 300 s); the caller's signal is the cut over every round.
      const o = { provider: 'Anthropic' as const, secrets: [key], signal, deadlineMs: deps.deadlineMs ?? LLM_DEADLINE_MS };
      const send = async (b: Record<string, unknown>): Promise<AnthropicMessage> => {
        const j = b.stream ? accumulate(await llmPostSse(deps, MESSAGES_URL, headers, b, o)) : await llmPost(deps, MESSAGES_URL, headers, b, o);
        if (typeof j !== 'object' || j === null) throw new ProviderError(502, 'Anthropic answered something that is not an object');
        return j as AnthropicMessage;
      };
      if (req.tools?.length) return searchRounds(body, req.model, signal, send);
      return readMessage(await send(body), req.model);
    },
  };
}

export const anthropic: LlmModule = makeAnthropic({ fetch: (input, init) => fetch(input, init) });
