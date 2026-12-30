import { describe, expect, it } from 'vitest';
import { costOf, estimateUsd, priceOf, pricedModels } from '../src/providers/llm/prices.ts';
import type { LlmUsage } from '../src/providers/llm/types.ts';

const usage = (u: Partial<LlmUsage>): LlmUsage => ({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, ...u });

describe('LLM price list', () => {
  it('knows the priced models and nothing else', () => {
    expect(priceOf('gemini', 'gemini-3.5-flash')).not.toBeNull();
    expect(priceOf('gemini', 'gemini-3.1-pro-preview')).not.toBeNull();
    expect(priceOf('openai', 'gpt-x')).toBeNull();
    expect(priceOf('openai', 'chat-latest')).not.toBeNull();
    // A model is priced for its own provider only.
    expect(priceOf('anthropic', 'gemini-3.5-flash')).toBeNull();
    expect(pricedModels('gemini')).toEqual(expect.arrayContaining(['gemini-3.1-pro-preview', 'gemini-3.5-flash']));
  });

  it('costs non-cached input, cached input and output from the table entry', () => {
    const p = priceOf('gemini', 'gemini-3.5-flash')!;
    const u = usage({ inputTokens: 1_000_000, cachedInputTokens: 200_000, outputTokens: 100_000 });
    // 800k at the input price, 200k at the cached price, 100k at the output price.
    const hand = 0.8 * p.inputPerM + 0.2 * p.cachedInputPerM + 0.1 * p.outputPerM;
    expect(costOf(p, u)).toBeCloseTo(hand, 6);
    // gemini-3.5-flash: 1.50 / 0.15 / 7.50 per million → 1.2 + 0.03 + 0.75.
    expect(costOf(p, u)).toBe(1.98);
  });

  it('bills Gemini thinking tokens as output on top of the answer', () => {
    const p = priceOf('gemini', 'gemini-3.5-flash')!;
    expect(costOf(p, usage({ outputTokens: 100_000, reasoningTokens: 100_000 }))).toBe(1.5);
  });

  it('applies the long-context tier above aboveTokens', () => {
    const p = priceOf('gemini', 'gemini-3.1-pro-preview')!;
    const lc = p.longContext!;
    expect(lc.aboveTokens).toBe(200_000);
    const at = usage({ inputTokens: 200_000, outputTokens: 10_000 });
    expect(costOf(p, at)).toBeCloseTo(0.2 * p.inputPerM + 0.01 * p.outputPerM, 6);
    const above = usage({ inputTokens: 300_000, cachedInputTokens: 100_000, outputTokens: 10_000 });
    expect(costOf(p, above)).toBeCloseTo(0.2 * lc.inputPerM + 0.1 * lc.cachedInputPerM + 0.01 * lc.outputPerM, 6);
    expect(costOf(p, above)).toBe(1.02);
  });

  it('rounds to a millionth of a dollar', () => {
    const p = priceOf('gemini', 'gemini-3.5-flash')!;
    expect(costOf(p, usage({ inputTokens: 1 }))).toBe(0.000002);
  });

  it('estimates an upper bound from text length, parts and maxOutputTokens at the highest prices', () => {
    const p = priceOf('gemini', 'gemini-3.1-pro-preview')!;
    // 3,000 chars → 1,000 tokens, plus 2 parts × 1,600 = 4,200 input tokens; 10,000 output tokens.
    expect(estimateUsd(p, 3000, 2, 10_000)).toBeCloseTo(0.0042 * 4 + 0.01 * 18, 6);
    const f = priceOf('gemini', 'gemini-3.5-flash')!;
    expect(estimateUsd(f, 3000, 0, 1000)).toBeCloseTo(0.001 * 1.5 + 0.001 * 7.5, 6);
  });

  it('prices the Anthropic models, their server-side fallbacks and the cheaper siblings', () => {
    for (const m of ['claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-haiku-5-5']) {
      const p = priceOf('anthropic', m);
      expect(p, m).not.toBeNull();
      expect(p!.cacheWritePerM, m).toBeGreaterThan(p!.inputPerM);
      expect(p!.accepts.temperature, m).toBe(false);
    }
    expect(pricedModels('anthropic')).toContain('claude-opus-5-5');
  });

  it('costs Anthropic cache reads and writes without counting them twice', () => {
    const p = priceOf('anthropic', 'claude-opus-5-5')!;
    // As the module reports it: input_tokens 900 + cache read 100 + cache write 50.
    const u = usage({ inputTokens: 1_050_000, cachedInputTokens: 100_000, cacheWriteTokens: 50_000, outputTokens: 400_000 });
    // 900k × $4 + 100k × $0.20 + 50k × $5 + 400k × $20.
    expect(costOf(p, u)).toBe(11.87);
    // Thinking is already in Anthropic's output tokens: never billed on top.
    expect(costOf(p, usage({ outputTokens: 1_000_000, reasoningTokens: 500_000 }))).toBe(20);
  });

  it("applies Claude Haiku 5.5's dearer prices, cache writes included, over 100,000 prompt tokens", () => {
    const p = priceOf('anthropic', 'claude-haiku-5-5')!;
    expect(costOf(p, usage({ inputTokens: 100_000, outputTokens: 1_000_000 }))).toBeCloseTo(0.01 + 0.5, 6);
    // 100k plain + 50k read + 50k written = 200k prompt: all at the long-context prices.
    const u = usage({ inputTokens: 200_000, cachedInputTokens: 50_000, cacheWriteTokens: 50_000, outputTokens: 1_000_000 });
    expect(costOf(p, u)).toBeCloseTo(0.1 * 0.5 + 0.05 * 0.05 + 0.05 * 0.625 + 2.5, 6);
    // The estimate takes the dearest input price, the long-context cache write.
    expect(estimateUsd(p, 3_000_000, 0, 0)).toBeCloseTo(1 * 0.625, 6);
  });

  it('costOf bills audio tokens at the audio price', () => {
    const p = { ...priceOf('gemini', 'gemini-3.5-flash')!, inputPerM: 1, audioInputPerM: 3, outputPerM: 0, longContext: undefined };
    expect(costOf(p, usage({ inputTokens: 1_000_000, inputByModality: { text: 400_000, audio: 600_000 } }))).toBe(2.2);
  });

  it('costOf adds the search fee', () => {
    const p = { ...priceOf('anthropic', 'claude-sonnet-5-5')!, searchFeePerK: 10 };
    expect(costOf(p, usage({ webSearches: 3 }))).toBe(0.03);
  });

  it('every Anthropic model takes web search at $10 per 1,000', () => {
    for (const m of pricedModels('anthropic')) {
      const p = priceOf('anthropic', m)!;
      expect(p.accepts.webSearch, m).toBe(true);
      expect(p.searchFeePerK, m).toBe(10);
      expect(p.accepts.audio, m).toBe(false);
    }
    for (const m of pricedModels('gemini')) {
      const p = priceOf('gemini', m)!;
      expect(p.accepts.webSearch, m).toBe(false);
      expect(p.accepts.audio, m).toBe(true);
    }
  });

  it('OpenAI models are priced, text only', () => {
    expect(pricedModels('openai')).toContain('chat-latest');
    for (const m of pricedModels('openai')) {
      const p = priceOf('openai', m)!;
      expect(p.accepts, m).toMatchObject({ images: false, pdf: false, audio: false, webSearch: true });
      expect(p.searchFeePerK, m).toBeGreaterThan(0);
    }
  });

  it('estimateUsd adds the searches', () => {
    const p = priceOf('anthropic', 'claude-sonnet-5-5')!;
    expect(estimateUsd(p, 0, 0, 0, 5)).toBeCloseTo(5 * p.searchFeePerK! / 1000, 6);
  });
});
