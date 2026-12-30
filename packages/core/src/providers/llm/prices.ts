import type { LlmProvider, LlmUsage } from './types.ts';

/** USD per million tokens, and what the model accepts. */
export interface ModelPrice {
  provider: LlmProvider;
  inputPerM: number; cachedInputPerM: number;
  /** Writing to a prompt cache (Anthropic); absent: cache writes cost the input price. */
  cacheWritePerM?: number;
  outputPerM: number;
  /**
   * A dearer tier for the whole call when the prompt (`inputTokens`, cache reads and writes included) is over
   * `aboveTokens` (Gemini Pro, Claude Haiku 5.5).
   */
  longContext?: { aboveTokens: number; inputPerM: number; cachedInputPerM: number; cacheWritePerM?: number; outputPerM: number };
  defaultMaxOutput: number;
  /**
   * What `reasoning: 'none'` becomes on a model that cannot stop thinking (Gemini answers 400 to `thinkingBudget: 0` on
   * 3.1 Pro and 3.5 Flash-Lite, live check 2026-12-30): its lowest level.
   */
  reasoningNoneAs?: 'low';
  /** Audio input tokens when the model bills them apart from text; absent: audio goes at `inputPerM`. */
  audioInputPerM?: number;
  /** The provider's web search tool, USD per 1,000 searches; absent: no fee. */
  searchFeePerK?: number;
  accepts: { images: boolean; pdf: boolean; audio: boolean; webSearch: boolean; schema: boolean; temperature: boolean; reasoning: boolean };
}

/**
 * Whether a provider reports reasoning tokens apart from `outputTokens`, so that they must be billed on top.
 * - Gemini: yes. `candidatesTokenCount` holds the answer only; `thoughtsTokenCount` is counted apart (`totalTokenCount` is
 *   "prompt + tool-use prompt + thoughts + response candidates") and the price page bills output "including thinking
 *   tokens". Checked 2026-12-29 on https://aistudio.google.com/api-reference/generate-content and /docs/pricing.
 * - Anthropic and OpenAI: no, their output token counts already hold thinking / reasoning tokens.
 */
export const REASONING_ON_TOP: Record<LlmProvider, boolean> = { gemini: true, anthropic: false, openai: false };

const GEMINI_PRICING = 'https://aistudio.google.com/docs/pricing (ai.google.dev/gemini-api/docs/pricing redirects there)';
const ANTHROPIC_PRICING = 'https://platform.claude.com/docs/en/about-claude/pricing ("Model pricing")';
const OPENAI_PRICING = 'https://developers.openai.com/api/docs/pricing (platform.openai.com/docs/pricing redirects there)';
const gemini = { images: true, pdf: true, audio: true, webSearch: false, schema: true, reasoning: true };
const all = { images: true, pdf: true, audio: false, webSearch: true, schema: true, reasoning: true };
/** OpenAI models are text only here (no pictures, PDFs or audio); they take the web search tool. */
const openaiText = { images: false, pdf: false, audio: false, webSearch: true, schema: true };
/**
 * Claude models from 4.7 on refuse `temperature` (Claude Sonnet 5.5 and Claude Haiku 5.5 refuse any non-default value): it
 * is never sent. Effort (`output_config.effort`) is accepted by all of them.
 */
const claude = { ...all, temperature: false };
/** Web search on Claude: $10 per 1,000 searches (2026-12-30, ANTHROPIC_PRICING, "Web search tool": "$10 USD per 1,000 searches", a failed search is not billed). */
const CLAUDE_SEARCH_FEE = 10;

/**
 * The price list. Standard (paid tier) prices; only models listed here can be called. Every entry gives the day and the
 * page its figures come from. Context-cache storage (per hour) is not charged: the service API makes no explicit cache.
 */
