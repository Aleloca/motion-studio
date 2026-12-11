import type { ApprovalDecision, ApprovalRequest, Messages } from '@motion-studio/shared';
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError } from '../api.ts';
import { formatNumber, useLocale, useT } from '../i18n.tsx';
import { collapse, enter, pulse } from '../motion/index.ts';
import { Button, CountdownRing, Icon, Tag, toast } from '../ui/index.ts';
import { message } from '../errors.ts';
import { explanationView, RiskChips } from './RiskChips.tsx';
import { ruleLabel } from './ruleLabel.ts';
import { PaidBatchCard } from '../screens/creative/PaidBatchCard.tsx';
import { QuestionCard } from './QuestionCard.tsx';
import { useMayActOnJob } from '../platform/role.tsx';
import { ShellContext } from '../shell/ShellContext.tsx';

/**
 * Lengths at which the core cuts the detail, mirrored from packages/core/src/approvals/broker.ts (`describeRequest`
 * cuts a generic tool's JSON input to 500 characters; `request` cuts every detail to 2000). At these lengths the card
 * says the text was shortened. Keep in sync with broker.ts.
 */
export const DETAIL_LIMITS = { tool: 500, any: 2000 } as const;
/** Lines that fit the command box before it scrolls (max-height in conversation.css). */
const VISIBLE_LINES = 10;

type Category = keyof Messages['web']['approvalUi']['kinds'];

/** Plain-language category of the request, from the tool the core reports (logic never reads the localized title). */
export function approvalCategory(a: Pick<ApprovalRequest, 'kind' | 'toolName'>): Category {
  // Server phase 5: a publication for the client reads like a provider card (its summary in plain view).
  if (a.kind === 'provider' || a.kind === 'publish') return 'provider';
  if (a.toolName === 'Bash') return 'command';
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(a.toolName)) return 'edit';
  if (a.toolName === 'Read') return 'read';
  if (a.toolName === 'WebFetch') return 'web';
  return 'tool';
}

const lineCount = (s: string) => s.replace(/\n$/, '').split('\n').length;
const ms = (iso: string) => new Date(iso).getTime();

export interface ApprovalCardProps {
  approval: ApprovalRequest;
  /** Where the request comes from (project · creative), shown under the title. */
  context?: string;
  /** The request is no longer pending: the card collapses (T15) and then calls `onGone`. */
  leaving?: boolean;
  onGone?(id: string): void;
}

/**
 * Approval card (spec §6.3, T8, T15). The detail is agent-controlled text: it is rendered as plain text only, never as
 * HTML, and always in full behind "Show command" (wrapped, with its line count and visible scrolling, point 6).
 */
export function ApprovalCard(props: ApprovalCardProps) {
  // Server phase 4, Task 9 (spec §10): only who started the agent, or an admin, answers; anyone else sees the request with
  // its buttons off and why (the server refuses them too: 403 `approval-not-yours`).
  const may = useMayActOnJob();
  const job = useContext(ShellContext)?.live.jobs[props.approval.jobId];
  const card = props.approval.kind === 'paid-batch' && props.approval.paidBatch ? <PaidBatchCard {...props} />
    // User note 8: the agent's AskUserQuestion is a question to answer, not a permission.
    : props.approval.kind === 'question' ? <QuestionCard {...props} />
      : <ToolApprovalCard {...props} />;
  if (may(job)) return card;
  return <NotYours>{card}</NotYours>;
}

/** A request someone else answers: shown, with every control off, and who may answer it. */
function NotYours({ children }: { children: ReactNode }) {
  const note = useT().web.platform.lock.notYours;
  return (
    <div className="ms-approval-notyours">
      <fieldset disabled className="ms-approval-watch">{children}</fieldset>
      <p className="ms-approval-notyours-note" role="note">{note}</p>
    </div>
  );
}

