import { DEFAULT_QUEUE_LIMITS, type QueueLimits, type WorkspaceQueueLimits } from '@motion-studio/shared';
import { gateResource, type Admission, type GateResource, type JobGate } from '../jobs/job-gate.ts';
import type { AuditLog } from './audit.ts';
import type { ClaudeAvailability } from './claude-accounts.ts';
import type { PlatformDb } from './db.ts';

export { DEFAULT_QUEUE_LIMITS };

/** The `server_settings` keys of the limits (decision of migration v7: workspace values live in `workspace_limits`). */
const KEYS = {
  server: { agent: 'queue.server.agent', render: 'queue.server.render' },
  workspaceDefault: { agent: 'queue.workspace.agent', render: 'queue.workspace.render' },
} as const;
const RESOURCES: readonly GateResource[] = ['agent', 'render'];
/** How many finished jobs of a resource the estimate averages, and how many it needs at least. */
const SAMPLES = 20;
const MIN_SAMPLES = 3;
/** setTimeout's longest delay; a later reset is reached in steps. */
const MAX_DELAY_MS = 2 ** 31 - 1;

export interface QueueLimitsActor { userId: string; label: string; ip?: string | null }

export interface ServerJobGateOptions {
  /** Where the limits are kept (`server_settings`, `workspace_limits`). */
  store: PlatformDb;
  /** The server's Claude accounts: whether a workspace's agent run could get one now, and when that may change. */
  accounts?: { availability(workspaceId: string): ClaudeAvailability; onChange?(fn: () => void): () => void };
  /** Where a change of the limits is recorded (`queue.limits.changed`). */
  audit?: AuditLog;
  /** Test seam: the clock (default `Date.now`, read on each call so fake timers apply). */
  now?: () => number;
}

interface Waiting { workspaceId: string; resource: GateResource }
/** `paused` (ruling F-B): the job waits for a Claude account's reset and does not count meanwhile. */
interface Running { workspaceId: string; resource: GateResource; startedAt: number; paused?: boolean }

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 16;

/**
 * Server phase 4, Task 7 (spec §17): one gate for the whole server, above every workspace core's queue (`forWorkspace` is
 * each core's view). A gated job (`gateResource`) starts when the server runs fewer jobs of its resource than the server
 * limit, its workspace fewer than the workspace's limit (its own value, else the default, never above the server's), no job
 * queued earlier on the server for the same resource could start now (FIFO among the jobs that could), and, for an agent
 * run, the workspace has an account that is not limited (or none at all: the run then fails clearly through the lease).
 * The waiting order is the order the cores first offered the jobs; a job its core stops offering is forgotten.
 */
export class ServerJobGate {
  private readonly now: () => number;
  private readonly running = new Map<string, Running>();
  /** Insertion order is the queue's order. */
  private readonly waiting = new Map<string, Waiting>();
  private readonly durations: Record<GateResource, number[]> = { agent: [], render: [] };
  private readonly listeners = new Set<() => void>();
  private readonly ownLimits = new Map<string, WorkspaceQueueLimits>();
  private current: QueueLimits;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerAt = 0;
  private notifying = false;
  private closed = false;
  private readonly unsubscribeAccounts: (() => void) | null;

  constructor(private readonly opts: ServerJobGateOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.current = this.readLimits();
    this.unsubscribeAccounts = opts.accounts?.onChange?.(() => this.notify()) ?? null;
  }

  /** The view a workspace core's queue gets (`JobQueue` option `gate`). */
  forWorkspace(workspaceId: string): JobGate {
    return {
      admit: (job) => this.admit(workspaceId, job.id, gateResource(job.kind)),
      forget: (id) => { if (this.waiting.delete(keyOf(workspaceId, id))) this.notify(); },
      onChange: (fn) => {
        this.listeners.add(fn);
        return () => { this.listeners.delete(fn); };
      },
    };
  }

  limits(): QueueLimits {
    return { server: { ...this.current.server }, workspaceDefault: { ...this.current.workspaceDefault } };
  }