export const LLM_PRICES: Record<string, ModelPrice> = {
  // ── Gemini ────────────────────────────────────────────────────────────────────────────────────────────────────────
  // 2026-12-29 (audio checked 2026-12-30: the page gives no separate audio rate for 3.1 Pro or 3.6 Flash, so audio goes at the input price), GEMINI_PRICING, "Gemini 3.1 Pro Preview": input $2.00 (≤200k) / $4.00 (>200k), output incl. thinking
  // $12.00 / $18.00, context caching $0.20 / $0.40.
  'gemini-3.1-pro-preview': {
    provider: 'gemini', inputPerM: 2, cachedInputPerM: 0.2, outputPerM: 12,
    longContext: { aboveTokens: 200_000, inputPerM: 4, cachedInputPerM: 0.4, outputPerM: 18 },
    defaultMaxOutput: 32_000, reasoningNoneAs: 'low', accepts: { ...gemini, temperature: true },
  },
  // 2026-12-29, GEMINI_PRICING and https://aistudio.google.com/docs/deprecations: gemini-3.5-flash is deprecated, has no
  // price row of its own, and its endpoint routes every request to gemini-3.6-flash. Priced as "Gemini 3.6 Flash" from
  // January 1, 2027: input $1.50, output incl. thinking $7.50, context caching $0.15 (until December 31, 2026 the page
  // gives $0.75 / $3.75 / $0.075; the 2027 figures are kept so that no call is under-charged after the change).
  // 3.6 Flash "silently ignores" temperature, so it is never sent.
  'gemini-3.5-flash': {
    provider: 'gemini', inputPerM: 1.5, cachedInputPerM: 0.15, outputPerM: 7.5,
    defaultMaxOutput: 16_000, accepts: { ...gemini, temperature: false },
  },
  // 2026-12-29, GEMINI_PRICING, "Gemini 3.6 Flash" (what gemini-3.5-flash answers as): same figures as above.
  'gemini-3.6-flash': {
    provider: 'gemini', inputPerM: 1.5, cachedInputPerM: 0.15, outputPerM: 7.5,
    defaultMaxOutput: 16_000, accepts: { ...gemini, temperature: false },
  },
  // 2026-12-29, GEMINI_PRICING, "Gemini 3.5 Flash-Lite" (the cheaper sibling): input $0.30 (text / image / video /
  // audio), output incl. thinking $2.50, context caching $0.03. No long-context tier.
  'gemini-3.5-flash-lite': {
    provider: 'gemini', inputPerM: 0.3, cachedInputPerM: 0.03, outputPerM: 2.5,
    defaultMaxOutput: 8_000, reasoningNoneAs: 'low', accepts: { ...gemini, temperature: true },
  },
  // ── Anthropic ─────────────────────────────────────────────────────────────────────────────────────────────────────
  // All figures 2026-12-29, ANTHROPIC_PRICING: base input, 5-minute cache write (the only kind the module asks for:
  // `cache_control: { type: 'ephemeral' }` with no ttl), cache hit, output. Thinking is billed inside the output tokens.
  // Which model answers after a server-side fallback: 2026-12-29,
  // https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/reference/fallback-models ("Permitted
  // fallback models": Claude Opus 5.5 → claude-opus-5, claude-opus-4-8; Claude Sonnet 5.5 → claude-sonnet-5; Claude
  // Haiku 5.5 → none).
  // "Claude Opus 5.5": $4 / $5 / $0.20 (0.05x) / $20. Full 1M context at the standard price.
  'claude-opus-5-5': { provider: 'anthropic', inputPerM: 4, cacheWritePerM: 5, cachedInputPerM: 0.2, outputPerM: 20, defaultMaxOutput: 16_000, searchFeePerK: CLAUDE_SEARCH_FEE, accepts: claude },
  // "Claude Opus 5" (fallback of Opus 5.5): $5 / $6.25 / $0.50 / $25.
  'claude-opus-5': { provider: 'anthropic', inputPerM: 5, cacheWritePerM: 6.25, cachedInputPerM: 0.5, outputPerM: 25, defaultMaxOutput: 16_000, searchFeePerK: CLAUDE_SEARCH_FEE, accepts: claude },
  // "Claude Opus 4.8" (fallback of Opus 5.5): $5 / $6.25 / $0.50 / $25.
  'claude-opus-4-8': { provider: 'anthropic', inputPerM: 5, cacheWritePerM: 6.25, cachedInputPerM: 0.5, outputPerM: 25, defaultMaxOutput: 16_000, searchFeePerK: CLAUDE_SEARCH_FEE, accepts: claude },
  // "Claude Sonnet 5.5" (the cheaper sibling): $2 / $2.50 / $0.10 (0.05x) / $10.
  'claude-sonnet-5-5': { provider: 'anthropic', inputPerM: 2, cacheWritePerM: 2.5, cachedInputPerM: 0.1, outputPerM: 10, defaultMaxOutput: 16_000, searchFeePerK: CLAUDE_SEARCH_FEE, accepts: claude },
  // "Claude Sonnet 5" (fallback of Sonnet 5.5): $2 / $2.50 / $0.20 / $10 (the introductory price became the standard one).
  'claude-sonnet-5': { provider: 'anthropic', inputPerM: 2, cacheWritePerM: 2.5, cachedInputPerM: 0.2, outputPerM: 10, defaultMaxOutput: 16_000, searchFeePerK: CLAUDE_SEARCH_FEE, accepts: claude },
  // "Claude Haiku 5.5" (the cheapest sibling): up to 100,000 prompt tokens $0.10 / $0.125 / $0.01 / $0.50; over that
  // (cache reads and writes count in the prompt) $0.50 / $0.625 / $0.05 / $2.50 for the whole request.
  'claude-haiku-5-5': {
    provider: 'anthropic', inputPerM: 0.1, cacheWritePerM: 0.125, cachedInputPerM: 0.01, outputPerM: 0.5,
    longContext: { aboveTokens: 100_000, inputPerM: 0.5, cacheWritePerM: 0.625, cachedInputPerM: 0.05, outputPerM: 2.5 },
    defaultMaxOutput: 8_000, searchFeePerK: CLAUDE_SEARCH_FEE, accepts: claude,
  },
  // ── OpenAI ────────────────────────────────────────────────────────────────────────────────────────────────────────
  // All figures 2026-12-30, OPENAI_PRICING (standard tier, short context) and the model pages under
  // https://developers.openai.com/api/docs/models/. Web search tool: $10.00 per 1,000 calls, search content tokens billed
  // at the model's rates. Text only (the service sends no pictures, PDFs or audio to OpenAI); output capped at 16,000.
  // "chat-latest" (ChatGPT's Instant model, the id Trion sends; no other id is listed for it): $5.00 / $0.50 / $30.00.
  // The page does not mention temperature or reasoning effort: neither is sent. Input is capped at 272k: no long tier.
  'chat-latest': {
    provider: 'openai', inputPerM: 5, cachedInputPerM: 0.5, outputPerM: 30, searchFeePerK: 10, defaultMaxOutput: 16_000,
    accepts: { ...openaiText, temperature: false, reasoning: false },
  },
  // "GPT-6.3 Astra" (flagship): $8 / $0.40 / $40; above 272k prompt tokens the whole request takes $16 / $0.80 / $60.
  // Reasoning effort low..max (no `none`); temperature is not listed: not sent.
  'gpt-6.3-astra': {
    provider: 'openai', inputPerM: 8, cachedInputPerM: 0.4, outputPerM: 40, searchFeePerK: 10,
    longContext: { aboveTokens: 272_000, inputPerM: 16, cachedInputPerM: 0.8, outputPerM: 60 },
    defaultMaxOutput: 16_000, accepts: { ...openaiText, temperature: false, reasoning: true },
  },
  // "GPT-6 Luna" (the most efficient): $0.10 / $0.01 / $0.50; above 272k prompt tokens input and cache rates 2x, output 1.5x
  // for the whole request. Reasoning effort none..max; temperature is not listed: not sent.
  'gpt-6-luna': {
    provider: 'openai', inputPerM: 0.1, cachedInputPerM: 0.01, outputPerM: 0.5, searchFeePerK: 10,
    longContext: { aboveTokens: 272_000, inputPerM: 0.2, cachedInputPerM: 0.02, outputPerM: 0.75 },
    defaultMaxOutput: 16_000, accepts: { ...openaiText, temperature: false, reasoning: true },
  },
};

