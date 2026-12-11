// Brand page side column: proposal ready, live analysis, sources, brand health and the analyses so far.
import { shownTotal, type BrandOverview, type BrandPhase, type BrandProposal, type BrandSource, type JobSummary, type ProposalActivity } from '@motion-studio/shared';
import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api } from '../api.ts';
import { ApprovalCard } from '../components/ApprovalCard.tsx';
import { CommandRowView } from '../components/Conversation.tsx';
import { commandLog, webExplainContext, WorkspacePathContext } from '../components/commandLog.ts';
import type { EventsState } from '../eventsReducer.ts';
import { formatWhen, relativeTime, useLocale, useT } from '../i18n.tsx';
import { enter } from '../motion/index.ts';
import { Button, cx, Icon, Input, Popover, Segmented, Spinner, toast, Typing } from '../ui/index.ts';
import { analysisPhases, analysisSteps, folderName, healthChecks, hostOf, normalizeUrl, type HealthId, type PhaseState } from './brandModel.ts';
import { KEEPALIVE, deferRemoval, flushDeferred, isPendingRemoval, removalKey, settledDeferred, usePendingRemovals } from './deferred.ts';
import { useLockFlush } from '../platform/locks.tsx';
import { isActive, useBrand, useAppear, type SectionId } from './brandContext.tsx';
import { message } from './common.tsx';
import { useMayActOnJob, useReadOnly } from '../platform/role.tsx';
import { CodebaseSourceForm } from './brand/CodebaseSourceForm.tsx';
import { formatTokens, TokenCount } from '../shell/Tokens.tsx';
import { jobLiveTokens, jobUsagePartial } from '../usageLive.ts';

/** An analysis' tokens from its proposal; null for proposals from before usage tracking. */
const proposalTokens = (p: BrandProposal) => (p.usage ? shownTotal(p.usage.tokens) : null);
/* ---------- side column: analysis, sources, health, history ---------- */

/** Notes the core attached to an analysis job (no sandbox, codebases left out or changed…), already localized. */
export function AnalysisNotes({ job }: { job: JobSummary | undefined }) {
  const c = useT().web.brand.codebase;
  if (!job || job.kind !== 'brand-analysis' || !job.notes?.length) return null;
  return (
    <section className="ms-bsources" aria-label={c.notesTitle}>
      <span className="ms-cap">{c.notesTitle}</span>
      <ul className="ms-bnotes ms-bsmall-text">{job.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
    </section>
  );
}

/**
 * "N commands ran in the sandbox · M approved by you · Details" for one analysis (brand transparency, count work): every
 * Bash call of the proposal's log, counted like a creative turn (see commandLog.ts); Details opens the same compact rows
 * as Activity details. Nothing for proposals without a log (older ones), when no command ran, or when the call fails.
 */
export function ProposalAutoLine({ project, proposalId }: { project: string; proposalId: string }) {
  const t = useT();
  const c = t.web.chat;
  const h = t.web.brand.history;
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [activity, setActivity] = useState<ProposalActivity | null>(null);
  const workspace = useContext(WorkspacePathContext);
  useEffect(() => {
    let alive = true;
    Promise.resolve().then(() => api.getProposalActivity(project, proposalId)).then((a) => { if (alive) setActivity(a); }, () => {});
    return () => { alive = false; };
  }, [project, proposalId]);
  const log = useMemo(() => (activity?.hasLog && Array.isArray(activity.entries)
    // A finished analysis, unless the log was cut (then a call without a result may simply be past the cut).
    ? commandLog(activity.entries.map((e) => e.event), webExplainContext(workspace, project), { finished: !activity.truncated, sandboxedHint: activity.sandboxed })
    : null), [activity, workspace, project]);
  if (!activity?.hasLog || !log || log.ran === 0) return null;
  return (
    <span className="ms-bauto">
      <Icon name={log.sandboxed ? 'shield' : 'terminal'} size={12} />
      <span id={id}>{c.commandsRan({ count: log.ran, approved: log.approved, sandbox: log.sandboxed, attempted: log.attempted, atLeast: activity.truncated })}</span>
      <span aria-hidden="true">·</span>
      <Button ref={anchor} size="sm" variant="ghost" className="ms-bauto-details" aria-describedby={id} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{c.autoDetails}</Button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={anchor} placement="bottom-end" width={360} label={h.autoTitle}>
        <div className="ms-bauto-pop">
          <b>{h.autoTitle}</b>
          <ul className="ms-convo-log">{log.rows.map((r) => <CommandRowView key={r.key} row={r} />)}</ul>
          {activity.truncated ? <p className="ms-muted">{h.autoTruncated}</p> : null}
        </div>
      </Popover>
    </span>
  );
}

export function ProposalReady({ project, proposal, onReview }: { project: string; proposal: BrandProposal; onReview(): void }) {
  const t = useT();
  const a = t.web.brand.analysis;
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { void enter(ref.current, { y: 8 }); }, []);
  const count = proposal.changes.length + (proposal.guidelines ? 1 : 0);
  // Server phase 4, Task 9: read-only, the proposal is announced, not reviewed (reviewing applies it).
  const readOnly = useReadOnly();
  return (
    <div className="ms-bready" ref={ref}>
      <span className="ms-bready-icon" aria-hidden="true"><Icon name="sparkle" size={15} /></span>
      <span className="ms-bready-text"><b>{a.readyTitle}</b><span className="ms-muted">{a.readySub({ count })}</span>
        <TokenCount tokens={proposalTokens(proposal)} className="ms-btokens" />
        <ProposalAutoLine project={project} proposalId={proposal.id} /></span>
      {readOnly ? null : <Button variant="ink" size="sm" onClick={onReview}>{a.review}</Button>}
    </div>
  );
}