function ToolApprovalCard({ approval, context, leaving = false, onGone }: ApprovalCardProps) {
  const t = useT();
  const a = t.web.approvalUi;
  const locale = useLocale();
  const ref = useRef<HTMLDivElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const cmdId = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [decided, setDecided] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [overflows, setOverflows] = useState(false);
  const leavingRef = useRef(leaving);
  leavingRef.current = leaving;
  const onGoneRef = useRef(onGone);
  onGoneRef.current = onGone;

  // T8: enters from below, then two halo pulses (skipped if it starts leaving meanwhile).
  useLayoutEffect(() => {
    const el = ref.current;
    void enter(el, { y: 10 }).then(async () => {
      for (let i = 0; i < 2 && !leavingRef.current && el?.isConnected; i++) await pulse(el);
    });
  }, []);

  // T15: collapse when resolved; an approval that comes back is revived (the entrance cancels the collapse).
  const wasLeaving = useRef(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!leaving) {
      if (wasLeaving.current) {
        // Pending again (e.g. the decision did not take): it can be decided anew.
        setDecided(false);
        void enter(el, { y: 0, ms: 200 });
      }
      wasLeaving.current = false;
      return;
    }
    wasLeaving.current = true;
    let live = true;
    void collapse(el).then((finished) => {
      if (finished && live && leavingRef.current) onGoneRef.current?.(approval.id);
    });
    return () => { live = false; };
  }, [leaving, approval.id]);

  // Whether the opened command box scrolls (wrapped long lines count too); the line count covers jsdom/no layout.
  useEffect(() => {
    const pre = preRef.current;
    setOverflows(Boolean(pre && pre.scrollHeight > pre.clientHeight + 1));
  }, [open, approval.detail]);

  // What "Always here" allows, in the words the core saves with the rule (Project settings → Always allowed).
  const scope = approval.alwaysRule ? ruleLabel(approval.alwaysRule, t) : null;
  const scopeId = useId();
  const decide = async (d: ApprovalDecision) => {
    setBusy(true); setError(null);
    try {
      await api.decideApproval(approval.id, d);
      if (d === 'always' && scope) toast.show(a.alwaysSaved({ label: scope }), { tone: 'ok' });
      // The card leaves when the core confirms (approval_resolved); until then it cannot be decided twice.
      setDecided(true);
    } catch (e) {
      setError(e instanceof ApiError && e.status === 404 ? a.alreadyHandled : message(e));
    } finally { setBusy(false); }
  };

  const category = approvalCategory(approval);
  const provider = category === 'provider';
  const publish = approval.kind === 'publish';
  const lines = lineCount(approval.detail);
  const created = ms(approval.createdAt);
  const ttl = (ms(approval.expiresAt) - created) / 1000;
  const limit = category === 'tool' ? DETAIL_LIMITS.tool : DETAIL_LIMITS.any;
  const disabled = busy || decided || leaving;
  // Phase 8 (spec §4.6): the core's explanation replaces the generic title and the kind tag; without one (older core,
  // provider requests) the card is the Phase 7 card.
  const explained = explanationView(approval.explanation, t);
  const title = explained?.title || approval.title;

  return (
    <div ref={ref} role="group" aria-label={title} className="ms-approval" data-approval={approval.id}>
      <div className="ms-approval-head">
        <span className="ms-approval-dot" aria-hidden="true" />
        <b className="ms-approval-title">{title}</b>
        {Number.isFinite(created) && Number.isFinite(ttl) && ttl > 0 && <CountdownRing createdAt={created} ttlSec={ttl} />}
      </div>
      {context && <span className="ms-approval-context">{context}</span>}
      {provider
        ? <span className="ms-approval-text" style={publish ? { whiteSpace: 'pre-line' } : undefined}>{approval.detail}</span>
        : <span className="ms-approval-text">{a.describe[category]}</span>}
      <div className="ms-approval-chips">
        {explained && approval.explanation ? <RiskChips explanation={approval.explanation} /> : publish ? null : <Tag>{a.kinds[category]}</Tag>}
        {!provider && approval.detail && (
          <button type="button" className="ms-chip ms-approval-toggle" aria-expanded={open} aria-controls={cmdId} onClick={() => setOpen((o) => !o)}>
            <Icon name="code" size={11} />
            {category === 'command' ? (open ? a.hideCommand : a.showCommand) : (open ? a.hideDetails : a.showDetails)}
            <span className="ms-approval-lines">{a.lines({ count: lines })}</span>
          </button>
        )}
      </div>
      {explained && approval.agentReason ? <span className="ms-approval-reason">{a.agentSays({ reason: approval.agentReason })}</span> : null}
      {!provider && open && (
        <div id={cmdId} className="ms-approval-cmd">
          <pre ref={preRef} className="ms-approval-pre" tabIndex={0} aria-label={category === 'command' ? a.fullCommand : a.fullDetails}>{approval.detail}</pre>
          {(overflows || lines > VISIBLE_LINES) && <span className="ms-approval-note">{a.scrollMore}</span>}
          {approval.detail.length >= limit && <span className="ms-approval-note ms-warn">{a.shortened({ count: formatNumber(locale, limit) })}</span>}
          {approval.alwaysRule && <span className="ms-approval-note">{a.alwaysRule({ rule: approval.alwaysRule })}</span>}
        </div>
      )}
      <div className="ms-approval-actions">
        <Button size="sm" variant="ink" className="ms-grow" disabled={disabled} onClick={() => void decide('once')}>{publish ? a.publish : provider ? a.generate : a.allow}</Button>
        {approval.alwaysRule && <Button size="sm" variant="outline" disabled={disabled} title={approval.alwaysRule} aria-describedby={scopeId} onClick={() => void decide('always')}>{a.alwaysHere}</Button>}
        <Button size="sm" variant="ghost" disabled={disabled} onClick={() => void decide('deny')}>{a.deny}</Button>
      </div>
      {scope ? <span id={scopeId} className="ms-approval-scope">{a.alwaysScope({ label: scope })}</span> : null}
      {error && <p role="alert" className="ms-approval-error">{error}</p>}
    </div>
  );
}
