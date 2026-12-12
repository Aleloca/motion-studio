import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { answersFor, explainTool, paidBatchSchema, type AgentQuestion, type ApprovalDecision, type ApprovalKind, type ApprovalRequest, type ExplainContext, type Explanation, type PaidBatch, type QuestionAnswers, type ServerMessage } from '@motion-studio/shared';
import { isAcceptedCreativeSync } from '../creatives/creative-store.ts';
import { cleanAgentReason } from '../display-text.ts';
import { WorkspaceError } from '../workspace-store.ts';
import { PermissionsStore, ruleFor } from './permissions-store.ts';
import { t } from '../i18n.ts';

export interface ApprovalInput { jobId: string; projectSlug: string; projectDir: string; creativeSlug: string | null; kind: ApprovalKind; toolName: string; input: unknown; title?: string; detail?: string; /** Claude Code's `tool_use_id` of the call (already validated by the caller). */ toolUseId?: string;
  /** `paid-batch` requests only (Phase 12): the calls confirmed together, shown on the card. */
  paidBatch?: PaidBatch;
  /** `question` requests only (user note 8): the agent's questions, already validated (askUserQuestionInputSchema). */
  questions?: AgentQuestion[] }
/** `answers`: a `question` request the user answered (decision `once`): question text → answer, as Claude Code expects it. */
export interface ApprovalOutcome { decision: ApprovalDecision | 'expired' | 'cancelled'; answers?: Record<string, string> }

export function describeRequest(toolName: string, input: unknown): { title: string; detail: string } {
  const i = (input ?? {}) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === 'string' ? v : '');
  const a = t().approvals;
  if (toolName === 'Bash') return { title: a.runCommand, detail: s(i.command) };
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName)) return { title: a.editOutside, detail: s(i.file_path) };
  if (toolName === 'Read') return { title: a.readOutside, detail: s(i.file_path) };
  if (toolName === 'WebFetch') return { title: a.openPage, detail: s(i.url) };
  return { title: a.useTool({ tool: toolName === 'unknown' ? a.unknownTool : toolName }), detail: JSON.stringify(input ?? {}).slice(0, 500) };
}

export { cleanAgentReason };

/** Where an agent job's paths are judged: relative paths start in the project (the `claude` process cwd). */
export function explainContext(job: { projectDir: string; creativeSlug: string | null }, env: { home?: string; tmpDir?: string } = {}): ExplainContext {
  // A plain creative, a real variant sister or an orphan one (phase 15, decisions log 821, 833); never a hand-made `x~b`.
  const ok = job.creativeSlug !== null && isAcceptedCreativeSync(job.projectDir, job.creativeSlug);
  const workDir = ok ? join(job.projectDir, 'creatives', job.creativeSlug!, 'work') : undefined;
  return {
    projectDir: job.projectDir, cwd: job.projectDir, ...(workDir ? { workDir } : {}),
    home: env.home ?? homedir(), tmpDir: env.tmpDir ?? (process.env.TMPDIR || tmpdir()),
  };
}

/** The deterministic explanation of a tool call; null if the analysis itself fails (the card then shows the title). */
export function explainRequest(toolName: string, input: unknown, ctx: ExplainContext): Explanation | null {
  try { return explainTool(toolName, input, ctx); } catch { return null; }
}

interface Pending { request: ApprovalRequest; alwaysLabel: string; projectDir: string; resolve(o: ApprovalOutcome): void; timer: NodeJS.Timeout }

export class ApprovalBroker {
  private readonly items = new Map<string, Pending>();
  /**
   * Phase 15 (spec §3, "Servizi a pagamento"): the jobs of a variant fan-out whose paid calls wait for the fan-out's ONE
   * `paid-batch` decision instead of a card of their own. `rules`: the provider rules the card listed; `decision`: true once
   * approved, false when declined, expired or cancelled. Kept until the job ends (`uncover`).
   */
  private readonly covers = new Map<string, { rules: ReadonlySet<string> | 'all'; decision: Promise<boolean> }>();
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  /**
   * `configDir`: the folder no "Always" rule may cover nor contain (server phase 6, R10: the platform's `<dataDir>`, through
   * ServerDeps.rulesProtectedDir; required, there is no default config folder any more).
   */
  constructor(private readonly opts: { broadcast(m: ServerMessage): void; configDir: string; timeoutMs?: number; now?: () => Date; home?: string; tmpDir?: string }) {
    this.timeoutMs = opts.timeoutMs ?? 600_000;
    this.now = opts.now ?? (() => new Date());
  }

  /** What an agent job's tool call does, judged with this broker's home and temp folder. */
  explain(job: { projectDir: string; creativeSlug: string | null }, toolName: string, input: unknown): Explanation | null {
    return explainRequest(toolName, input, explainContext(job, this.opts));
  }

