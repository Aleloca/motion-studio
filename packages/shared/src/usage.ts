import { z } from 'zod';

const count = z.number().int().min(0);
export const tokenCountsSchema = z.object({ input: count, output: count, cacheRead: count, cacheWrite: count });
export type TokenCounts = z.infer<typeof tokenCountsSchema>;

export const modelUsageSchema = z.object({
  model: z.string().min(1), tokens: tokenCountsSchema, costUsd: z.number().min(0).nullable(),
});
export type ModelUsage = z.infer<typeof modelUsageSchema>;

export const usageSummarySchema = z.object({
  tokens: tokenCountsSchema, costUsd: z.number().min(0).nullable(), estimated: z.boolean().optional(),
});
export type UsageSummary = z.infer<typeof usageSummarySchema>;

export const usageKindSchema = z.enum(['creative', 'brand-analysis', 'describe', 'console', 'localize', 'video-analysis', 'transcription', 'paid', 'llm']);
/** The kinds of Claude's runs: `transcription` and `paid` are paid services billed on the user's own provider accounts. */
export type ClaudeUsageKind = Exclude<z.infer<typeof usageKindSchema>, 'transcription' | 'paid' | 'llm'>;
export const CLAUDE_USAGE_KINDS = usageKindSchema.options.filter((k): k is ClaudeUsageKind => k !== 'transcription' && k !== 'paid' && k !== 'llm');

export const paidProviderSchema = z.enum(['openai', 'elevenlabs', 'higgsfield', 'gemini', 'anthropic']);
export type PaidProvider = z.infer<typeof paidProviderSchema>;
export const paidServiceSchema = z.enum(['images', 'voice', 'music', 'sfx', 'transcription', 'video', 'llm']);
export type PaidService = z.infer<typeof paidServiceSchema>;
/** `images`: a count of pictures, only when the provider gave no token usage for them. */
export const paidUnitSchema = z.enum(['tokens', 'characters', 'seconds', 'minutes', 'images']);
export type PaidUnit = z.infer<typeof paidUnitSchema>;
/**
 * Report 66: what a paid call measured, in the provider's own unit. The record's `costUsd` is then the app's estimate at list
 * price (never the provider's bill); its `tokens` stay zero (they are Claude's).
 */
export const paidUsageSchema = z.object({
  provider: paidProviderSchema, service: paidServiceSchema, model: z.string().min(1),
  /** `estimated`: the amount is a guess (a sound effect with no duration asked: the provider picks it). */
  units: z.object({ amount: z.number().min(0), unit: paidUnitSchema, estimated: z.literal(true).optional() }),
});
export type PaidUsage = z.infer<typeof paidUsageSchema>;

/**
 * One ledger line. `tokens`/`costUsd`/`models` are PER RUN. The agent's `total_cost_usd` and `modelUsage` are
 * CUMULATIVE over resumed sessions, so the raw cumulative values are kept in `cumulativeCostUsd`/`cumulativeModels`
 * next to `sessionId`: per-run cost = this run's cumulative minus the previous record with the same sessionId;
 * a negative delta gives `costUsd` null and `estimated` true. Older lines lack these fields and parse with null/[].
 */
export const usageRecordSchema = z.object({
  at: z.string(),
  jobId: z.string(),
  kind: usageKindSchema,
  creativeSlug: z.string().nullable(),
  version: z.number().int().nullable(),
  attempt: z.number().int().nullable(),
  tokens: tokenCountsSchema,
  costUsd: z.number().min(0).nullable(),
  models: z.array(modelUsageSchema),
  durationMs: z.number().min(0).nullable(),
  /**
   * The outcome of the `claude` run this record measures, NOT of the job: a run that succeeded and whose job then
   * failed later (output checks, the git commit) is still 'ok'. Such a job's tokens are real, and a retry adds its own
   * records, so the New creative estimate (first generation, every attempt summed) may be biased high for a creative
   * whose first job failed and was retried.
   */
  outcome: z.enum(['ok', 'error', 'cancelled']),
  estimated: z.boolean().optional(),
  sessionId: z.string().nullable().default(null),
  cumulativeCostUsd: z.number().min(0).nullable().default(null),
  cumulativeModels: z.array(modelUsageSchema).default([]),
  /** Report 66: present on a paid service's record (kind `paid` or `transcription`); older transcription lines lack it. */
  paid: paidUsageSchema.optional(),
  /**
   * Server phase 7: a paid call the person confirmed in their Claude Code (no approval card was shown); remote MCP: `mcp`,
   * confirmed in their Claude through the connector.
   */
  confirmedBy: z.enum(['plugin', 'mcp']).optional(),
  /**
   * Service API: the job this record's job is a child of (a clip its agent started, an analysis its turn waited for), kept on
   * the line so the parent's cost still counts it after a restart (the queue's links live in memory).
   */
  parentJobId: z.string().max(100).optional(),
});
export type UsageRecord = z.infer<typeof usageRecordSchema>;

/** Tokens shown to the user: cacheRead is left out (details only). */
export function shownTotal(t: TokenCounts): number {
  return t.input + t.output + t.cacheWrite;
}

export function addTokens(a: TokenCounts, b: TokenCounts): TokenCounts {
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite };
}

/** `estimated`: part of the amount is a guess (see `paidUsageSchema`). */
export interface PaidUnits { unit: PaidUnit; amount: number; estimated?: true }
/**
 * Report 66: the paid services of the range, apart from Claude's runs. Every cost is the app's estimate at list price.
 * `units`: summed per unit (a provider may measure in several, e.g. OpenAI tokens, characters and minutes).
 */
export interface PaidUsageReport {
  costUsd: number; calls: number;
  byDay: { day: string; costUsd: number; calls: number }[];
  byService: { provider: PaidProvider; costUsd: number; calls: number; units: PaidUnits[] }[];
  byKind: { service: PaidService; costUsd: number; calls: number; units: PaidUnits[] }[];
  byProject: { slug: string; name: string; costUsd: number; calls: number }[];
}

/** Claude's runs only (`total`, `byDay`, `byProject`, `byKind`); the paid services are in `paid`. */
export interface UsageReport {
  from: string; to: string; total: UsageSummary;
  /** `estimated`: some run of the bucket has no known cost (or only a live estimate), so `costUsd` is partial. */
  byDay: { day: string; tokens: number; costUsd: number | null; estimated?: boolean }[];
  byProject: { slug: string; name: string; tokens: number; costUsd: number | null; estimated?: boolean }[];
  byKind: { kind: ClaudeUsageKind; tokens: number; costUsd: number | null; estimated?: boolean }[];
  paid: PaidUsageReport;
  trackedSince: string | null;
  billing: UsageBilling;
  /**
   * Offset from UTC (minutes, e.g. 120 for UTC+2) of the server's local time zone, which buckets `byDay`. One value for
   * the whole range, taken at its last instant (`to` - 1 ms): a range that crosses a DST change has days with another
   * offset (the buckets are still whole local days, only this single number cannot describe both halves).
   */
  utcOffsetMinutes: number;
}
export type UsageBilling = 'subscription' | 'api' | 'unknown';