export function AnalysisCard({ job, live }: { job: JobSummary; live: EventsState }) {
  const t = useT();
  const a = t.web.brand.analysis;
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => { void enter(ref.current, { y: 8 }); }, []);
  const steps = analysisSteps(live.events[job.id]);
  const phases = analysisPhases(live.events[job.id]);
  const approvals = Object.values(live.approvals).filter((x) => x.jobId === job.id);
  const [cancelling, setCancelling] = useState(false);
  // Server phase 4, Task 9: only who started the analysis, or an admin, stops it.
  const mayCancel = useMayActOnJob()(job);
  const cancel = () => {
    setCancelling(true);
    api.cancelJob(job.id).then(() => toast.show(a.canceled), (e: unknown) => toast.show(message(e))).finally(() => setCancelling(false));
  };
  return (
    <section className="ms-banalysis" ref={ref} aria-labelledby="ms-banalysis-title">
      <div className="ms-brow">
        <Spinner decorative size={14} />
        <b id="ms-banalysis-title">{a.title}</b>
        <TokenCount tokens={jobLiveTokens(live, job.id)} live partial={jobUsagePartial(live, job.id)} className="ms-btokens" />
        {mayCancel ? <Button variant="ghost" size="sm" className="ms-bpush" loading={cancelling} onClick={cancel}>{a.cancel}</Button> : null}
      </div>
      {/* report_progress carries text only: the bar is indeterminate, never a made-up percentage. */}
      <div className="ms-bbar" role="progressbar" aria-label={a.progress} aria-busy="true"><i /></div>
      {phases ? <Phases phases={phases} /> : null}
      <ol className="ms-bsteps">
        {job.state === 'queued' ? <li className="ms-muted">{a.queued}</li> : null}
        {job.state === 'running' && !steps.length ? <li className="ms-muted">{a.starting}</li> : null}
        {steps.map((s, i) => <Step key={`${i}:${s}`} text={s} done={i < steps.length - 1} />)}
      </ol>
      {job.state === 'running' ? <span className="ms-brow ms-muted ms-bworking"><Typing label={a.working} />{a.working}</span> : null}
      {approvals.map((x) => <ApprovalCard key={x.id} approval={x} />)}
    </section>
  );
}

