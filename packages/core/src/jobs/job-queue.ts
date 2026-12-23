import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { JobKind, JobSummary, JobWaitReason, PlatformActor } from '@motion-studio/shared';
import { t } from '../i18n.ts';
import type { Admission, JobGate } from './job-gate.ts';

/**
 * A job with the same key is queued or running. The message is localized and never names the key (final review I3: a key
 * holds the workspace path); the key stays on the error for logs and callers.
 */
export class JobConflictError extends Error {
  constructor(readonly key: string) {
    super(t().jobs.conflict);
    this.name = 'JobConflictError';
  }
}

/**
 * A rejection with this error is always 'cancelled' (signal aborted or not), and its message is kept as the job's `error`:
 * the job stopped before doing anything, for a reason the user should read (server phase 4: a run refused by a lock).
 */
export class JobCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobCancelledError';
  }
}

/** A rejection with this error is always 'failed', even when the job's signal was aborted. */
export class JobFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobFailedError';
  }
}

export interface JobSpec {
  /** The job's id, when the caller needs it before the job starts (Phase 13: a turn's user entry names it); default: a new UUID. */
  id?: string;
  key: string;
  kind: JobKind;
  label: string;
  /** The formats the job targets (creative turns, see JobSummary.formats); copied into the summary. */
  formats?: string[];
  /**
   * Outcome contract: resolving means the work completed ('succeeded'), even if an abort arrived late;
   * resolving to 'cancelled' reports an explicit cancellation; rejecting means 'failed', or 'cancelled'
   * when the signal was aborted (the rejection is taken to be caused by the abort) unless the error is a JobFailedError.
   */
  run: (signal: AbortSignal, jobId: string) => Promise<void | 'cancelled'>;
  /**
   * A separate lane with its own limit (`JobQueue` option `lanes`), e.g. `render`: its jobs never take the main slots, so a
   * long render never blocks an agent turn. Its queued jobs carry `queuePosition` (jobs of the lane ahead of them).
   */
  lane?: string;
  /**
   * Service API: called each time the gate refuses the job (its reason, and `until` for an account's reset). It must not
   * change the queue synchronously (defer: it is called while the queue pumps).
   */
  onGateRefusal?: (r: { reason: JobWaitReason; until?: number }) => void;
  /** Service API: called when the job is failed while still queued (`failQueued`; run() never starts). Errors are swallowed. */
  onFailedBeforeStart?: (error: string) => void | Promise<void>;
  /** Called when the job is cancelled while still queued (run() never starts). Errors are swallowed. The queue is pumped after it settles; a whenIdle() called after the cancel may resolve before the hook finishes. */
  onCancelledBeforeStart?: () => void | Promise<void>;
  /**
   * Phase 15: an extra limit shared by the jobs of one `group` (the turns of a variant group, at most two at once): a queued
   * job starts only while fewer than `limit` jobs of its group run, whatever room the queue has, and meanwhile it carries
   * `reason` as its `waitReason`. A blocked job never holds a slot: the jobs queued after it may start first. Absent: no
   * extra limit (every job before phase 15).
   */
  slot?: { group: string; limit: number; reason: JobWaitReason };
  /**
   * Phase 15: the job is held: it stays queued, with this `waitReason`, until `setHold(id, null)` releases it (the turns of a
   * variant run wait for their directions and for the paid-services card). A held job never holds a slot.
   */
  hold?: JobWaitReason;
  /**
   * Phase 3 of the single agent: the group turn this job is a helper of, and its variant (copied into the summary). Service
   * API: absent, the job enqueued inside another job's scope (its `run`, or `inJob`) is that job's child all the same
   * (`childrenOf`, a job's cost counts its children's), without the summary field the app reads as a helper's.
   */
  parentJobId?: string;
  variant?: string;
}

/** `actor`: who the job acts for (server phase 2), captured at `enqueue`; only its user id is in the summary (`startedBy`, Task 9). */
/** `release`: the gate's admission of a running job (server phase 4), given back when it ends. */
interface Entry { summary: JobSummary; spec: JobSpec; controller: AbortController; hold: JobWaitReason | null; actor: PlatformActor | null; release?: () => void }

/** The wait reasons only the gate gives (server phase 4): the queue's own pass clears them when the gate is not asked. */
const GATE_REASONS = new Set<JobWaitReason>(['server-queue', 'workspace-queue', 'claude-limit']);

const MAX_KEPT = 100;
/** Parents whose children `childrenOf` remembers (oldest forgotten first): kept longer than the jobs themselves. */
const MAX_PARENTS = 1000;
const ACTIVE = new Set(['queued', 'running']);
const MAX_CONCURRENCY = 8;

