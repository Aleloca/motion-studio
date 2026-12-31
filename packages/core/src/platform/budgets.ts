import type { BudgetCaps, BudgetScope, BudgetSpent, BudgetView, PaidProvider, PlatformActor, UsageRecord } from '@motion-studio/shared';
import type { PaidGateResult } from '../approvals/confirm-paid.ts';
import { t } from '../i18n.ts';
import { isPaidRecord, paidUsageOf } from '../usage/paid-usage.ts';
import { auditActorOf, type AuditLog, type PluginVia } from './audit.ts';
import type { PlatformDb } from './db.ts';

/** The UTC calendar month of `now()`, as `YYYY-MM`: budgets start over at midnight UTC on the 1st. */
export function currentUtcMonth(now: () => number = Date.now): string {
  return new Date(now()).toISOString().slice(0, 7);
}

const WARN_RATIO = 0.8;
const NO_CAPS: BudgetCaps = { totalUsd: null, openaiUsd: null, elevenlabsUsd: null, higgsfieldUsd: null };
const SCOPE_ORDER: BudgetScope[] = ['openai', 'elevenlabs', 'higgsfield', 'total'];
const SCOPE_LABEL: Record<PaidProvider, string> = { openai: 'OpenAI', elevenlabs: 'ElevenLabs', higgsfield: 'Higgsfield', gemini: 'Gemini', anthropic: 'Anthropic' };

/** Sums of REAL money columns, rounded to micro-dollars so 9.9 + 0.1 compares equal to 10. */
const round = (usd: number) => Math.round(usd * 1e6) / 1e6;
const usd = (n: number) => n.toFixed(2);
const capOf = (caps: BudgetCaps, scope: BudgetScope | PaidProvider): number | null =>
  scope === 'total' ? caps.totalUsd : scope === 'openai' ? caps.openaiUsd : scope === 'elevenlabs' ? caps.elevenlabsUsd : scope === 'higgsfield' ? caps.higgsfieldUsd : null;
const scopeLabel = (scope: BudgetScope | PaidProvider) => (scope === 'total' ? t().platform.budgetScopeTotal : SCOPE_LABEL[scope]);

/** An estimate the gate passed and the paid call has not settled yet (recorded, or released on failure/cancel). */
interface Reservation { provider: PaidProvider; amount: number; jobId: string | null }

interface CapsRow { total_usd: number | null; openai_usd: number | null; elevenlabs_usd: number | null; higgsfield_usd: number | null }

/**
 * Monthly budgets of the workspaces (spec §2.7, §16): caps per paid provider and in total, in USD, per UTC calendar month,
 * checked before every paid call (refused at 100%, a warning from 80%) against the usage recorded in `workspace_usage`.
 * Claude's runs are recorded there too (provider `claude`) to be shown, never counted against a cap.
 *
 * Concurrency (Review Focus 1): `check` compares and reserves the call's estimate in one synchronous step (no await in
 * between), so two calls racing at 99% cannot both pass. The reservation is held in memory until the call is recorded
 * (each record moves its cost from the reservation to the spend) and released (finished, failed, cancelled, declined, or a
 * pre-check that holds nothing).
 */
export class Budgets {
  private readonly pending = new Map<string, Set<Reservation>>();

  constructor(private readonly store: PlatformDb, private readonly audit: AuditLog, private readonly now: () => number = Date.now) {}

  private get db() { return this.store.db; }

  caps(ws: string): BudgetCaps {
    const r = this.db.prepare('SELECT total_usd, openai_usd, elevenlabs_usd, higgsfield_usd FROM workspace_budgets WHERE workspace_id = ?').get(ws) as CapsRow | undefined;
    return r ? { totalUsd: r.total_usd, openaiUsd: r.openai_usd, elevenlabsUsd: r.elevenlabs_usd, higgsfieldUsd: r.higgsfield_usd } : { ...NO_CAPS };
  }