/** The analysis phases as a stepper: completed (check), current (marked as the current step), pending. */
function Phases({ phases }: { phases: Array<{ phase: BrandPhase; state: PhaseState }> }) {
  const t = useT();
  const a = t.web.brand.analysis;
  return (
    <ol className="ms-bphases" aria-label={a.phasesLabel}>
      {phases.map(({ phase, state }) => (
        <li key={phase} className="ms-bphase" data-state={state} aria-current={state === 'current' ? 'step' : undefined}>
          <span className="ms-bphase-mark" aria-hidden="true">{state === 'done' ? <Icon name="check" size={10} strokeWidth={2.4} /> : <i />}</span>
          <span>{a.phases[phase]}</span>
          <span className="ms-sr">{`: ${a.phaseState[state]}`}</span>
        </li>
      ))}
    </ol>
  );
}

function Step({ text, done }: { text: string; done: boolean }) {
  const ref = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => { void enter(ref.current, { y: 6 }); }, []);
  return (
    <li ref={ref} className={cx('ms-bstep', done && 'ms-done')}>
      <span className="ms-bstep-mark" aria-hidden="true">{done ? <Icon name="check" size={12} strokeWidth={2.2} /> : <i />}</span>
      <span>{text}</span>
    </li>
  );
}

export function AnalysisFailure({ job, proposals, onRetry }: { job: JobSummary | undefined; proposals: BrandProposal[]; onRetry(): void }) {
  const t = useT();
  const a = t.web.brand.analysis;
  const { slug } = useBrand();
  const [busy, setBusy] = useState(false);
  const readOnly = useReadOnly();
  // A failed analysis stays visible only until a newer proposal exists (a later analysis succeeded).
  if (!job || job.state !== 'failed' || proposals.some((p) => p.createdAt > job.createdAt)) return null;
  const text = job.kind === 'asset-description' ? t.web.labels.describeFailed({ error: job.error ?? null }) : a.failed({ error: job.error ?? '—' });
  const retry = () => {
    setBusy(true);
    flushDeferred().then(() => api.analyzeBrand(slug)).then(onRetry, (e: unknown) => toast.show(message(e))).finally(() => setBusy(false));
  };
  return (
    <div className="ms-bfailed" role="alert">
      <Icon name="warn" size={15} />
      <span>{text}</span>
      {job.kind === 'brand-analysis' && !readOnly ? <Button size="sm" loading={busy} onClick={retry}>{a.retry}</Button> : null}
    </div>
  );
}