/** Integer in 1..8; a non-finite value keeps the previous one. */
function clampConcurrency(n: number, previous: number): number {
  if (!Number.isFinite(n)) return previous;
  return Math.min(MAX_CONCURRENCY, Math.max(1, Math.trunc(n)));
}

export class JobQueue {
  private concurrency: number;
  private readonly onUpdate?: (job: JobSummary) => void;
  private readonly entries: Entry[] = [];
  private idleWaiters: Array<() => void> = [];
  private settleWaiters: Array<{ id: string; resolve: (job: JobSummary) => void }> = [];

  private readonly lanes: Record<string, number>;
  private readonly actorScope?: AsyncLocalStorage<PlatformActor | null>;
  private readonly gate?: JobGate;
  private unsubscribeGate: (() => void) | null = null;
  /** The job whose code runs now (its `run`, or a call made for it with `inJob`): a job enqueued there is its child. */
  private readonly jobScope = new AsyncLocalStorage<string>();
  /** Service API: each job's children, by parent id (explicit `parentJobId` or the enclosing job). */
  private readonly children = new Map<string, string[]>();
  /** Service API: each child's parent (the reverse of `children`). */
  private readonly parents = new Map<string, string>();

  /**
   * `actorScope` (server phase 2, behind the platform): the scope that names who the current code acts for. A job keeps the
   * actor of the scope it is queued in (the request that started it; inside another job's run, that job's actor) and its
   * `run` executes inside a scope of that actor, whatever context happened to free its slot. Absent: no actors (single-user).
   *
   * `gate` (server phase 4, spec §17): the server's limits above the lanes. A job its lane would start asks the gate first;
   * refused, it stays queued with the gate's reason (`waitReason`, `queuePosition`, `waitUntil`, `estimateSec`) and leaves
   * the lane's slot to the jobs after it. A job that ends gives its admission back; the gate's `onChange` pumps the queue.
   * Absent: the lanes alone (single-user).
   */
  constructor(opts: {
    concurrency: number; onUpdate?: (job: JobSummary) => void; lanes?: Record<string, number>; actorScope?: AsyncLocalStorage<PlatformActor | null>;
    gate?: JobGate;
  }) {
    this.concurrency = clampConcurrency(opts.concurrency, 1);
    this.onUpdate = opts.onUpdate;
    this.actorScope = opts.actorScope;
    this.lanes = Object.fromEntries(Object.entries(opts.lanes ?? {}).map(([k, v]) => [k, clampConcurrency(v, 1)]));
    if (opts.gate) {
      this.gate = opts.gate;
      this.unsubscribeGate = opts.gate.onChange(() => this.pump());
    }
  }

  /** Stops listening to the gate (the core's close, once its jobs have settled). */
  close(): void {
    this.unsubscribeGate?.();
    this.unsubscribeGate = null;
  }

  enqueue(spec: JobSpec): JobSummary {
    if (this.entries.some((e) => e.spec.key === spec.key && ACTIVE.has(e.summary.state))) throw new JobConflictError(spec.key);
    const actor = this.actorScope?.getStore() ?? null;
    const id = spec.id ?? randomUUID();
    const parent = spec.parentJobId ?? this.jobScope.getStore();
    if (parent !== undefined && parent !== id) this.addChild(parent, id);
    const entry: Entry = {
      spec,
      hold: spec.hold ?? null,
      controller: new AbortController(),
      actor,
      summary: {
        id, key: spec.key, kind: spec.kind, label: spec.label, state: 'queued', createdAt: new Date().toISOString(),
        // Task 9: only the user id (never the label, an email), so the page knows who may stop it or answer for it.
        ...(actor ? { startedBy: actor.userId } : {}),
        ...(spec.formats ? { formats: [...spec.formats] } : {}),
        ...(spec.parentJobId ? { parentJobId: spec.parentJobId } : {}),
        ...(spec.variant ? { variant: spec.variant } : {}),
      },
    };
    this.entries.unshift(entry);
    this.trim();
    this.update(entry);
    // Service API (true deletion): a job of a project being purged never starts, whoever enqueues it (a settle hook, an
    // auto-run, a person's queued request, an analysis). It ends at once and cleans up as it would before its start: failed
    // with `onFailedBeforeStart` when it has one (an automatic turn records why), else cancelled with
    // `onCancelledBeforeStart` (a person's turn gets its status back and a note; a group turn's marker is cleared).
    const refused = this.guard?.(spec) ?? null;
    if (refused !== null) {
      if (spec.onFailedBeforeStart) this.failQueued(id, refused);
      else this.cancel(id);
      return { ...entry.summary };
    }
    this.pump();
    return { ...entry.summary };
  }

