import type { PaidBatch, PaidProvider, PlatformActor, WorkspaceSettings } from '@motion-studio/shared';
import { ProviderError } from '../providers/http.ts';
import { t } from '../i18n.ts';
import { CodedError } from '../workspace-store.ts';
import type { ApprovalBroker } from './broker.ts';
import { isAllowedRule, PermissionsStore } from './permissions-store.ts';

/**
 * What a paid action needs to ask: the job it runs in (the agent's bridge context or a core job) and its abort signal.
 * `automatic` (service API): the job is an automatic project's (a turn's bridge context says so), with its spending cap.
 */
export interface PaidContext { jobId: string; projectSlug: string; projectDir: string; creativeSlug: string | null; signal: AbortSignal; readonly automatic?: { readonly maxUsd?: number } }

/**
 * Service API (spec §5): the next paid call of an automatic job would take its spend over the job's cap (`maxUsd`). Nothing
 * was paid: the job ends `needs_confirmation`, and `estimatedUsd` (the call's estimate) tells the client what it needs.
 */
export class JobNeedsConfirmation extends Error {
  constructor(public estimatedUsd: number) {
    super(`This paid call (about $${estimatedUsd.toFixed(2)}) would take the job over its spending cap: the job ends here and asks for a higher cap.`);
    this.name = 'JobNeedsConfirmation';
  }
}

/**
 * Who a job acts for, as the automatic mode reads it: `client` (a service client's request started it), `person` (someone
 * signed in), `none` (no actor: the desktop app, or the core's own work such as a settle hook).
 */
export type JobParty = 'client' | 'person' | 'none';

/**
 * Service API (spec §5): whether nobody can answer for job `c`. A job whose context says so (an automatic turn) is; else
 * the project must be automatic AND the job not a person's (people never run jobs in a client's project: final review I1,
 * said here too). A failed project lookup counts as automatic only for a client's job (M1): a person's paid card never
 * goes missing on a database error.
 */
export async function automaticJob(
  deps: { automaticProject?: (p: { projectSlug: string; projectDir: string }) => Promise<boolean>; jobParty?: (jobId: string) => JobParty },
  c: { jobId: string; projectSlug: string; projectDir: string; readonly automatic?: unknown },
): Promise<boolean> {
  if (c.automatic !== undefined) return true;
  const party = deps.jobParty?.(c.jobId) ?? 'none';
  if (party === 'person' || !deps.automaticProject) return false;
  return deps.automaticProject(c).catch(() => party === 'client');
}

/** What the paid path knows about automatic projects; absent (single-user, tests): no project is automatic. */
export interface AutomaticPaidDeps {
  /** Whether the project is automatic (fail closed: either record says so). */
  automaticProject?: (p: { projectSlug: string; projectDir: string }) => Promise<boolean>;
  /** Who each job acts for (`automaticJob`); absent: nobody (the desktop app). */
  jobParty?: (jobId: string) => JobParty;
  /**
   * What the job has spent so far on paid services, its children included (`jobCostUsd` with `paidOnly`: the agent's own
   * Claude lines are not capped): read only for a job with a cap.
   */
  jobSpentUsd?: (c: PaidContext) => Promise<number>;
}

/** The estimates of the capped calls confirmed and not over yet, by job: counted as spent until their line is written. */
const inFlight = new Map<string, number>();
const addInFlight = (jobId: string, usd: number) => {
  const n = (inFlight.get(jobId) ?? 0) + usd;
  if (n > 1e-9) inFlight.set(jobId, n); else inFlight.delete(jobId);
};

/**
 * Service API: the cap of an automatic job, checked before anything is asked or paid. `estimatedUsd` plus what the job has
 * spent on paid services (its ledger lines and children's, and the capped calls still running) over `maxUsd` throws
 * JobNeedsConfirmation. The call's estimate is reserved first, synchronously, and the other calls in flight are read with it:
 * two calls checked at once never both see the room only one of them fits in. An unknown estimate under a cap is refused
 * (never guessed). Returns what to give back once the call is over.
 */
async function checkCap(deps: AutomaticPaidDeps, c: PaidContext, maxUsd: number, estimatedUsd: number | null): Promise<() => void> {
  if (estimatedUsd === null) throw new ProviderError(403, 'The cost of this paid call is unknown, so it cannot be checked against the job\'s spending cap: do without it.');
  addInFlight(c.jobId, estimatedUsd);
  let done = false;
  const undo = () => { if (!done) { done = true; addInFlight(c.jobId, -estimatedUsd); } };
  const others = (inFlight.get(c.jobId) ?? 0) - estimatedUsd;
  try {
    const spent = await deps.jobSpentUsd?.(c) ?? 0;
    if (others + spent + estimatedUsd > maxUsd + 1e-9) throw new JobNeedsConfirmation(estimatedUsd);
  } catch (err) { undo(); throw err; }
  return undo;
}

/** What the platform's paid gate answers (`ServerDeps.paidGate`): go on (maybe with a warning, and a pass to release), or refuse. */
export type PaidGateResult = { ok: true; warn?: string; release?: () => void } | { ok: false; code: 'budget-exceeded'; message: string };
/**
 * The gate as the core's paid paths call it: the job the call runs in (the core names its actor from it) and what is about to
 * be paid. `operation` is the confirmation rule (`provider:openai-images`) or `transcription:<provider>`. `actor`: named only
 * by a caller that knows it better than the job (a check before the job exists); absent, the job's.
 */
export type CorePaidGate = (e: { jobId: string; provider: PaidProvider; operation: string; estimatedUsd: number | null; actor?: PlatformActor | null }) => PaidGateResult;
/** What is about to be paid: the provider and the call's estimated cost in USD (null: unknown). */
export interface PaidCost { provider: PaidProvider; estimatedUsd: number | null }
/** A passed gate: its warning (if any) and the release the caller owes once the paid call has finished, failed or been cancelled. */
export interface PaidPass { warn?: string; release: () => void }

