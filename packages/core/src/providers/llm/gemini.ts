import { ProviderError } from '../http.ts';
import { LLM_AUDIO_DEADLINE_MS, llmPost } from './http.ts';
import { priceOf } from './prices.ts';
import type { LlmModule, LlmPart, LlmRequest, LlmResult, LlmUsage } from './types.ts';

/**
 * Gemini through `generateContent` (design §3). Field names from Google's API reference, checked 2026-12-29 on
 * https://aistudio.google.com/api-reference/generate-content: `systemInstruction`, `contents[].parts[].inlineData`,
 * `generationConfig.{responseMimeType, responseJsonSchema, thinkingConfig.{thinkingBudget, thinkingLevel}}`,
 * `usageMetadata.{promptTokenCount, cachedContentTokenCount, candidatesTokenCount, thoughtsTokenCount,
 * promptTokensDetails}`, `candidates[].finishReason`, `promptFeedback.blockReason`, `modelVersion`.
 *
 * Usage: `candidatesTokenCount` does not hold the thoughts (`totalTokenCount` = prompt + tool-use prompt + thoughts +
 * candidates), so `reasoningTokens` are billed on top of `outputTokens` (`REASONING_ON_TOP.gemini` in prices.ts).
 */
const BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

/**
 * Models that refuse `responseJsonSchema` and take only the OpenAPI-style `responseSchema`. None of the priced models
 * today; the conversion is kept for one that would.
 */
const RESPONSE_SCHEMA_ONLY = new Set<string>();

const part = (p: LlmPart): Record<string, unknown> => {
  if (p.type === 'text') return { text: p.text };
  if (p.type === 'image' || p.type === 'audio') return { inlineData: { mimeType: p.mediaType, data: p.bytes.toString('base64') } };
  return { inlineData: { mimeType: 'application/pdf', data: p.bytes.toString('base64') } };
};

/** The JSON Schema with `propertyOrdering` set from the order of `properties`, at every level. */
export function toResponseSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toResponseSchema);
  if (typeof schema !== 'object' || schema === null) return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'properties' && typeof v === 'object' && v !== null && !Array.isArray(v)) {
      out.properties = Object.fromEntries(Object.entries(v).map(([name, s]) => [name, toResponseSchema(s)]));
      out.propertyOrdering = Object.keys(v);
    } else out[k] = toResponseSchema(v);
  }
  return out;
}

export function geminiBody(req: LlmRequest): Record<string, unknown> {
  const price = priceOf('gemini', req.model);
  const generationConfig: Record<string, unknown> = { maxOutputTokens: req.maxOutputTokens };
  if (req.temperature !== undefined && price?.accepts.temperature) generationConfig.temperature = req.temperature;
  if (req.schema) {
    generationConfig.responseMimeType = 'application/json';
    if (RESPONSE_SCHEMA_ONLY.has(req.model)) generationConfig.responseSchema = toResponseSchema(req.schema);
    else generationConfig.responseJsonSchema = req.schema;
  }
  if (req.reasoning && (price?.accepts.reasoning ?? true)) {
    const level = req.reasoning === 'none' ? price?.reasoningNoneAs : req.reasoning;
    generationConfig.thinkingConfig = level ? { thinkingLevel: level } : { thinkingBudget: 0 };
  }
  return {
    ...(req.system ? { systemInstruction: { parts: [{ text: req.system }] } } : {}),
    contents: req.messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: m.parts.map(part) })),
    generationConfig,
  };
}

const REFUSALS = new Set(['SAFETY', 'RECITATION', 'LANGUAGE', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION']);

function stopReason(raw: string): LlmResult['stopReason'] {
  if (raw === 'STOP') return 'end';
  // CONTINUATION: the per-request token limit cut the answer before it was done.
  if (raw === 'MAX_TOKENS' || raw === 'CONTINUATION') return 'max-tokens';
  if (REFUSALS.has(raw)) return 'refusal';
  return 'other';
}

interface GeminiAnswer {
  candidates?: { content?: { parts?: { text?: unknown; thought?: unknown }[] }; finishReason?: unknown }[];
  promptFeedback?: { blockReason?: unknown };
  blockReason?: unknown;
  usageMetadata?: {
    promptTokenCount?: number; cachedContentTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number;
    promptTokensDetails?: { modality?: string; tokenCount?: number }[];
  };
  modelVersion?: unknown;
}

const MODALITY: Record<string, keyof NonNullable<LlmUsage['inputByModality']>> = { TEXT: 'text', IMAGE: 'image', AUDIO: 'audio', DOCUMENT: 'document' };
const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function usageOf(u: GeminiAnswer['usageMetadata']): LlmUsage {
  const usage: LlmUsage = {
    inputTokens: n(u?.promptTokenCount), cachedInputTokens: n(u?.cachedContentTokenCount), cacheWriteTokens: 0,
    outputTokens: n(u?.candidatesTokenCount), reasoningTokens: n(u?.thoughtsTokenCount),
  };
  const by: NonNullable<LlmUsage['inputByModality']> = {};
  for (const d of Array.isArray(u?.promptTokensDetails) ? u.promptTokensDetails : []) {
    const k = MODALITY[d?.modality ?? ''];
    if (k) by[k] = (by[k] ?? 0) + n(d.tokenCount);
  }
  if (Object.keys(by).length) usage.inputByModality = by;
  return usage;
}

export function readAnswer(j: GeminiAnswer, requested: string): LlmResult {
  const model = typeof j.modelVersion === 'string' && j.modelVersion ? j.modelVersion : requested;
  const usage = usageOf(j.usageMetadata);
  const cand = Array.isArray(j.candidates) ? j.candidates[0] : undefined;
  if (!cand) {
    const blocked = j.promptFeedback?.blockReason ?? j.blockReason;
    if (typeof blocked === 'string' && blocked) return { text: '', stopReason: 'refusal', providerStopReason: blocked, model, usage };
    throw new ProviderError(502, 'Gemini answered without a candidate');
  }
  // Thought summaries (`thought: true`) are not part of the answer.
  const text = (cand.content?.parts ?? []).filter((p) => p.thought !== true && typeof p.text === 'string').map((p) => p.text as string).join('');
  const raw = typeof cand.finishReason === 'string' ? cand.finishReason : '';
  return { text, stopReason: stopReason(raw), providerStopReason: raw, model, usage };
}

/** Its own deadline defaults to 600 s (it takes audio): the caller's signal is the real cut (300 s, or 600 s with audio). */
export function makeGemini(deps: { fetch: typeof fetch; deadlineMs?: number }): LlmModule {
  return {
    async call(req, key, signal) {
      const url = `${BASE}/${encodeURIComponent(req.model)}:generateContent`;
      const j = await llmPost(deps, url, { 'x-goog-api-key': key }, geminiBody(req), { provider: 'Gemini', secrets: [key], signal, deadlineMs: deps.deadlineMs ?? LLM_AUDIO_DEADLINE_MS });
      if (typeof j !== 'object' || j === null) throw new ProviderError(502, 'Gemini answered something that is not an object');
      return readAnswer(j as GeminiAnswer, req.model);
    },
  };
}

export const gemini: LlmModule = makeGemini({ fetch: (input, init) => fetch(input, init) });