  private guard: ((spec: JobSpec) => string | null) | null = null;

  /** Service API: `guard(spec)` answers why a job must not start (its error), or null; the jobs enqueued from now on ask it. */
  setGuard(guard: ((spec: JobSpec) => string | null) | null): void { this.guard = guard; }

  cancel(id: string): boolean {
    const entry = this.entries.find((e) => e.summary.id === id);
    if (!entry || !ACTIVE.has(entry.summary.state)) return false;
    if (entry.summary.state === 'queued') {
      this.finish(entry, 'cancelled');
      Promise.resolve().then(() => this.jobScope.exit(() => this.runAs(null, () => entry.spec.onCancelledBeforeStart?.()))).catch(() => {}).finally(() => this.pump());
    } else {
      entry.controller.abort();
    }
    return true;
  }

  /**
   * Service API: ends a job that is still queued as `failed` with `error` (an automatic job past its deadline, or one that
   * could only start after it); run() never starts and `onFailedBeforeStart` cleans up. False for a job not queued.
   */
  failQueued(id: string, error: string): boolean {
    const entry = this.entries.find((e) => e.summary.id === id);
    if (!entry || entry.summary.state !== 'queued') return false;
    this.finish(entry, 'failed', error);
    Promise.resolve().then(() => this.jobScope.exit(() => this.runAs(null, () => entry.spec.onFailedBeforeStart?.(error)))).catch(() => {}).finally(() => this.pump());
    return true;
  }

  /**
   * Phase 15: holds a queued job with `reason` (it does not start, and says why), or releases it (`null`): it then starts as
   * soon as the queue and its slot group allow. False for an unknown job or one no longer queued.
   */
  setHold(id: string, reason: JobWaitReason | null): boolean {
    const entry = this.entries.find((e) => e.summary.id === id);
    if (!entry || entry.summary.state !== 'queued') return false;
    entry.hold = reason;
    if (reason && entry.summary.waitReason !== reason) { entry.summary.waitReason = reason; this.update(entry); }
    this.pump();
    return true;
  }

  /** Records agent-neutral details learnt while the job runs (e.g. the session id) and broadcasts them. */
  patch(id: string, fields: Partial<Pick<JobSummary, 'sessionId' | 'notes' | 'formats' | 'progress' | 'liveMessages' | 'export' | 'groupPhase'>>): void {
    const entry = this.entries.find((e) => e.summary.id === id);
    const same = (k: keyof typeof fields) => JSON.stringify(entry!.summary[k]) === JSON.stringify(fields[k]);
    if (!entry || (Object.keys(fields) as Array<keyof typeof fields>).every(same)) return;
    Object.assign(entry.summary, fields);
    // An absent value is removed, never kept as `undefined` (the summary's fields are optional).
    for (const k of Object.keys(fields) as Array<keyof typeof fields>) if (fields[k] === undefined) delete entry.summary[k];
    this.update(entry);
  }

  list(): JobSummary[] { return this.entries.map((e) => ({ ...e.summary })); }

  /** Service API: the jobs enqueued as `jobId`'s children (its helpers, or jobs enqueued inside its scope), oldest first. */
  childrenOf(jobId: string): string[] { return [...(this.children.get(jobId) ?? [])]; }

  /** Runs `fn` as code of job `jobId` (a bridge call of its agent): a job it enqueues is `jobId`'s child. */
  inJob<T>(jobId: string, fn: () => T): T { return this.jobScope.run(jobId, fn); }

  /**
   * Service API: makes `child` a child of `parent` (its cost counts in the parent's), when the link is not known from the
   * enqueue's scope: a clip resumed after a restart, the brief analyses an automatic turn waits for. Idempotent.
   */
  addChild(parent: string, child: string): void {
    if (parent === child) return;
    if (!this.parents.has(child)) {
      this.parents.set(child, parent);
      if (this.parents.size > MAX_PARENTS * 4) this.parents.delete(this.parents.keys().next().value!);
    }
    const list = this.children.get(parent);
    if (list) { if (!list.includes(child)) list.push(child); return; }
    this.children.set(parent, [child]);
    if (this.children.size > MAX_PARENTS) this.children.delete(this.children.keys().next().value!);
  }

  /** Service API: the job `jobId` is a child of (the first link made), or undefined. */
  parentOf(jobId: string): string | undefined { return this.parents.get(jobId); }

