/** The shapes every LLM provider module shares (service API `/llm`, design §3). */
export type LlmProvider = 'gemini' | 'anthropic' | 'openai';

export type LlmPart =
  | { type: 'text'; text: string }
  | { type: 'image'; bytes: Buffer; mediaType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' }
  | { type: 'pdf'; bytes: Buffer };

export interface LlmRequest {
  model: string; system?: string;
  messages: { role: 'user' | 'assistant'; parts: LlmPart[] }[];
  schema?: Record<string, unknown>; schemaName: string;
  maxOutputTokens: number; temperature?: number;
  reasoning?: 'none' | 'low' | 'medium' | 'high'; cache: boolean; fallback: boolean;
}

/**
 * What a call used, as the provider reports it. `inputTokens` is the whole prompt: it includes `cachedInputTokens`
 * (read from a cache) and `cacheWriteTokens` (written to a cache). `outputTokens` is the visible answer; whether it
 * already holds `reasoningTokens` depends on the provider (see `REASONING_ON_TOP` in prices.ts).
 */
export interface LlmUsage {
  inputTokens: number; outputTokens: number; cachedInputTokens: number; cacheWriteTokens: number;
  reasoningTokens: number; inputByModality?: { text?: number; image?: number; audio?: number; document?: number };
}

export interface LlmResult {
  text: string; stopReason: 'end' | 'max-tokens' | 'refusal' | 'other';
  /** `model` and `usage` are the attempt that produced the answer. */
  providerStopReason: string; model: string; usage: LlmUsage;
  /**
   * Other attempts of the same call that the provider may bill, each at its own model's prices: the attempts a model
   * declined before an Anthropic server-side fallback answered. Absent when there were none.
   */
  otherAttempts?: { model: string; usage: LlmUsage }[];
}

export interface LlmModule { call(req: LlmRequest, key: string, signal: AbortSignal): Promise<LlmResult> }
