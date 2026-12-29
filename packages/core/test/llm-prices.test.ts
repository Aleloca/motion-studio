import { describe, expect, it } from 'vitest';
import { costOf, estimateUsd, priceOf, pricedModels } from '../src/providers/llm/prices.ts';
import type { LlmUsage } from '../src/providers/llm/types.ts';

const usage = (u: Partial<LlmUsage>): LlmUsage => ({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, ...u });

describe('LLM price list', () => {
  it('knows the priced models and nothing else', () => {
    expect(priceOf('gemini', 'gemini-3.5-flash')).not.toBeNull();
    expect(priceOf('gemini', 'gemini-3.1-pro-preview')).not.toBeNull();
    expect(priceOf('openai', 'gpt-x')).toBeNull();
    // A model is priced for its own provider only.
    expect(priceOf('anthropic', 'gemini-3.5-flash')).toBeNull();
    expect(pricedModels('gemini')).toEqual(expect.arrayContaining(['gemini-3.1-pro-preview', 'gemini-3.5-flash']));
    expect(pricedModels('openai')).toEqual([]);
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
});