  /** Who the code running now acts for (the scope's actor; null without a scope or outside any). */
  currentActor(): PlatformActor | null { return this.actorScope?.getStore() ?? null; }

  /**
   * Runs `fn` as `actor`: a job it queues keeps that actor. For work started on someone's behalf from a context that is not
   * theirs (a queued request started when another user's turn ends). Without a scope: just `fn()`.
   */
  runAs<T>(actor: PlatformActor | null, fn: () => T): T { return this.actorScope ? this.actorScope.run(actor, fn) : fn(); }

  /** Who the job acts for (captured when it was queued): null for none, undefined for a job this queue does not know (any more). */
  actorOf(id: string): PlatformActor | null | undefined {
    const entry = this.entries.find((e) => e.summary.id === id);
    return entry ? entry.actor : undefined;
  }

  setConcurrency(n: number): void {
    this.concurrency = clampConcurrency(n, this.concurrency);
    this.pump();
  }

  /** The job's final summary once it is no longer queued or running (at once when it already ended); null for an unknown id. */
  whenSettled(id: string): Promise<JobSummary | null> {
    const entry = this.entries.find((e) => e.summary.id === id);
    if (!entry) return Promise.resolve(null);
    if (!ACTIVE.has(entry.summary.state)) return Promise.resolve({ ...entry.summary });
    return new Promise((resolve) => this.settleWaiters.push({ id, resolve }));
  }

