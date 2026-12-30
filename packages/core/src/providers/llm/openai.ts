import { ProviderError } from '../http.ts';
import { redact } from '../../secrets/vault.ts';
import { LLM_DEADLINE_MS, llmPost } from './http.ts';
import { priceOf } from './prices.ts';
import type { LlmModule, LlmPart, LlmRequest, LlmResult, LlmSource, LlmUsage, LlmWebSearch } from './types.ts';

/**
 * OpenAI through the Responses API (design §4), with no SDK. Shapes checked 2026-12-31 on developers.openai.com
 * (/api/docs/guides/tools-web-search): tool `{ type: 'web_search', user_location: { type: 'approximate', country, city,
 * region, timezone } }`, `include: ['web_search_call.action.sources']`, `web_search_call` output items with an `action`
 * (`search` with `queries` and `sources`, `open_page`, `find_in_page`), `url_citation` annotations on `output_text`.
 * Requests: `input` messages of `input_text` (user) and `output_text` (assistant) parts, `instructions`, `max_output_tokens`,
 * `reasoning.effort`, `text.format` `{ type: 'json_schema', name, schema, strict }`, `store: false` always.
 * Usage: `output_tokens` already holds the reasoning tokens (`REASONING_ON_TOP.openai` is false).
 * One search is counted per `search` action that did not fail; `open_page` and `find_in_page` are not searches.
 */
const RESPONSES_URL = 'https://api.openai.com/v1/responses';

const webSearchTool = (t: LlmWebSearch): Record<string, unknown> => ({
  type: 'web_search',
  ...(t.location && Object.keys(t.location).length ? { user_location: { type: 'approximate', ...t.location } } : {}),
});

const text = (p: LlmPart): string => (p.type === 'text' ? p.text : '');

/** Strict structured outputs need every object closed (`additionalProperties: false`) with all its properties required. */
function isStrict(s: unknown): boolean {
  if (Array.isArray(s)) return s.every(isStrict);
  if (!s || typeof s !== 'object') return true;
  const o = s as Record<string, unknown>;
  const props = o.properties && typeof o.properties === 'object' && !Array.isArray(o.properties) ? (o.properties as Record<string, unknown>) : undefined;
  const isObject = o.type === 'object' || (Array.isArray(o.type) && o.type.includes('object')) || (props !== undefined && o.type === undefined);
  if (isObject) {
    if (o.additionalProperties !== false) return false;
    const required = Array.isArray(o.required) ? o.required : [];
    if (Object.keys(props ?? {}).some((k) => !required.includes(k))) return false;
  }
  for (const [k, v] of Object.entries(o)) {
    if (k === 'enum' || k === 'const' || k === 'default' || k === 'examples' || k === 'required') continue;
    if ((k === 'properties' || k === '$defs' || k === 'definitions' || k === 'patternProperties') && v && typeof v === 'object' && !Array.isArray(v)) {
      if (!Object.values(v).every(isStrict)) return false;
    } else if (!isStrict(v)) return false;
  }
  return true;
}

export function openAiBody(req: LlmRequest): Record<string, unknown> {
  const price = priceOf('openai', req.model);
  return {
    model: req.model,
    input: req.messages.map((m) => ({
      role: m.role,
      content: m.parts.filter((p) => p.type === 'text').map((p) => ({ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: text(p) })),
    })),
    ...(req.system ? { instructions: req.system } : {}),
    ...(req.tools?.length ? { tools: req.tools.map(webSearchTool), tool_choice: 'auto', include: ['web_search_call.action.sources'] } : {}),
    store: false,
    max_output_tokens: req.maxOutputTokens,
    ...(req.temperature !== undefined && price?.accepts.temperature ? { temperature: req.temperature } : {}),
    // 'none' sends nothing: the model's default.
    ...(req.reasoning && req.reasoning !== 'none' && price?.accepts.reasoning ? { reasoning: { effort: req.reasoning } } : {}),
    ...(req.schema ? { text: { format: { type: 'json_schema', name: req.schemaName.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'answer', schema: req.schema, strict: isStrict(req.schema) } } } : {}),
  };
}

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const obj = (v: unknown): Record<string, any> | undefined => (v && typeof v === 'object' ? (v as Record<string, any>) : undefined);