  /** Saves the caps (`budget.changed` in the audit, with the caps before and after). */
  setCaps(ws: string, caps: BudgetCaps, actor: { userId: string; label: string; ip?: string | null } & PluginVia): BudgetCaps {
    const before = this.caps(ws);
    this.db.prepare(
      `INSERT INTO workspace_budgets (workspace_id, total_usd, openai_usd, elevenlabs_usd, higgsfield_usd, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id) DO UPDATE SET total_usd = excluded.total_usd, openai_usd = excluded.openai_usd,
         elevenlabs_usd = excluded.elevenlabs_usd, higgsfield_usd = excluded.higgsfield_usd, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).run(ws, caps.totalUsd, caps.openaiUsd, caps.elevenlabsUsd, caps.higgsfieldUsd, actor.userId, this.now());
    const after = this.caps(ws);
    this.audit.append({
      ...auditActorOf(actor), workspaceId: ws,
      action: 'budget.changed', details: { from: before, to: after },
    });
    return after;
  }

  /** What the paid services cost in `month` (Claude's runs left out). */
  spent(ws: string, month: string = currentUtcMonth(this.now)): BudgetSpent {
    const rows = this.db.prepare(
      `SELECT provider, SUM(cost_usd) AS usd FROM workspace_usage WHERE workspace_id = ? AND month = ? AND provider != 'claude' GROUP BY provider`,
    ).all(ws, month) as Array<{ provider: PaidProvider; usd: number }>;
    const by = Object.fromEntries(rows.map((r) => [r.provider, round(r.usd)])) as Partial<Record<PaidProvider, number>>;
    const openai = by.openai ?? 0;
    const elevenlabs = by.elevenlabs ?? 0;
    const higgsfield = by.higgsfield ?? 0;
    const gemini = by.gemini ?? 0;
    const anthropic = by.anthropic ?? 0;
    return { total: round(openai + elevenlabs + higgsfield + gemini + anthropic), openai, elevenlabs, higgsfield, gemini, anthropic };
  }

  /** What one actor (e.g. `client:<id>`) cost in `month`, Claude's reported cost included. */
  costOfActor(ws: string, actorId: string, month: string = currentUtcMonth(this.now)): number {
    const r = this.db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM workspace_usage WHERE workspace_id = ? AND month = ? AND actor_id = ?')
      .get(ws, month, actorId) as { usd: number };
    return round(r.usd);
  }

  /** Claude's runs of `month` and the cost Claude Code reported: shown apart, never capped. */
  claudeUsage(ws: string, month: string = currentUtcMonth(this.now)): { runs: number; costUsd: number } {
    const r = this.db.prepare(
      `SELECT COUNT(*) AS runs, COALESCE(SUM(cost_usd), 0) AS usd FROM workspace_usage WHERE workspace_id = ? AND month = ? AND provider = 'claude'`,
    ).get(ws, month) as { runs: number; usd: number };
    return { runs: r.runs, costUsd: round(r.usd) };
  }

  private pendingOf(ws: string): Record<PaidProvider, number> {
    const out: Record<PaidProvider, number> = { openai: 0, elevenlabs: 0, higgsfield: 0, gemini: 0, anthropic: 0 };
    for (const r of this.pending.get(ws) ?? []) out[r.provider] += r.amount;
    return out;
  }

  /**
   * The paid gate: refused when the provider's or the total spend (plus the estimates still in flight) has reached its cap,
   * or when `estimatedUsd` would take it past the cap; a warning from 80%. A pass reserves the estimate (0 when unknown)
   * until `release()` (idempotent) frees it; each `record` of the same job and provider moves its cost from the
   * reservation to the spend meanwhile. Synchronous from end to end.
   */
  check(ws: string, provider: PaidProvider, estimatedUsd: number | null, opts: { jobId?: string } = {}): PaidGateResult {
    const est = typeof estimatedUsd === 'number' && Number.isFinite(estimatedUsd) && estimatedUsd >= 0 ? estimatedUsd : null;
    const caps = this.caps(ws);
    const spent = this.spent(ws);
    const pend = this.pendingOf(ws);
    const used: Record<'total' | PaidProvider, number> = {
      openai: spent.openai + pend.openai, elevenlabs: spent.elevenlabs + pend.elevenlabs, higgsfield: spent.higgsfield + pend.higgsfield,
      gemini: spent.gemini + pend.gemini, anthropic: spent.anthropic + pend.anthropic,
      total: spent.total + pend.openai + pend.elevenlabs + pend.higgsfield + pend.gemini + pend.anthropic,
    };
    let warn: { scope: BudgetScope | PaidProvider; percent: number; cap: number } | null = null;
    for (const scope of [provider, 'total'] as const) {
      const cap = capOf(caps, scope);
      if (cap === null) continue;
      const sofar = round(used[scope]);
      const fill = { scope: scopeLabel(scope), spent: usd(sofar), cap: usd(cap) };
      if (sofar >= cap) return { ok: false, code: 'budget-exceeded', message: t().platform.budgetExceeded(fill) };
      if (est !== null && round(sofar + est) > cap) {
        return { ok: false, code: 'budget-exceeded', message: t().platform.budgetWouldExceed({ ...fill, estimate: usd(est) }) };
      }
      const percent = Math.floor((round(sofar + (est ?? 0)) / cap) * 100);
      if (percent >= WARN_RATIO * 100 && (!warn || percent > warn.percent)) warn = { scope, percent, cap };
    }
    const reservation: Reservation = { provider, amount: est ?? 0, jobId: opts.jobId ?? null };
    const set = this.pending.get(ws) ?? new Set<Reservation>();
    this.pending.set(ws, set);
    set.add(reservation);
    return {
      ok: true,
      ...(warn ? { warn: t().platform.budgetWarn({ scope: scopeLabel(warn.scope), percent: warn.percent, cap: usd(warn.cap) }) } : {}),
      release: () => { this.free(ws, reservation); },
    };
  }

  private free(ws: string, r: Reservation): void {
    const set = this.pending.get(ws);
    if (!set?.delete(r)) return;
    if (set.size === 0) this.pending.delete(ws);
  }

  /**
   * A usage record of one of the workspace's projects (`ServerDeps.usageSink`). A paid one is added to the month's spend
   * (its cost is taken off its job's reservation, which its release then frees), audited as `service.call` and may cross a threshold (`budget.threshold`, once
   * per month, scope and percent). Claude's runs are stored as provider `claude` and nothing else.
   */
  record(ws: string, record: UsageRecord, actor: PlatformActor | null, project: string | null = null): void {
    const paidRun = isPaidRecord(record);
    const paid = paidRun ? paidUsageOf(record) : null;
    if (paidRun && !paid) return; // an older paid line whose provider is unknown: nothing to attribute
    const month = currentUtcMonth(this.now);
    // A cost that is not a finite number counts as 0: NaN must not throw in the sink, Infinity must not block the month.
    const raw = record.costUsd;
    const cost = typeof raw === 'number' && Number.isFinite(raw) ? round(Math.max(0, raw)) : 0;
    this.db.prepare(
      `INSERT INTO workspace_usage (workspace_id, month, provider, cost_usd, kind, project, job_id, actor_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(ws, month, paid?.provider ?? 'claude', cost, record.kind, project, record.jobId, actor?.userId ?? null, this.now());
    if (!paid) return;

    // The cost moves from the job's reservation to the spend: a pass that covers several records (a localize voice batch,
    // a transcription billed by pieces) keeps what is left of its estimate until its release.
    for (const r of this.pending.get(ws) ?? []) {
      if (r.jobId === record.jobId && r.provider === paid.provider) { r.amount = round(Math.max(0, r.amount - cost)); break; }
    }
    this.audit.append({
      ...(actor ? auditActorOf(actor) : { actorType: 'system' as const, actorId: null, actorLabel: 'system' }), workspaceId: ws,
      action: 'service.call', target: paid.provider, costUsd: cost,
      details: {
        provider: paid.provider, service: paid.service, model: paid.model, costUsd: cost, project, job: record.jobId,
        ...(record.confirmedBy ? { confirmedBy: record.confirmedBy } : {}),
      },
    });
    this.thresholds(ws, month, paid.provider);
  }

  /**
   * One `/llm` call of a service client: a `workspace_usage` row of kind `llm` (no project; the call id as job, the client as
   * actor), the cost moved off the call's reservation, `service.call` audited and the thresholds checked. Gemini and Anthropic
   * have no cap of their own (only the total counts them); OpenAI spend counts against the OpenAI cap as well as the total.
   */
  recordLlm(ws: string, r: { provider: 'gemini' | 'anthropic' | 'openai'; model: string; costUsd: number; callId: string; actorId: string; actor: ReturnType<typeof auditActorOf> }): void {
    const month = currentUtcMonth(this.now);
    const cost = Number.isFinite(r.costUsd) ? round(Math.max(0, r.costUsd)) : 0;
    this.db.prepare(
      `INSERT INTO workspace_usage (workspace_id, month, provider, cost_usd, kind, project, job_id, actor_id, at) VALUES (?, ?, ?, ?, 'llm', NULL, ?, ?, ?)`,
    ).run(ws, month, r.provider, cost, r.callId, r.actorId, this.now());
    for (const p of this.pending.get(ws) ?? []) {
      if (p.jobId === r.callId && p.provider === r.provider) { p.amount = round(Math.max(0, p.amount - cost)); break; }
    }
    this.audit.append({
      ...r.actor, workspaceId: ws,
      action: 'service.call', target: r.provider, costUsd: cost,
      details: { provider: r.provider, service: 'llm', model: r.model, costUsd: cost, project: null, job: r.callId },
    });
    this.thresholds(ws, month, r.provider);
  }

  /** `budget.threshold` for each capped scope the spend has reached 80% / 100% of, once per month, scope and percent. */
  private thresholds(ws: string, month: string, provider: PaidProvider): void {
    const caps = this.caps(ws);
    const spent = this.spent(ws, month);
    for (const scope of [provider, 'total'] as const) {
      const cap = capOf(caps, scope);
      if (cap === null || cap <= 0) continue;
      for (const percent of [80, 100] as const) {
        if (spent[scope] < round((cap * percent) / 100)) continue;
        const seen = this.db.prepare(
          `SELECT 1 FROM audit_log WHERE workspace_id = ? AND action = 'budget.threshold' AND target = ?
             AND json_extract(details_json, '$.month') = ? AND json_extract(details_json, '$.percent') = ? LIMIT 1`,
        ).get(ws, scope, month, percent);
        if (seen) continue;
        this.audit.append({
          actorType: 'system', actorLabel: 'system', workspaceId: ws, action: 'budget.threshold', target: scope,
          details: { scope, percent, month },
        });
      }
    }
  }

  /** `GET /api/w/:id/budget`. */
  view(ws: string): BudgetView {
    const caps = this.caps(ws);
    const month = currentUtcMonth(this.now);
    const spent = this.spent(ws, month);
    const blocked: BudgetScope[] = [];
    let warn = false;
    for (const scope of SCOPE_ORDER) {
      const cap = capOf(caps, scope);
      // A cap of 0 means the scope is disabled (the gate refuses every call): nothing to warn about, nothing used up.
      if (cap === null || cap <= 0) continue;
      if (spent[scope] >= cap) blocked.push(scope);
      if (spent[scope] >= round(cap * WARN_RATIO)) warn = true;
    }
    return { caps, spent, month, warn, blocked, claude: this.claudeUsage(ws, month) };
  }
}
