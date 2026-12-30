import type { DatabaseSync } from 'node:sqlite';

/**
 * One `/llm` call (design §6): metadata only, never a prompt, an attachment or an answer. `status` is `ok`,
 * `ok-unpriced-fallback` (the answering model is not priced: charged at the requested one's prices), `ok-no-usage` (the
 * provider reported no tokens), `cancelled` (the client went away) or the error code the client got.
 */
export interface LlmCallRow {
  id: string; clientId: string; workspaceId: string;
  provider: string; model: string;
  inputTokens: number; cachedInputTokens: number; outputTokens: number;
  costUsd: number; tags: Record<string, string>; status: string;
  durationMs: number; at: number;
  /** The web searches billed to the call (failed calls included). */
  webSearches: number;
}

export interface LlmCallGroup {
  /** The values of the tag keys grouped by (a call without the tag leaves it out). */
  tags: Record<string, string>;
  provider?: string; model?: string;
  calls: number; inputTokens: number; outputTokens: number; costUsd: number;
  /** Every search billed in the group, failed calls included (like `costUsd`). */
  webSearches: number;
}

const TAG_KEY = /^[a-z][a-z0-9_]{0,31}$/;
const round = (usd: number) => Math.round(usd * 1e6) / 1e6;

/** The `svc_llm_calls` table. */
export class LlmCalls {
  constructor(private readonly db: DatabaseSync) {}

  add(r: LlmCallRow): void {
    this.db.prepare(
      `INSERT INTO svc_llm_calls (id, client_id, workspace_id, provider, model, input_tokens, cached_input_tokens, output_tokens, cost_usd, tags_json, status, duration_ms, at, web_searches)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(r.id, r.clientId, r.workspaceId, r.provider, r.model, r.inputTokens, r.cachedInputTokens, r.outputTokens, r.costUsd, JSON.stringify(r.tags), r.status, r.durationMs, r.at, r.webSearches);
  }

  /**
   * The client's calls with `from <= at <= to` (both ends in, so `from == to` is one instant) of the workspace, summed per
   * group. `groupBy` holds `provider`, `model` and tag keys (checked against the tag key pattern before they reach the query;
   * a tag key goes in as a bound JSON path). An empty list is one group of all the calls (none when there is no call).
   * `calls` and the tokens count only the answered calls (`status` starting `ok`); `costUsd` is every cent spent, a cancelled
   * call's included (an answer finished but never sent); `webSearches` sums every row likewise. A call without a grouped tag has that key absent from `tags`.
   */
  groups(clientId: string, workspaceId: string, from: number, to: number, groupBy: string[]): LlmCallGroup[] {
    const keys = [...new Set(groupBy)];
    const tagKeys = keys.filter((k) => k !== 'provider' && k !== 'model');
    for (const k of tagKeys) if (!TAG_KEY.test(k)) throw new Error(`Not a tag key: ${k}`);
    const byProvider = keys.includes('provider');
    const byModel = keys.includes('model');
    const cols = [
      ...tagKeys.map((_, i) => `json_extract(tags_json, ?) AS t${i}`),
      ...(byProvider ? ['provider'] : []), ...(byModel ? ['model'] : []),
    ];
    const groupCols = [...tagKeys.map((_, i) => `t${i}`), ...(byProvider ? ['provider'] : []), ...(byModel ? ['model'] : [])];
    const rows = this.db.prepare(
      `SELECT ${[...cols, `SUM(CASE WHEN status LIKE 'ok%' THEN 1 ELSE 0 END) AS calls`, `SUM(CASE WHEN status LIKE 'ok%' THEN input_tokens ELSE 0 END) AS input`, `SUM(CASE WHEN status LIKE 'ok%' THEN output_tokens ELSE 0 END) AS output`, 'SUM(cost_usd) AS usd', 'SUM(web_searches) AS searches'].join(', ')}
       FROM svc_llm_calls WHERE client_id = ? AND workspace_id = ? AND at >= ? AND at <= ?
       ${groupCols.length ? `GROUP BY ${groupCols.join(', ')}` : ''}`,
    ).all(...tagKeys.map((k) => `$.${k}`), clientId, workspaceId, from, to) as Array<Record<string, string | number | null>>;
    return rows.filter((r) => Number(r.calls) > 0 || Number(r.usd ?? 0) > 0).map((r) => {
      const tags: Record<string, string> = {};
      tagKeys.forEach((k, i) => { const v = r[`t${i}`]; if (typeof v === 'string') tags[k] = v; });
      return {
        tags,
        ...(byProvider ? { provider: String(r.provider) } : {}), ...(byModel ? { model: String(r.model) } : {}),
        calls: Number(r.calls), inputTokens: Number(r.input ?? 0), outputTokens: Number(r.output ?? 0), costUsd: round(Number(r.usd ?? 0)), webSearches: Number(r.searches ?? 0),
      };
    });
  }
}