export function Sources({ overview, job, reload, codebases = [] }: { overview: BrandOverview; job: JobSummary | undefined; reload(): void; codebases?: string[] }) {
  const t = useT();
  const s = t.web.brand.sources;
  const locale = useLocale();
  const { slug } = useBrand();
  const readOnly = useReadOnly();
  // Final review B2-I1: a source removed with Undo still on screen is deleted before the project's lock is given back.
  useLockFlush(() => settledDeferred((k) => k.startsWith(removalKey('brand-source', slug, ''))));
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [url, setUrl] = useState('');
  const [kind, setKind] = useState<'site' | 'code'>('site');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'add' | 'analyze' | null>(null);
  const active = isActive(job);
  const analyzing = active && job?.kind === 'brand-analysis';
  const describing = active && job?.kind === 'asset-description';
  // A source removed before this screen was opened again (Undo still running) stays hidden; once its delete goes out
  // the brand reloads.
  usePendingRemovals((keys) => {
    const gone = overview.sources.filter((x) => keys.includes(removalKey('brand-source', slug, x.id))).map((x) => x.id);
    if (!gone.length) return;
    setHidden((h) => new Set([...h, ...gone]));
    reload();
  });
  const sites = overview.sources.filter((x) => (x.kind === 'website' || x.kind === 'codebase') && !hidden.has(x.id) && !isPendingRemoval(removalKey('brand-source', slug, x.id)));
  const images = overview.sources.filter((x) => x.kind === 'image').length;
  const usable = sites.length + images > 0;
  const analyzedOnce = overview.sources.some((x) => x.lastAnalyzedAt);

  const addCodebase = async (path: string, note: string) => {
    await api.addBrandSource(slug, { kind: 'codebase', path, ...(note ? { note } : {}) });
    toast.show(t.web.brand.codebase.added, { tone: 'ok' });
    reload();
  };
  const add = async (e: FormEvent) => {
    e.preventDefault();
    const u = normalizeUrl(url);
    if (!u) { setError(s.invalidUrl); return; }
    setBusy('add'); setError(null);
    try {
      await api.addBrandSource(slug, { kind: 'website', url: u });
      setUrl('');
      toast.show(s.added, { tone: 'ok' });
      reload();
    } catch (err) { setError(message(err)); } finally { setBusy(null); }
  };
  const analyze = async () => {
    setBusy('analyze'); setError(null);
    try {
      // Sources being removed (Undo still on screen) are deleted first, so they are not analyzed.
      await flushDeferred();
      await api.analyzeBrand(slug);
      reload();
    } catch (err) { setError(message(err)); } finally { setBusy(null); }
  };
  const remove = (src: BrandSource) => {
    const name = src.kind === 'codebase' ? folderName(src.path ?? '') : hostOf(src.url);
    setHidden((h) => new Set(h).add(src.id));
    deferRemoval({
      text: src.kind === 'codebase' ? t.web.brand.codebase.removed({ name }) : s.removed({ host: name }), undoLabel: t.web.brand.undo,
      keys: [removalKey('brand-source', slug, src.id)],
      commit: () => api.removeBrandSource(slug, src.id, KEEPALIVE).then(reload),
      restore: () => setHidden((h) => { const n = new Set(h); n.delete(src.id); return n; }),
      onError: (err) => setError(message(err)),
    });
  };

  return (
    <section className="ms-bsources" aria-labelledby="ms-bsources-title">
      <span className="ms-cap" id="ms-bsources-title">{s.title}</span>
      {sites.map((src) => (
        <SourceRow key={src.id} src={src} onRemove={readOnly ? null : () => remove(src)}
          meta={analyzing ? s.inProgress : src.lastAnalyzedAt ? s.analyzedAt({ when: relativeTime(locale, src.lastAnalyzedAt) }) : s.never} live={analyzing} />
      ))}
      {!sites.length ? <span className="ms-muted ms-bsmall-text">{s.empty}</span> : null}
      {/* Server phase 4, Task 9: read-only, the sources are listed; adding, removing and analysing are not offered. */}
      {readOnly ? null : <>
      <Segmented label={t.web.brand.codebase.kindAria} value={kind} onChange={(k) => { setKind(k); setError(null); }}
        options={[{ value: 'site', label: t.web.brand.codebase.kindSite, icon: 'globe' }, { value: 'code', label: t.web.brand.codebase.kindCode, icon: 'code' }]} />
      {kind === 'site' ? (
        <form className="ms-brow ms-bnowrap" onSubmit={(e) => void add(e)}>
          <Input className="ms-grow ms-bsmall" value={url} aria-label={s.addLabel} placeholder={s.addPlaceholder} onChange={(e) => { setUrl(e.target.value); setError(null); }} />
          <Button type="submit" variant="ink" size="sm" loading={busy === 'add'} disabled={!url.trim()}>{s.add}</Button>
        </form>
      ) : <CodebaseSourceForm suggestions={codebases} taken={overview.sources.flatMap((x) => (x.path ? [x.path] : []))} submitLabel={t.web.brand.codebase.add} onSubmit={addCodebase} />}
      {error ? <span className="ms-bwarn" role="alert">{error}</span> : null}
      <span className="ms-muted ms-bsmall-text">{images ? s.images({ count: images }) : s.noImages}</span>
      <Button className="ms-bwide" loading={busy === 'analyze'} disabled={active || !usable} onClick={() => void analyze()}>
        <Icon name="refresh" size={14} strokeWidth={1.6} />{analyzedOnce ? s.analyzeAgain : s.analyze}
      </Button>
      {describing ? <span className="ms-muted ms-bsmall-text">{s.busyDescribe}</span> : !usable ? <span className="ms-muted ms-bsmall-text">{s.needSource}</span> : null}
      </>}
    </section>
  );
}