  /**
   * Resolves when no job is queued or running. A HELD job (`hold`) is queued: it waits for its release (or a cancel), so this
   * does not resolve while one is held. The one caller that needs to end (the server's close) cancels every job first.
   */
  whenIdle(): Promise<void> {
    if (!this.entries.some((e) => ACTIVE.has(e.summary.state))) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  private laneOf(e: Entry): string | null { return e.spec.lane !== undefined && Object.hasOwn(this.lanes, e.spec.lane) ? e.spec.lane : null; }

  private pump(): void {
    for (const lane of [null, ...Object.keys(this.lanes)]) {
      const mine = this.entries.filter((e) => this.laneOf(e) === lane);
      const running = mine.filter((e) => e.summary.state === 'running').length;
      const waiting = mine.filter((e) => e.summary.state === 'queued').reverse();
      const limit = lane === null ? this.concurrency : this.lanes[lane]!;
      // Oldest first, as many as the lane has room for; a job whose group is full stays queued with its reason (phase 15).
      let free = Math.max(0, limit - running);
      const groups = new Map<string, number>();
      for (const e of this.entries) if (e.spec.slot && e.summary.state === 'running') groups.set(e.spec.slot.group, (groups.get(e.spec.slot.group) ?? 0) + 1);
      for (const entry of waiting) {
        const slot = entry.spec.slot;
        const blocked = slot !== undefined && (groups.get(slot.group) ?? 0) >= slot.limit;
        if (entry.hold) {
          // A held job is not offered to the gate: it must not keep a place there (it would hold up other workspaces).
          this.gate?.forget(entry.summary.id);
          if (entry.summary.waitReason !== entry.hold) { this.clearGateFields(entry); entry.summary.waitReason = entry.hold; this.update(entry); }
          continue;
        }
        if (!blocked && free > 0) {
          const admission: Admission = this.gate ? this.gate.admit({ id: entry.summary.id, kind: entry.spec.kind }) : { ok: true, release: () => {} };
          if (admission.ok) {
            free--;
            if (slot) groups.set(slot.group, (groups.get(slot.group) ?? 0) + 1);
            entry.release = admission.release;
            this.start(entry);
          } else {
            // Refused by the gate: queued with its reason, and the lane's slot stays free for the jobs after it.
            this.applyRefusal(entry, admission);
          }
          continue;
        }
        // Not offered (its group or its lane is full): it keeps no place at the gate.
        this.gate?.forget(entry.summary.id);
        const reason = blocked ? slot!.reason : undefined;
        if (entry.summary.waitReason === reason && !this.hasGateFields(entry)) continue;
        if (reason) entry.summary.waitReason = reason;
        else delete entry.summary.waitReason;
        this.clearGateFields(entry);
        this.update(entry);
      }
      if (lane === null) continue;
      // Queued jobs of a lane: how many of its jobs are ahead (running, or queued earlier). A job the gate refused shows the
      // gate's place instead.
      const ahead = mine.filter((e) => e.summary.state === 'running').length;
      waiting.filter((e) => e.summary.state === 'queued').forEach((e, i) => {
        if (e.summary.waitReason && GATE_REASONS.has(e.summary.waitReason)) return;
        if (e.summary.queuePosition === ahead + i) return;
        e.summary.queuePosition = ahead + i;
        this.update(e);
      });
    }
    if (!this.entries.some((e) => ACTIVE.has(e.summary.state))) {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      waiters.forEach((w) => w());
    }
  }

  /** A job the gate refused: its reason and the gate's details, broadcast only when they changed. */
  private applyRefusal(entry: Entry, r: Admission & { ok: false }): void {
    const s = entry.summary;
    const until = r.until !== undefined ? new Date(r.until).toISOString() : undefined;
    try { entry.spec.onGateRefusal?.({ reason: r.reason, ...(r.until !== undefined ? { until: r.until } : {}) }); } catch { /* a faulty listener must not strand the queue */ }
    if (s.waitReason === r.reason && s.queuePosition === r.position && s.waitUntil === until && s.estimateSec === r.estimateSec) return;
    s.waitReason = r.reason;
    if (r.position !== undefined) s.queuePosition = r.position; else delete s.queuePosition;
    if (until !== undefined) s.waitUntil = until; else delete s.waitUntil;
    if (r.estimateSec !== undefined) s.estimateSec = r.estimateSec; else delete s.estimateSec;
    this.update(entry);
  }

  private hasGateFields(entry: Entry): boolean {
    const s = entry.summary;
    return s.waitUntil !== undefined || s.estimateSec !== undefined || (s.waitReason !== undefined && GATE_REASONS.has(s.waitReason));
  }

  /** Drops what only the gate sets (its place, reset time and estimate); the lane's own position is set again after. */
  private clearGateFields(entry: Entry): void {
    const s = entry.summary;
    if (s.waitReason !== undefined && GATE_REASONS.has(s.waitReason)) { delete s.waitReason; delete s.queuePosition; }
    delete s.waitUntil;
    delete s.estimateSec;
  }

  private start(entry: Entry): void {
    entry.summary.state = 'running';
    delete entry.summary.queuePosition;
    delete entry.summary.waitReason;
    delete entry.summary.waitUntil;
    delete entry.summary.estimateSec;
    entry.summary.startedAt = new Date().toISOString();
    this.update(entry);
    const run = () => this.jobScope.run(entry.summary.id, () => entry.spec.run(entry.controller.signal, entry.summary.id));
    Promise.resolve().then(() => (this.actorScope ? this.actorScope.run(entry.actor, run) : run())).then(
      (outcome) => this.finish(entry, outcome === 'cancelled' ? 'cancelled' : 'succeeded'),
      (err: unknown) => err instanceof JobCancelledError
        ? this.finish(entry, 'cancelled', err.message, true)
        : this.finish(entry, entry.controller.signal.aborted && !(err instanceof JobFailedError) ? 'cancelled' : 'failed', err instanceof Error ? err.message : String(err)),
    ).finally(() => this.pump());
  }

  private finish(entry: Entry, state: 'succeeded' | 'failed' | 'cancelled', error?: string, keepError = false): void {
    // The gate's admission goes back (a running job), or its place in the gate's queue (a queued one).
    const release = entry.release;
    delete entry.release;
    if (release) { try { release(); } catch { /* a faulty gate must not strand the queue */ } }
    else if (entry.summary.state === 'queued') this.gate?.forget(entry.summary.id);
    entry.summary.state = state;
    delete entry.summary.queuePosition;
    delete entry.summary.waitReason;
    delete entry.summary.waitUntil;
    delete entry.summary.estimateSec;
    entry.summary.finishedAt = new Date().toISOString();
    if (error && (state === 'failed' || keepError)) entry.summary.error = error;
    this.update(entry);
    const mine = this.settleWaiters.filter((w) => w.id === entry.summary.id);
    if (mine.length > 0) {
      this.settleWaiters = this.settleWaiters.filter((w) => w.id !== entry.summary.id);
      for (const w of mine) w.resolve({ ...entry.summary });
    }
  }

  private update(entry: Entry): void {
    try {
      // In no one's scope: whatever the listener starts (e.g. a queue resumed when a translation ends) never takes the actor
      // of whoever happened to change this job (a request, another job's end).
      // Nor in any job's scope: a job it enqueues is nobody's child.
      if (this.onUpdate) this.jobScope.exit(() => this.runAs(null, () => this.onUpdate!({ ...entry.summary })));
    } catch {
      // Swallow listener errors to prevent stranding the queue
    }
  }

  private trim(): void {
    for (let i = this.entries.length - 1; i >= 0 && this.entries.length > MAX_KEPT; i--) {
      if (!ACTIVE.has(this.entries[i]!.summary.state)) this.entries.splice(i, 1);
    }
  }
}
