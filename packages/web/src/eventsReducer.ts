import type { AgentEvent, ApprovalRequest, BriefField, JobSummary, LanguageSetting, Locale, LockView, ServerMessage, VideoAnalysisView } from '@motion-studio/shared';
import { applyToday, applyUsage, keepJobUsage, partialAfterSnapshot, type JobUsage, type TodayUsage, type UsageTodayAction } from './usageLive.ts';

/**
 * `liveUsage`: the latest live usage estimate per job. Live `usage` events (up to one a second per job) are kept here,
 * latest only, never in `events`, so they cannot push real events out of the MAX_EVENTS window. The final usage
 * (`live: false`) is a regular event. An entry is dropped when the final usage arrives, when its job ends, and on a
 * snapshot unless the job is still running.
 * `jobUsage` and `today` are the token figures of usageLive.ts: per job (this session) and today's workspace total
 * (unset until the ledger's day total arrives: `usage-today`, fetched by useServerEvents after each snapshot).
 */
export interface EventsState { jobUsage?: Record<string, JobUsage>; /** Jobs whose usage misses runs this page did not see. */ partialUsage?: Record<string, true>; today?: TodayUsage; liveUsage?: Record<string, Extract<AgentEvent, { kind: 'usage' }>>; approvals: Record<string, ApprovalRequest>; jobs: Record<string, JobSummary>; events: Record<string, AgentEvent[]>; creativeTicks: Record<string, number>; projectTicks: Record<string, number>; /** Snapshots received (one per (re)connection): lets the UI tell restored state from new events. */ snapshots?: number; /** Unset until the first snapshot. */ language?: { locale: Locale; setting: LanguageSetting; systemLocale: Locale } | null;
  /**
   * Report 41: per creative job, the formats of the version it is writing whose check passed (`formatReady`), with that
   * version's number and the hash checked. Read only while the job runs; dropped when it ends and on a snapshot.
   */
  ready?: Record<string, Record<string, { n: number; hash: string }>>;
  /** Decision 1421: `brief-session` messages per project (the brief screen refetches its session on a change). */
  briefTicks?: Record<string, number>;
  /**
   * The recent `fill_brief`s of each project (`seq` grows with every fill; the last BRIEF_FILLS_KEPT): the brief screen joins
   * every fill of its session it has not taken yet (two fills between renders are both kept), applies the fields the agent wrote
   * and gives back the ones it rewrote on the user's request (`reclaimed`), after refetching the session.
   */
  briefFills?: Record<string, Array<{ sessionId: string; seq: number; written: BriefField[]; reclaimed: BriefField[] }>>;
  /**
   * Decision 1468: the latest view of each video's analysis received live, per project and file; `seq` (from `analysisSeq`,
   * which grows with every analysis message) lets a screen tell a view newer than its listing from an older one.
   */
  analyses?: Record<string, Record<string, { view: VideoAnalysisView; seq: number }>>;
  /** Decision 1478: per `project/creative`, the videos its first turn waits for (empty: the wait ended), with `seq`. */
  analysisWaits?: Record<string, { files: string[]; seq: number }>;
  analysisSeq?: number;
  /** Server phase 4 (spec §11): the locks received live, per `project/scope` (a freed lock is removed). */
  locks?: Record<string, LockView>;
  /** Server phase 5: `review` messages per `project/scope` (the Client tab reads its link again on a change). */
  reviewTicks?: Record<string, number>;
  /** Server phase 5: the client's decisions (`review` `sent`) received live, the last REVIEW_SENT_KEPT, `seq` growing (the toast). */
  reviewSent?: Array<{ project: string; scope: string; seq: number }> }
/** The client decisions kept (far more than can arrive between two renders). */
export const REVIEW_SENT_KEPT = 20;
/** The fills kept per project (far more than can arrive between two renders). */
export const BRIEF_FILLS_KEPT = 20;
export const initialEventsState: EventsState = { approvals: {}, jobs: {}, events: {}, creativeTicks: {}, projectTicks: {} };
const MAX_EVENTS = 2000;
const TERMINAL = new Set<JobSummary['state']>(['succeeded', 'failed', 'cancelled']);