function SourceRow({ src, meta, live, onRemove }: { src: BrandSource; meta: string; live: boolean; /** Null read-only. */ onRemove: (() => void) | null }) {
  const t = useT();
  const s = t.web.brand.sources;
  const ref = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  useAppear(ref);
  const code = src.kind === 'codebase';
  const host = code ? folderName(src.path ?? '') : hostOf(src.url);
  return (
    <div className="ms-bsource" ref={ref}>
      <div className="ms-brow ms-bnowrap">
        <span className="ms-bsource-icon" aria-hidden="true"><Icon name={code ? 'code' : 'globe'} size={12} /></span>
        <b className="ms-ell" title={(code ? src.path : src.url) ?? undefined}>{host}</b>
        {onRemove ? <Button ref={more} variant="ghost" size="sm" icon className="ms-bpush" aria-label={code ? t.web.brand.codebase.actions({ name: host }) : s.actions({ host })} aria-expanded={open} onClick={() => setOpen(!open)}><Icon name="more" size={14} /></Button> : null}
      </div>
      {code ? <span className="ms-bsmall-text ms-muted ms-bsource-path">{src.path}</span> : null}
      {code && src.note ? <span className="ms-bsmall-text ms-muted">{src.note}</span> : null}
      <span className={cx('ms-bsmall-text', live ? 'ms-baccent' : 'ms-muted')}>{live ? <Spinner decorative size={10} /> : null}{meta}</span>
      <Popover open={open} onClose={() => setOpen(false)} anchor={more} width={180} placement="bottom-end">
        <div className="ms-bpop">
          <button type="button" className="ms-bmenu-row ms-danger" data-row onClick={() => { setOpen(false); onRemove?.(); }}><Icon name="trash" size={13} />{s.remove}</button>
        </div>
      </Popover>
    </div>
  );
}

const HEALTH_SECTION: Record<HealthId, SectionId> = { palette: 'colors', fonts: 'type', rules: 'voice', lightLogo: 'logos' };

/** Ruling R5: a checklist derived from the kit only; each item is a real pass/fail with the action that fixes it. */
export function Health() {
  const t = useT();
  const h = t.web.brand.health;
  const { kit, locked, go, upload } = useBrand();
  const checks = useMemo(() => healthChecks(kit), [kit]);
  return (
    <section className="ms-bhealth" aria-labelledby="ms-bhealth-title">
      <span className="ms-cap" id="ms-bhealth-title">{h.title}</span>
      <div className="ms-bhealth-list">
        {checks.map((c) => (
          <div key={c.id} className="ms-bhealth-row" data-state={c.ok ? 'ok' : 'todo'}>
            <span className={cx('ms-bhealth-dot', c.ok ? 'ms-ok' : 'ms-warn')} aria-hidden="true">{c.ok ? <Icon name="check" size={9} strokeWidth={2.4} /> : '!'}</span>
            <span className="ms-grow">{h[c.id]}<span className="ms-sr">{`: ${c.ok ? h.ok : h.todo}`}</span></span>
            {!c.ok ? (
              <button type="button" className="ms-blink-btn" disabled={locked && c.id === 'lightLogo'} onClick={() => (c.id === 'lightLogo' ? upload('light') : go(HEALTH_SECTION[c.id]))}>{h.fix[c.id]}</button>
            ) : null}
          </div>
        ))}
      </div>
    </section>
  );
}

/** The analyses so far (the API exposes proposals with their date and outcome; kit edits have no history). */
export function History({ project, proposals, undone }: { project: string; proposals: BrandProposal[]; undone: Set<string> }) {
  const t = useT();
  const h = t.web.brand.history;
  const locale = useLocale();
  if (!proposals.length) return null;
  const list = [...proposals].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 4);
  return (
    <section className="ms-bhistory" aria-labelledby="ms-bhistory-title">
      <b id="ms-bhistory-title">{h.title}</b>
      {list.map((p) => (
        <div key={p.id} className="ms-bhistory-item">
          <span className="ms-muted ms-bsmall-text">
            {`${formatWhen(locale, p.createdAt)} · ${p.status === 'applied' ? h.applied : p.status === 'discarded' ? h.discarded : h.open}${undone.has(p.id) ? ` · ${h.undone}` : ''}`}
            {p.usage ? <span className="ms-btokens">{` · ${t.web.usage.tokens({ count: formatTokens(locale, proposalTokens(p)!) })}`}</span> : null}
          </span>
          <ProposalAutoLine project={project} proposalId={p.id} />
        </div>
      ))}
    </section>
  );
}