const NO_RELEASE = () => {};

/**
 * Asks the gate (when there is one): a refusal throws 409 `budget-exceeded` with the gate's message; a pass returns its
 * warning and a release that runs at most once. No gate: a pass with nothing to release.
 */
export function passPaidGate(gate: CorePaidGate | undefined, e: Parameters<CorePaidGate>[0]): PaidPass {
  if (!gate) return { release: NO_RELEASE };
  const r = gate(e);
  if (!r.ok) throw new CodedError(409, r.message, 'budget-exceeded');
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try { r.release?.(); } catch (err) { console.warn(`Motion Studio: the paid gate's release failed: ${(err as Error).message}`); }
  };
  return { ...(r.warn ? { warn: r.warn } : {}), release };
}

const providerOfRule = (rule: string): PaidProvider => (rule.includes('elevenlabs') ? 'elevenlabs' : 'openai');

/**
 * Asks the user before a paid provider call (when the setting is on and no per-project "Always" rule covers it). Shared by the
 * agent tools and the core-run Generate jobs, so both go through the same approval card and the same rules. `batch` (Phase 12):
 * several calls of one provider confirmed together on one `paid-batch` card; the same rule ("Always" for the provider's kind)
 * covers it, and "Always" on that card saves the same rule. Phase 15: a call of a job the broker `cover`s (a variant fan-out)
 * waits for that batch's decision instead of asking. Server phase 7: `preConfirmed` (a cost the person confirmed in their
 * Claude Code) skips the card; the gate still runs.
 */
export async function confirmPaid(deps: { approvals: ApprovalBroker; settings: () => Promise<WorkspaceSettings>; paidGate?: CorePaidGate } & AutomaticPaidDeps, c: PaidContext, rule: string, title: string, detail: string, batch?: PaidBatch, cost?: PaidCost, opts: { preConfirmed?: boolean } = {}): Promise<() => void> {
  // Service API (spec §5): an automatic project's paid call never raises a card (nobody would answer it); a job with a cap
  // is checked against it first, before the gate takes anything.
  const automatic = await automaticJob(deps, c);
  const maxUsd = c.automatic?.maxUsd;
  const uncap = automatic && maxUsd !== undefined ? await checkCap(deps, c, maxUsd, cost?.estimatedUsd ?? null) : null;
  // Server phase 2: the platform's gate (budgets) comes first, whatever the confirmation setting or a stored rule says: a
  // refusal ends the call before any card. Its pass is released here when the confirmation fails, else by the caller once
  // the paid call is over (the returned function).
  let pass: PaidPass;
  try {
    pass = passPaidGate(deps.paidGate, { jobId: c.jobId, provider: cost?.provider ?? providerOfRule(rule), operation: rule, estimatedUsd: cost?.estimatedUsd ?? null });
  } catch (err) { uncap?.(); throw err; }
  // Server phase 7: the person already confirmed this cost in their Claude Code (the plugin's `confirm: true`): the gate
  // only, no card. Service API: so does an automatic project's call (confirmed through the same path).
  if (uncap) return () => { pass.release(); uncap(); };
  if (opts.preConfirmed || automatic) return pass.release;
  try {
    await ask(deps, c, rule, title, pass.warn ? `${pass.warn}\n\n${detail}` : detail, batch);
  } catch (err) {
    pass.release();
    throw err;
  }
  return pass.release;
}

async function ask(deps: { approvals: ApprovalBroker; settings: () => Promise<WorkspaceSettings> }, c: PaidContext, rule: string, title: string, detail: string, batch?: PaidBatch): Promise<void> {
  const alive = () => { if (c.signal.aborted) throw new ProviderError(499, t().errors.jobCancelled); };
  if (!(await deps.settings()).confirmPaidProviders) return;
  // Decision 1126: a declined batch refuses even what a stored rule would allow, so the cover is read first.
  // Phase 15: a variant turn of a fan-out waits for the batch's one card (listed there with this rule); no card of its own.
  const covered = deps.approvals.coverOf?.(c.jobId, rule) ?? null;
  if (covered) {
    alive();
    let onAbort = () => {};
    const stopped = new Promise<false>((resolve) => { onAbort = () => resolve(false); c.signal.addEventListener('abort', onAbort, { once: true }); });
    let ok: boolean;
    try { ok = await Promise.race([covered, stopped]); } finally { c.signal.removeEventListener('abort', onAbort); }
    alive();
    if (!ok) throw new ProviderError(403, t().approvals.providerNotApproved);
    return;
  }
  // A stored rule counts only when it is one "Sempre" could have produced; an unreadable store means ask.
  if (isAllowedRule(rule) && await new PermissionsStore(c.projectDir).has(rule).catch(() => false)) return;
  // No await between the check and the request: a cancelled job must never leave a prompt behind.
  alive();
  const pending = deps.approvals.request({ jobId: c.jobId, projectSlug: c.projectSlug, projectDir: c.projectDir, creativeSlug: c.creativeSlug, kind: batch ? 'paid-batch' : 'provider', toolName: rule, input: {}, title, detail, ...(batch ? { paidBatch: batch } : {}) });
  const onAbort = () => deps.approvals.cancelJob(c.jobId);
  c.signal.addEventListener('abort', onAbort, { once: true });
  let decision: Awaited<typeof pending>['decision'];
  try { ({ decision } = await pending); } finally { c.signal.removeEventListener('abort', onAbort); }
  alive();
  if (decision !== 'once' && decision !== 'always') throw new ProviderError(403, t().approvals.providerNotApproved);
}