function withoutLiveUsage(state: EventsState, jobId: string): EventsState['liveUsage'] {
  if (!state.liveUsage || !(jobId in state.liveUsage)) return state.liveUsage;
  const { [jobId]: _gone, ...rest } = state.liveUsage;
  return rest;
}

function withoutReady(state: EventsState, jobId: string): EventsState['ready'] {
  if (!state.ready || !(jobId in state.ready)) return state.ready;
  const { [jobId]: _gone, ...rest } = state.ready;
  return rest;
}

/** What the reducer takes: server messages, plus the day total the client fetches. */
export type EventsAction = ServerMessage | UsageTodayAction;

export function eventsReducer(state: EventsState, msg: EventsAction): EventsState {
  switch (msg.type) {
    case 'usage-today':
      return applyToday(state, msg);
    case 'snapshot':
      // A snapshot follows a (re)connection: anything may have changed meanwhile, so every open creative refetches.
      return {
        ...state,
        snapshots: (state.snapshots ?? 0) + 1,
        // Server phase 4, final review: the `lock` messages sent while disconnected were lost; every open screen reads its
        // lock again on this snapshot, so none of the old ones are kept.
        locks: {},
        jobs: Object.fromEntries(msg.jobs.map((j) => [j.id, j])),
        liveUsage: Object.fromEntries(Object.entries(state.liveUsage ?? {}).filter(([id]) => msg.jobs.some((j) => j.id === id && j.state === 'running'))),
        jobUsage: keepJobUsage(state.jobUsage, new Set(msg.jobs.map((j) => j.id))),
        // The core's list when it sends one (review C: a reloaded window sees the formats already ready), else what we had.
        ready: Object.fromEntries(Object.entries(msg.ready ?? state.ready ?? {}).filter(([id]) => msg.jobs.some((j) => j.id === id && j.state === 'running'))),
        partialUsage: partialAfterSnapshot(state.partialUsage, msg.jobs),
        approvals: Object.fromEntries((msg.approvals ?? []).map((a) => [a.id, a])),
        language: msg.locale ? { locale: msg.locale, setting: msg.languageSetting ?? 'system', systemLocale: msg.systemLocale ?? msg.locale } : state.language,
        creativeTicks: Object.fromEntries(Object.entries(state.creativeTicks).map(([k, v]) => [k, v + 1])),
        projectTicks: Object.fromEntries(Object.entries(state.projectTicks).map(([k, v]) => [k, v + 1])),
      };
    case 'locale':
      return { ...state, language: { locale: msg.locale, setting: msg.setting, systemLocale: msg.systemLocale } };
    case 'approval':
      return { ...state, approvals: { ...state.approvals, [msg.approval.id]: msg.approval } };
    case 'approval_resolved': {
      const { [msg.id]: _gone, ...rest } = state.approvals;
      return { ...state, approvals: rest };
    }
    case 'job':
      return { ...state, jobs: { ...state.jobs, [msg.job.id]: msg.job }, ...(TERMINAL.has(msg.job.state) ? { liveUsage: withoutLiveUsage(state, msg.job.id), ready: withoutReady(state, msg.job.id) } : {}) };
    case 'formatReady': {
      const { [msg.format]: _old, ...rest } = state.ready?.[msg.jobId] ?? {};
      const mine = msg.hash === null ? rest : { ...rest, [msg.format]: { n: msg.n, hash: msg.hash } };
      return { ...state, ready: { ...state.ready, [msg.jobId]: mine } };
    }
    case 'agent': {
      const e = msg.event;
      if (e.kind === 'usage' && e.live) return applyUsage({ ...state, liveUsage: { ...state.liveUsage, [msg.jobId]: e } }, msg.jobId, e);
      const list = [...(state.events[msg.jobId] ?? []), e];
      const liveUsage = e.kind === 'usage' ? withoutLiveUsage(state, msg.jobId) : state.liveUsage;
      const next = { ...state, liveUsage, events: { ...state.events, [msg.jobId]: list.length > MAX_EVENTS ? list.slice(-MAX_EVENTS) : list } };
      return e.kind === 'usage' ? applyUsage(next, msg.jobId, e) : next;
    }
    // Decision 1478: a creative's first turn waits for (or stopped waiting for) its videos' analyses: its chat refetches.
    case 'analysis-wait': {
      const key = `${msg.project}/${msg.creative}`;
      const seq = (state.analysisSeq ?? 0) + 1;
      return { ...state, analysisSeq: seq, analysisWaits: { ...state.analysisWaits, [key]: { files: msg.files, seq } },
        creativeTicks: { ...state.creativeTicks, [key]: (state.creativeTicks[key] ?? 0) + 1 } };
    }
    // Decision 1468: a video's analysis changed state (the library and the dialogs read it through useVideoAnalyses).
    case 'video-analysis': {
      const seq = (state.analysisSeq ?? 0) + 1;
      return { ...state, analysisSeq: seq, analyses: { ...state.analyses, [msg.project]: { ...state.analyses?.[msg.project], [msg.file]: { view: msg.view, seq } } } };
    }
    // A creative's subtitle sets changed: its detail (which lists them) refetches.
    case 'subtitles':
    case 'creative': {
      const key = `${msg.project}/${msg.creative}`;
      return { ...state, creativeTicks: { ...state.creativeTicks, [key]: (state.creativeTicks[key] ?? 0) + 1 } };
    }
    case 'project':
    case 'brand':
    case 'library':
      return { ...state, projectTicks: { ...state.projectTicks, [msg.project]: (state.projectTicks[msg.project] ?? 0) + 1 } };
    case 'brief-session': {
      const briefTicks = { ...state.briefTicks, [msg.project]: (state.briefTicks?.[msg.project] ?? 0) + 1 };
      if (!msg.fill) return { ...state, briefTicks };
      const seq = Math.max(0, ...Object.values(state.briefFills ?? {}).flat().map((f) => f.seq)) + 1;
      const list = [...(state.briefFills?.[msg.project] ?? []), { sessionId: msg.sessionId, seq, written: msg.fill.written, reclaimed: msg.fill.reclaimed ?? [] }];
      return { ...state, briefTicks, briefFills: { ...state.briefFills, [msg.project]: list.slice(-BRIEF_FILLS_KEPT) } };
    }
    case 'lock': {
      const { [`${msg.project}/${msg.scope}`]: _old, ...rest } = state.locks ?? {};
      return { ...state, locks: msg.lock ? { ...rest, [`${msg.project}/${msg.scope}`]: msg.lock } : rest };
    }
    case 'review': {
      // Server phase 5: the Client tab of that group reads its link again; a client's decision is also announced (a toast).
      const key = `${msg.project}/${msg.scope}`;
      const reviewTicks = { ...state.reviewTicks, [key]: (state.reviewTicks?.[key] ?? 0) + 1 };
      if (msg.event !== 'sent') return { ...state, reviewTicks };
      const seq = (state.reviewSent?.at(-1)?.seq ?? 0) + 1;
      return { ...state, reviewTicks, reviewSent: [...(state.reviewSent ?? []), { project: msg.project, scope: msg.scope, seq }].slice(-REVIEW_SENT_KEPT) };
    }
  }
}

export function sessionIdOf(events: AgentEvent[]): string | undefined {
  let id: string | undefined;
  for (const e of events) {
    if (e.kind === 'session') id = e.sessionId;
    if (e.kind === 'result' && e.sessionId) id = e.sessionId;
  }
  return id;
}