function usageOf(u: Record<string, any> | undefined): LlmUsage {
  return {
    inputTokens: n(u?.input_tokens), cachedInputTokens: n(u?.input_tokens_details?.cached_tokens), outputTokens: n(u?.output_tokens),
    reasoningTokens: n(u?.output_tokens_details?.reasoning_tokens), cacheWriteTokens: 0,
  };
}

function stopReason(status: string, reason: string, refused: boolean): LlmResult['stopReason'] {
  if (refused || reason === 'content_filter') return 'refusal';
  if (status === 'completed') return 'end';
  if (status === 'incomplete' && reason === 'max_output_tokens') return 'max-tokens';
  return 'other';
}

/** `searched`: the request had web search, so `webSearches` and `sources` are present even when nothing was found. */
export function readResponse(j: unknown, requested: string, secrets: string[] = [], searched = false): LlmResult {
  const r = obj(j);
  if (!r) throw new ProviderError(502, 'OpenAI answered something that is not an object');
  const status = typeof r.status === 'string' ? r.status : '';
  if (status === 'failed' || obj(r.error)) {
    const detail = typeof r.error?.message === 'string' ? redact(r.error.message, secrets).slice(0, 500) : '';
    throw new ProviderError(502, redact(`OpenAI failed${detail ? `: ${detail}` : ''}`, secrets));
  }
  if (!Array.isArray(r.output)) throw new ProviderError(502, 'OpenAI answered without output');
  let answer = '';
  let refused = false;
  let searches = 0;
  let sawSearch = false;
  const sources = new Map<string, LlmSource>();
  const add = (url: unknown, title: unknown) => {
    if (typeof url !== 'string' || !url || sources.has(url)) return;
    sources.set(url, { url, ...(typeof title === 'string' && title ? { title } : {}) });
  };
  for (const item of r.output as unknown[]) {
    const o = obj(item);
    if (o?.type === 'web_search_call') {
      sawSearch = true;
      // A search is an action of type `search` (or none); `open_page` and `find_in_page` are not, nor is a failed call.
      const t = obj(o.action)?.type;
      if ((t === undefined || t === '' || t === 'search') && o.status !== 'failed') searches++;
      if (Array.isArray(o.action?.sources)) for (const s of o.action.sources) add(obj(s)?.url, obj(s)?.title);
    } else if (o?.type === 'message' && Array.isArray(o.content)) {
      for (const c of o.content as unknown[]) {
        const p = obj(c);
        if (p?.type === 'output_text' && typeof p.text === 'string') {
          answer += p.text;
          if (Array.isArray(p.annotations)) for (const a of p.annotations) if (obj(a)?.type === 'url_citation') add(a.url, a.title);
        } else if (p?.type === 'refusal') refused = true;
      }
    }
  }
  const reason = typeof r.incomplete_details?.reason === 'string' ? r.incomplete_details.reason : '';
  const usage = usageOf(obj(r.usage));
  const result: LlmResult = {
    text: answer, stopReason: stopReason(status, reason, refused), providerStopReason: status === 'incomplete' && reason ? reason : status,
    model: typeof r.model === 'string' && r.model ? r.model : requested, usage,
  };
  if (searched || sawSearch || sources.size) { usage.webSearches = searches; result.sources = [...sources.values()]; }
  return result;
}

export function makeOpenAi(deps: { fetch: typeof fetch; deadlineMs?: number }): LlmModule {
  return {
    async call(req, key, signal) {
      const o = { provider: 'OpenAI' as const, secrets: [key], signal, deadlineMs: deps.deadlineMs ?? LLM_DEADLINE_MS };
      const j = await llmPost(deps, RESPONSES_URL, { authorization: `Bearer ${key}` }, openAiBody(req), o);
      return readResponse(j, req.model, [key], !!req.tools?.length);
    },
  };
}

export const openai: LlmModule = makeOpenAi({ fetch: (input, init) => fetch(input, init) });