export function priceOf(provider: LlmProvider, model: string): ModelPrice | null {
  const p = Object.hasOwn(LLM_PRICES, model) ? LLM_PRICES[model]! : null;
  return p && p.provider === provider ? p : null;
}

export function pricedModels(provider: LlmProvider): string[] {
  return Object.keys(LLM_PRICES).filter((m) => LLM_PRICES[m]!.provider === provider);
}

const round = (usd: number) => Math.round(usd * 1e6) / 1e6;

/**
 * The cost in USD (to a millionth) of what a call used. Cache reads go at the cached price, cache writes at the cache
 * write price (or the input price), the rest of the input at the input price. Over `longContext.aboveTokens` of prompt the
 * whole call takes the long-context prices. Reasoning tokens are added to the output when the provider counts them apart.
 */
export function costOf(price: ModelPrice, u: LlmUsage): number {
  const tier = price.longContext && u.inputTokens > price.longContext.aboveTokens ? price.longContext : price;
  const plainInput = Math.max(0, u.inputTokens - u.cachedInputTokens - u.cacheWriteTokens);
  const output = u.outputTokens + (REASONING_ON_TOP[price.provider] ? u.reasoningTokens : 0);
  const writePerM = tier.cacheWritePerM ?? tier.inputPerM;
  // Audio tokens (`inputByModality.audio`) are billed at the audio price instead of the input price; cached audio is not split.
  const audio = Math.min(u.inputByModality?.audio ?? 0, plainInput);
  const audioPerM = price.audioInputPerM ?? tier.inputPerM;
  const tokens = (plainInput - audio) * tier.inputPerM + audio * audioPerM + u.cachedInputTokens * tier.cachedInputPerM + u.cacheWriteTokens * writePerM + output * tier.outputPerM;
  return round(tokens / 1e6 + ((u.webSearches ?? 0) * (price.searchFeePerK ?? 0)) / 1000);
}

/** Tokens reserved per picture or PDF part in the budget estimate. */
const TOKENS_PER_PART = 1_600;

/**
 * An upper bound of a call's cost, for the budget gate: `textChars / 3` tokens plus 1,600 per part, plus
 * `maxOutputTokens`, at the non-cached prices of the dearest tier, plus the fee of `searches` web searches.
 */
export function estimateUsd(price: ModelPrice, textChars: number, parts: number, maxOutputTokens: number, searches = 0): number {
  const input = Math.ceil(textChars / 3) + parts * TOKENS_PER_PART;
  const inPerM = Math.max(price.inputPerM, price.longContext?.inputPerM ?? 0, price.cacheWritePerM ?? 0, price.longContext?.cacheWritePerM ?? 0);
  const outPerM = Math.max(price.outputPerM, price.longContext?.outputPerM ?? 0);
  return round((input * inPerM + maxOutputTokens * outPerM) / 1e6 + (searches * (price.searchFeePerK ?? 0)) / 1000);
}
