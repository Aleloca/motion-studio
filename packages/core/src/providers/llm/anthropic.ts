import { ProviderError } from '../http.ts';
import { LLM_DEADLINE_MS, llmPost, llmPostSse } from './http.ts';
import { priceOf } from './prices.ts';
import type { LlmModule, LlmPart, LlmRequest, LlmResult, LlmUsage } from './types.ts';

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

interface AnthropicUsage { input_tokens?: unknown; output_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown; iterations?: unknown }
interface AnthropicIteration extends AnthropicUsage { type?: unknown; model?: unknown }
interface AnthropicBlock { type?: unknown; text?: unknown; to?: { model?: unknown } }
interface AnthropicMessage { model?: unknown; content?: unknown; stop_reason?: unknown; usage?: AnthropicUsage }

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function usageOf(u: AnthropicUsage | undefined): LlmUsage {
  const read = n(u?.cache_read_input_tokens);
  const write = n(u?.cache_creation_input_tokens);
  return { inputTokens: n(u?.input_tokens) + read + write, cachedInputTokens: read, cacheWriteTokens: write, outputTokens: n(u?.output_tokens), reasoningTokens: 0 };
}

export function readMessage(j: AnthropicMessage, requested: string): LlmResult {
  if (!Array.isArray(j.content)) throw new ProviderError(502, 'Anthropic answered without a message');
  const blocks = j.content as AnthropicBlock[];
  // After a fallback, only what follows the last `fallback` block is the answer.
  let from = 0;
  blocks.forEach((b, i) => { if (b?.type === 'fallback') from = i + 1; });
  const text = blocks.slice(from).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text as string).join('');
  const model = typeof j.model === 'string' && j.model ? j.model : requested;
  const raw = typeof j.stop_reason === 'string' ? j.stop_reason : '';
  const result: LlmResult = { text, stopReason: stopReason(raw), providerStopReason: raw, model, usage: usageOf(j.usage) };
  const others = otherAttempts(j.usage, requested);
  if (others.length) result.otherAttempts = others;
  return result;
}

/**
 * The attempts before the one that answered, from `usage.iterations` (server-side fallback pricing: each attempt is
 * billed at its own model's prices, the top-level `usage` is only the answering one's). The answering attempt is the last
 * `fallback_message` entry; with none, no fallback ran and there is nothing else to bill.
 */
function otherAttempts(u: AnthropicUsage | undefined, requested: string): { model: string; usage: LlmUsage }[] {
  const it = Array.isArray(u?.iterations) ? (u.iterations as (AnthropicIteration | null)[]) : [];
  let answering = -1;
  it.forEach((e, i) => { if (e?.type === 'fallback_message') answering = i; });
  return it.slice(0, Math.max(0, answering)).filter((e): e is AnthropicIteration => typeof e === 'object' && e !== null)
    .map((e) => ({ model: typeof e.model === 'string' && e.model ? e.model : requested, usage: usageOf(e) }));
}

/** Builds the final message from the stream's events, as the non-streaming call would answer it. */
export function accumulate(events: unknown[]): AnthropicMessage {
  let msg: AnthropicMessage | undefined;
  const content: AnthropicBlock[] = [];
  let startUsage: Record<string, unknown> = {};
  let deltaUsage: Record<string, unknown> = {};
  let stopped = false;
  for (const e of events as { type?: unknown; [k: string]: any }[]) {
    if (e?.type === 'message_start' && typeof e.message === 'object' && e.message) {
      msg = { model: e.message.model, stop_reason: e.message.stop_reason };
      startUsage = { ...(e.message.usage ?? {}) };
    } else if (e?.type === 'content_block_start' && Number.isInteger(e.index) && e.content_block) {
      content[e.index] = { ...e.content_block };
    } else if (e?.type === 'content_block_delta' && Number.isInteger(e.index) && e.delta?.type === 'text_delta') {
      const b = content[e.index];
      if (b && typeof e.delta.text === 'string') b.text = String(b.text ?? '') + e.delta.text;
    } else if (e?.type === 'message_delta') {
      if (msg && e.delta && 'stop_reason' in e.delta) msg.stop_reason = e.delta.stop_reason;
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

export function makeAnthropic(deps: { fetch: typeof fetch; deadlineMs?: number }): LlmModule {
  return {
    async call(req, key, signal) {
      const body = anthropicBody(req);
      const headers: Record<string, string> = { 'x-api-key': key, 'anthropic-version': VERSION };
      if (useFallback(req)) headers['anthropic-beta'] = FALLBACK_BETA;
      const o = { provider: 'Anthropic' as const, secrets: [key], signal, deadlineMs: deps.deadlineMs ?? LLM_DEADLINE_MS };
      const j = body.stream ? accumulate(await llmPostSse(deps, MESSAGES_URL, headers, body, o)) : await llmPost(deps, MESSAGES_URL, headers, body, o);
      if (typeof j !== 'object' || j === null) throw new ProviderError(502, 'Anthropic answered something that is not an object');
      return readMessage(j as AnthropicMessage, req.model);
    },
  };
}

export const anthropic: LlmModule = makeAnthropic({ fetch: (input, init) => fetch(input, init) });
