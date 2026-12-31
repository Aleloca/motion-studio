import { ProviderError } from '../http.ts';

/** The shapes every LLM provider module shares (service API `/llm`, design §3). */
export type LlmProvider = 'gemini' | 'anthropic' | 'openai';

export type LlmPart =
  | { type: 'text'; text: string }
  | { type: 'image'; bytes: Buffer; mediaType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' }
  | { type: 'pdf'; bytes: Buffer }
  /** `mediaType` carries no parameters (`audio/mpeg`, not `audio/mpeg; codecs=…`). */
  | { type: 'audio'; bytes: Buffer; mediaType: string };

/** The provider's own web search tool: at most `maxUses` searches in one call, optionally localised. */
export interface LlmWebSearch {
  type: 'web_search'; maxUses: number;
  location?: { country?: string; city?: string; region?: string; timezone?: string };
}

export interface LlmRequest {
  model: string; system?: string;
  messages: { role: 'user' | 'assistant'; parts: LlmPart[] }[];
  schema?: Record<string, unknown>; schemaName: string;
  maxOutputTokens: number; temperature?: number;
  reasoning?: 'none' | 'low' | 'medium' | 'high'; cache: boolean; fallback: boolean;
  tools?: LlmWebSearch[];
}

/**
 * What a call used, as the provider reports it. `inputTokens` is the whole prompt: it includes `cachedInputTokens`
 * (read from a cache) and `cacheWriteTokens` (written to a cache). `outputTokens` is the visible answer; whether it
 * already holds `reasoningTokens` depends on the provider (see `REASONING_ON_TOP` in prices.ts).
 */
export interface LlmUsage {
  inputTokens: number; outputTokens: number; cachedInputTokens: number; cacheWriteTokens: number;
  reasoningTokens: number; webSearches?: number; inputByModality?: { text?: number; image?: number; audio?: number; document?: number };
}

/** A page the answer was grounded on (web search). */
export interface LlmSource { url: string; title?: string; pageAge?: string }

export interface LlmResult {
  text: string; stopReason: 'end' | 'max-tokens' | 'refusal' | 'other';
  /** `model` and `usage` are the attempt that produced the answer. */
  providerStopReason: string; model: string; usage: LlmUsage;
  /**
   * Other attempts of the same call that the provider may bill, each at its own model's prices: the attempts a model
   * declined before an Anthropic server-side fallback answered, and the earlier rounds of an Anthropic web search (each
   * round a request of its own). Absent when there were none.
   */
  otherAttempts?: { model: string; usage: LlmUsage }[];
  sources?: LlmSource[];
}

export interface LlmModule { call(req: LlmRequest, key: string, signal: AbortSignal): Promise<LlmResult> }

/**
 * Thrown by a module when rounds were billed before the call failed: `paid` lists each billed round with its model, so the
 * caller can still charge what the provider charged. `reason` says why the call stopped.
 */
export class LlmPaidError extends ProviderError {
  constructor(
    status: number, message: string, providerStatus: number | undefined,
    public readonly paid: { model: string; usage: LlmUsage }[], public readonly reason?: string, retryAfter?: number,
  ) {
    super(status, message, providerStatus, undefined, undefined, retryAfter);
    this.name = 'LlmPaidError';
  }
}