  request(input: ApprovalInput): Promise<ApprovalOutcome> {
    const question = input.kind === 'question';
    // A question is shown by its own card from `questions`: no JSON detail, no "Always" rule (user note 8).
    const described = question ? { title: t().approvals.questionTitle, detail: '' } : describeRequest(input.toolName, input.input);
    // Projects live directly in the workspace root.
    const always = question ? null : ruleFor(input.toolName, input.input, { configDir: this.opts.configDir, workspaceRoot: dirname(input.projectDir) });
    const created = this.now();
    // Agent tool calls only: provider confirmations are summarized by the core itself (title/detail).
    const agentTool = input.kind === 'tool';
    const explanation = agentTool ? this.explain(input, input.toolName, input.input) : null;
    const agentReason = agentTool ? cleanAgentReason((input.input as { description?: unknown } | null)?.description) : null;
    const request: ApprovalRequest = {
      id: randomUUID(), jobId: input.jobId, projectSlug: input.projectSlug, creativeSlug: input.creativeSlug, kind: input.kind,
      title: input.title ?? described.title, detail: (input.detail ?? described.detail).slice(0, 2000), toolName: input.toolName,
      alwaysRule: always?.rule ?? null, explanation, agentReason, ...(input.toolUseId ? { toolUseId: input.toolUseId } : {}),
      // Only on a batch, and only in its schema's shape: a card never carries anything else from the caller.
      ...(input.kind === 'paid-batch' && input.paidBatch ? { paidBatch: paidBatchSchema.parse(input.paidBatch) } : {}),
      ...(question ? { questions: input.questions ?? [] } : {}),
      createdAt: created.toISOString(), expiresAt: new Date(created.getTime() + this.timeoutMs).toISOString(),
    };
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.finish(request.id, 'expired'), this.timeoutMs);
      timer.unref();
      this.items.set(request.id, { request, alwaysLabel: always?.label ?? '', projectDir: input.projectDir, resolve, timer });
      this.opts.broadcast({ type: 'approval', approval: request });
    });
  }

  async decide(id: string, decision: ApprovalDecision): Promise<ApprovalRequest> {
    const item = this.items.get(id);
    if (!item) throw new WorkspaceError(404, t().errors.approvalNotFound);
    // A question is answered with `answer`; here it can only be left unanswered.
    if (item.request.kind === 'question' && decision !== 'deny') throw new WorkspaceError(400, t().errors.questionNeedsAnswer);
    // Claim the request synchronously, before any await: a concurrent decide() gets 404.
    this.items.delete(id);
    clearTimeout(item.timer);
    if (decision === 'always' && item.request.alwaysRule) {
      try {
        // Judged against the same folders as when the card was made (server phase 6: there is no default config folder).
        await new PermissionsStore(item.projectDir).add(item.request.alwaysRule, item.alwaysLabel, { configDir: this.opts.configDir, workspaceRoot: dirname(item.projectDir) });
      } catch (err) {
        // The user did approve this call: let it through once, but report that the rule was not saved.
        this.settle(item, 'once');
        throw err;
      }
    }
    this.settle(item, decision);
    return item.request;
  }

  /**
   * User note 8: the answer to a `question` request, one item per question (option indexes and the "Other" text). The labels
   * come from the questions the core validated, never from the browser. Answers that do not fit leave the card pending.
   */
  answer(id: string, given: QuestionAnswers): ApprovalRequest {
    const item = this.items.get(id);
    if (!item) throw new WorkspaceError(404, t().errors.approvalNotFound);
    if (item.request.kind !== 'question') throw new WorkspaceError(400, t().errors.invalidAnswer);
    const answers = answersFor(item.request.questions ?? [], given);
    if (!answers) throw new WorkspaceError(400, t().errors.invalidAnswer);
    this.items.delete(id);
    clearTimeout(item.timer);
    this.settle(item, 'once', answers);
    return item.request;
  }

  cancelJob(jobId: string) { for (const [id, i] of this.items) if (i.request.jobId === jobId) this.finish(id, 'cancelled'); }

  /** Phase 15: the paid calls of `jobId` under one of `rules` are decided by `decision` (a variant batch's card). */
  cover(jobId: string, rules: Iterable<string>, decision: Promise<boolean>): void { this.covers.set(jobId, { rules: new Set(rules), decision }); }
  /** Decision 1126: a declined variant batch: EVERY paid call of `jobId` is refused without a card (even under a stored "Always" rule), and its turn is told paid services are off. */
  coverOff(jobId: string): void { this.covers.set(jobId, { rules: 'all', decision: Promise.resolve(false) }); }
  paidOff(jobId: string): boolean { return this.covers.get(jobId)?.rules === 'all'; }
  uncover(jobId: string): void { this.covers.delete(jobId); }
  /** The batch decision that covers this paid call, or null: the call asks with a card of its own, as before phase 15. */
  coverOf(jobId: string, rule: string): Promise<boolean> | null {
    const c = this.covers.get(jobId);
    return c && (c.rules === 'all' || c.rules.has(rule)) ? c.decision : null;
  }
  cancelAll() { for (const id of [...this.items.keys()]) this.finish(id, 'cancelled'); }
  pending(): ApprovalRequest[] { return [...this.items.values()].map((i) => i.request); }

  private finish(id: string, decision: ApprovalOutcome['decision']) {
    const item = this.items.get(id);
    if (!item) return;
    this.items.delete(id);
    clearTimeout(item.timer);
    this.settle(item, decision);
  }

  private settle(item: Pending, decision: ApprovalOutcome['decision'], answers?: Record<string, string>) {
    item.resolve(answers ? { decision, answers } : { decision });
    const { toolUseId } = item.request;
    this.opts.broadcast({ type: 'approval_resolved', id: item.request.id, decision, ...(toolUseId ? { toolUseId } : {}) });
  }
}