  /** Saves the server's limits (the caller checked them); the queues look again. */
  setLimits(next: QueueLimits, actor?: QueueLimitsActor): QueueLimits {
    const before = this.limits();
    const db = this.opts.store.db;
    const put = db.prepare('INSERT INTO server_settings (key, value_json) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json');
    db.exec('BEGIN');
    try {
      for (const r of RESOURCES) {
        put.run(KEYS.server[r], JSON.stringify(next.server[r]));
        put.run(KEYS.workspaceDefault[r], JSON.stringify(next.workspaceDefault[r]));
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    this.current = { server: { ...next.server }, workspaceDefault: { ...next.workspaceDefault } };
    if (actor) this.record(actor, null, before, this.limits());
    this.notify();
    return this.limits();
  }

  /** The workspace's own limits (null: the default for workspaces). */
  workspaceLimits(workspaceId: string): WorkspaceQueueLimits {
    const cached = this.ownLimits.get(workspaceId);
    if (cached) return { ...cached };
    const row = this.opts.store.db.prepare('SELECT agent, render FROM workspace_limits WHERE workspace_id = ?').get(workspaceId) as { agent: number | null; render: number | null } | undefined;
    const v: WorkspaceQueueLimits = { agent: isInt(row?.agent) ? row.agent : null, render: isInt(row?.render) ? row.render : null };
    this.ownLimits.set(workspaceId, v);
    return { ...v };
  }

  /** Saves the workspace's own limits (the caller checked them against the server's); the queues look again. */
  setWorkspaceLimits(workspaceId: string, next: WorkspaceQueueLimits, actor?: QueueLimitsActor): WorkspaceQueueLimits {
    const before = this.workspaceLimits(workspaceId);
    const db = this.opts.store.db;
    if (next.agent === null && next.render === null) db.prepare('DELETE FROM workspace_limits WHERE workspace_id = ?').run(workspaceId);
    else {
      db.prepare(
        'INSERT INTO workspace_limits (workspace_id, agent, render) VALUES (?, ?, ?) ON CONFLICT (workspace_id) DO UPDATE SET agent = excluded.agent, render = excluded.render',
      ).run(workspaceId, next.agent, next.render);
    }
    this.ownLimits.set(workspaceId, { agent: next.agent, render: next.render });
    if (actor) this.record(actor, workspaceId, before, next);
    this.notify();
    return this.workspaceLimits(workspaceId);
  }

  /** The limit that applies to the workspace: its own value, else the default, never above the server's. */
  effectiveLimit(workspaceId: string, resource: GateResource): number {
    const own = this.workspaceLimits(workspaceId)[resource];
    return Math.min(own ?? this.current.workspaceDefault[resource], this.current.server[resource]);
  }

  /**
   * Ruling F-B: a running job waits for a Claude account's reset (all of its workspace's accounts hit the limit mid-run): it
   * stops counting against the limits until `resume`, so other jobs may start. A job that is not running here: nothing.
   */
  pause(workspaceId: string, id: string): void {
    const r = this.running.get(keyOf(workspaceId, id));
    if (!r || r.paused) return;
    r.paused = true;
    this.notify();
  }

  /** Ruling F-B: the job goes on and counts again, even when that briefly exceeds a limit (accepted). */
  resume(workspaceId: string, id: string): void {
    const r = this.running.get(keyOf(workspaceId, id));
    if (!r || !r.paused) return;
    r.paused = false;
    this.notify();
  }

  /** How many jobs of `resource` count against the limits now (a paused one does not); the workspace's, or the server's. */
  runningCount(resource: GateResource, workspaceId?: string): number {
    return this.count(resource, workspaceId);
  }

  /** Stops the reset timer and the accounts' listener, and forgets the queues (the cores have closed first). */
  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.unsubscribeAccounts?.();
    this.listeners.clear();
  }

  // ---- internals ----

  private admit(workspaceId: string, id: string, resource: GateResource | null): Admission {
    if (resource === null) return { ok: true, release: () => {} };
    const key = keyOf(workspaceId, id);
    if (!this.waiting.has(key)) this.waiting.set(key, { workspaceId, resource });
    const availability = memo((ws: string) => this.opts.accounts?.availability(ws) ?? 'none');
    if (resource === 'agent') {
      const a = availability(workspaceId);
      if (typeof a === 'object') {
        this.wakeAt(a.limitedUntil);
        return { ok: false, reason: 'claude-limit', until: a.limitedUntil };
      }
    }
    const earlier: Waiting[] = [];
    for (const [k, w] of this.waiting) {
      if (k === key) break;
      if (w.resource === resource) earlier.push(w);
    }
    if (this.count(resource, workspaceId) >= this.effectiveLimit(workspaceId, resource)) {
      return { ok: false, reason: 'workspace-queue', position: 1 + earlier.filter((w) => w.workspaceId === workspaceId).length };
    }
    const blockedByAccount = (w: Waiting) => resource === 'agent' && typeof availability(w.workspaceId) === 'object';
    const serverFull = this.count(resource) >= this.current.server[resource];
    const admissible = (w: Waiting) => !blockedByAccount(w) && this.count(resource, w.workspaceId) < this.effectiveLimit(w.workspaceId, resource);
    if (serverFull || earlier.some(admissible)) {
      const position = 1 + earlier.filter((w) => !blockedByAccount(w)).length;
      const estimateSec = this.estimate(resource, position);
      return { ok: false, reason: 'server-queue', position, ...(estimateSec !== undefined ? { estimateSec } : {}) };
    }
    this.waiting.delete(key);
    this.running.set(key, { workspaceId, resource, startedAt: this.now() });
    // Positions of the jobs still waiting moved: every queue looks again.
    this.notify();
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        const r = this.running.get(key);
        if (!r) return;
        this.running.delete(key);
        const samples = this.durations[resource];
        samples.push(Math.max(0, this.now() - r.startedAt));
        if (samples.length > SAMPLES) samples.splice(0, samples.length - SAMPLES);
        this.notify();
      },
    };
  }

  private count(resource: GateResource, workspaceId?: string): number {
    let n = 0;
    for (const r of this.running.values()) if (!r.paused && r.resource === resource && (workspaceId === undefined || r.workspaceId === workspaceId)) n++;
    return n;
  }

  /** The mean duration of the resource's recent jobs × the rounds of the server limit ahead; none with too few samples. */
  private estimate(resource: GateResource, position: number): number | undefined {
    const samples = this.durations[resource];
    if (samples.length < MIN_SAMPLES) return undefined;
    const meanMs = samples.reduce((a, b) => a + b, 0) / samples.length;
    return Math.round((meanMs / 1000) * Math.ceil(position / this.current.server[resource]));
  }

  /** The queues look again at `until` (the first account reset); the earliest wake wins. */
  private wakeAt(until: number): void {
    if (this.closed) return;
    if (this.timer && this.timerAt <= until) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerAt = until;
    const t = setTimeout(() => {
      this.timer = null;
      this.notify();
    }, Math.min(MAX_DELAY_MS, Math.max(0, until - this.now())));
    (t as { unref?: () => void }).unref?.();
    this.timer = t;
  }

  /** Tells every queue, once per turn of the event loop's microtasks (a queue's pump may admit or forget in turn). */
  private notify(): void {
    if (this.notifying || this.closed) return;
    this.notifying = true;
    queueMicrotask(() => {
      this.notifying = false;
      for (const fn of [...this.listeners]) { try { fn(); } catch { /* one queue must not stop the others */ } }
    });
  }

  private readLimits(): QueueLimits {
    const get = (k: string, fallback: number): number => {
      const r = this.opts.store.db.prepare('SELECT value_json FROM server_settings WHERE key = ?').get(k) as { value_json: string } | undefined;
      if (!r) return fallback;
      try { const v: unknown = JSON.parse(r.value_json); return isInt(v) ? v : fallback; } catch { return fallback; }
    };
    const d = DEFAULT_QUEUE_LIMITS;
    return {
      server: { agent: get(KEYS.server.agent, d.server.agent), render: get(KEYS.server.render, d.server.render) },
      workspaceDefault: { agent: get(KEYS.workspaceDefault.agent, d.workspaceDefault.agent), render: get(KEYS.workspaceDefault.render, d.workspaceDefault.render) },
    };
  }

  private record(actor: QueueLimitsActor, workspaceId: string | null, from: unknown, to: unknown): void {
    this.opts.audit?.append({
      actorType: 'user', actorId: actor.userId, actorLabel: actor.label, ip: actor.ip ?? null, workspaceId,
      action: 'queue.limits.changed', details: { from, to },
    });
  }
}

const keyOf = (workspaceId: string, id: string) => `${workspaceId}\u0000${id}`;

function memo<T>(fn: (k: string) => T): (k: string) => T {
  const cache = new Map<string, T>();
  return (k) => {
    if (!cache.has(k)) cache.set(k, fn(k));
    return cache.get(k)!;
  };
}
