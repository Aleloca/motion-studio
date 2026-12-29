import { createHmac, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { BlockedUrlError, RedirectRefusedError, safeFetch, type SafeFetchDeps } from '../../providers/safe-fetch.ts';
import { McpToolError } from '../mcp/tools/registry.ts';
import { SvcError } from './errors.ts';
import type { ServiceClientRow, ServiceClients } from './clients.ts';
import type { SvcFile } from './export-files.ts';
import type { SvcContext } from './facade.ts';
import type { ServiceObjects, SvcObject } from './objects.ts';
import { readSvcJob, type SvcJobStatus } from './routes-creatives.ts';

/**
 * Service API (spec §8): signed events to each client's webhook URL. An event is written once to the platform's outbox
 * (`svc_outbox`), its body stored as the bytes that are sent, so every retry, before or after a restart, sends the very same
 * body. A worker sends what is due through the safe fetch (public https addresses only, resolved and pinned at send time,
 * no redirect followed): a 2xx answer within 10 seconds is a delivery; anything else is retried at growing delays until 24
 * hours after the event was made, then the event is given up and listed for the workspace admins.
 */

export type SvcEventType =
  | 'job.done' | 'job.failed' | 'job.needs_confirmation' | 'job.cancelled'
  | 'asset.purged' | 'creative.purged' | 'project.purged';

/** The body of an event (spec §8); a job's event carries what `GET /jobs/:j` answers. */
export interface SvcEvent {
  eventId: string;
  type: SvcEventType;
  /** When the event was made (ISO); the same on every attempt. */
  createdAt: string;
  jobId?: string;
  status?: SvcJobStatus;
  creativeId?: string;
  projectId?: string;
  assetId?: string;
  externalRef?: string;
  /** A purged asset's duplicates kept because they are other live assets of the client (their bytes are the same). */
  keptDuplicates?: number;
  versionId?: string;
  costUsd?: number;
  estimatedUsd?: number;
  error?: { code: string; message: string; retryAfter?: string };
  note?: 'no-change';
  files?: SvcFile[];
}

export interface OutboxRow {
  eventId: string;
  clientId: string;
  type: SvcEventType;
  /** The exact bytes sent (JSON). */
  body: string;
  createdAt: number;
  attempts: number;
  nextAt: number;
  deliveredAt: number | null;
  failedAt: number | null;
  /** Why the last attempt failed (`http-500`, `timeout`, `blocked-address`, `redirect`, `network`, `no-url`, `revoked`); null before any. */
  lastError: string | null;
}

/** The delays after the 1st, 2nd, ... failed attempt; after the last one, every hour. */
export const WEBHOOK_BACKOFF_MS = [10_000, 30_000, 120_000, 600_000, 1_800_000] as const;
const HOURLY_MS = 3_600_000;
/** An event not delivered this long after it was made is given up. */
export const WEBHOOK_GIVE_UP_MS = 24 * HOURLY_MS;
/** A 2xx answer must come within this long. */
export const WEBHOOK_TIMEOUT_MS = 10_000;
/** How often the worker looks for due events. */
export const WEBHOOK_INTERVAL_MS = 5_000;
const DUE_BATCH = 50;
const FAILED_LIST_MAX = 200;

/** `v1=` and the hex HMAC-SHA256, under the client's webhook secret, of the attempt's unix time, a dot, and the body. */
export function signWebhook(secret: string, timestamp: number, body: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/**
 * When the attempt after `attempts` failed attempts is due, or null when the event is given up: the delays of
 * WEBHOOK_BACKOFF_MS, then hourly, the last attempt at 24 hours after `createdAt`.
 */
export function nextAttemptAt(createdAt: number, attempts: number, now: number): number | null {
  const end = createdAt + WEBHOOK_GIVE_UP_MS;
  if (now >= end) return null;
  return Math.min(now + (WEBHOOK_BACKOFF_MS[attempts - 1] ?? HOURLY_MS), end);
}

interface Raw {
  event_id: string; client_id: string; type: SvcEventType; body: string; created_at: number; attempts: number; next_at: number;
  delivered_at: number | null; failed_at: number | null; last_error: string | null;
}
const toRow = (r: Raw): OutboxRow => ({
  eventId: r.event_id, clientId: r.client_id, type: r.type, body: r.body, createdAt: r.created_at, attempts: r.attempts, nextAt: r.next_at,
  deliveredAt: r.delivered_at, failedAt: r.failed_at, lastError: r.last_error,
});

/** A client's job whose event is not written yet (`service_objects.event_at` is null). */
export interface PendingJob { publicId: string; workspaceId: string; internalId: string }

/** The events waiting to be delivered to the clients, and those given up (`svc_outbox`). */
/** A delivered event is kept 7 days, then the sweep removes it. */
export const OUTBOX_KEEP_DELIVERED_MS = 7 * 24 * 60 * 60_000;

export class SvcOutbox {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number = Date.now) {}

  /** Writes the event, due at once; its id is new (`evt_` and 22 random characters). Task 8 enqueues the purge events. */
  enqueue(clientId: string, type: SvcEventType, body: Omit<SvcEvent, 'eventId' | 'type' | 'createdAt'>): SvcEvent {
    const at = this.now();
    const event: SvcEvent = { eventId: `evt_${randomBytes(17).toString('base64url').slice(0, 22)}`, type, createdAt: new Date(at).toISOString(), ...body };
    this.db.prepare('INSERT INTO svc_outbox (event_id, client_id, type, body, created_at, next_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(event.eventId, clientId, type, JSON.stringify(event), at, at);
    return event;
  }

  /**
   * The event of a client's job, written together with the job's mark (one transaction): a job gets one event at most,
   * whoever writes it (the settle listener, a sweep, after a restart). Null when the job already had its event.
   */
  enqueueForJob(job: Pick<SvcObject, 'publicId' | 'clientId'>, type: SvcEventType, body: Omit<SvcEvent, 'eventId' | 'type' | 'createdAt'>): SvcEvent | null {
    this.db.exec('BEGIN');
    try {
      const marked = this.db.prepare('UPDATE service_objects SET event_at = ? WHERE public_id = ? AND event_at IS NULL').run(this.now(), job.publicId);
      if (Number(marked.changes) === 0) { this.db.exec('ROLLBACK'); return null; }
      const event = this.enqueue(job.clientId, type, body);
      this.db.exec('COMMIT');
      return event;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** A job that will never have an event (its creative is gone): no longer pending. */
  skipJob(publicId: string): void {
    this.db.prepare('UPDATE service_objects SET event_at = ? WHERE public_id = ? AND event_at IS NULL').run(this.now(), publicId);
  }

  /** When the job was first seen settled (recorded now the first time): its wait for the final cost starts there. */
  settledSeenAt(publicId: string, now: number): number {
    this.db.prepare('UPDATE service_objects SET settled_seen_at = ? WHERE public_id = ? AND settled_seen_at IS NULL').run(now, publicId);
    const r = this.db.prepare('SELECT settled_seen_at FROM service_objects WHERE public_id = ?').get(publicId) as { settled_seen_at: number | null } | undefined;
    return r?.settled_seen_at ?? now;
  }

  /** The live jobs of live clients still without their event, the oldest first. */
  pendingJobs(): PendingJob[] {
    return (this.db.prepare(
      `SELECT o.public_id AS publicId, o.workspace_id AS workspaceId, o.internal_id AS internalId FROM service_objects o
       JOIN service_clients c ON c.id = o.client_id
       WHERE o.kind = 'job' AND o.event_at IS NULL AND o.purged_at IS NULL AND c.revoked_at IS NULL ORDER BY o.created_at, o.public_id`,
    ).all() as unknown as PendingJob[]);
  }

  /** The events due now (not delivered, not given up), the earliest first. */
  due(now: number): OutboxRow[] {
    return (this.db.prepare(
      'SELECT * FROM svc_outbox WHERE delivered_at IS NULL AND failed_at IS NULL AND next_at <= ? ORDER BY next_at, event_id LIMIT ?',
    ).all(now, DUE_BATCH) as unknown as Raw[]).map(toRow);
  }

  delivered(eventId: string): void {
    this.db.prepare('UPDATE svc_outbox SET attempts = attempts + 1, delivered_at = ? WHERE event_id = ? AND delivered_at IS NULL').run(this.now(), eventId);
  }

  /** One more failed attempt (`reason`: why): due again later (nextAttemptAt), or given up (`failed_at`) 24 hours after it was made. */
  retryLater(eventId: string, now: number, reason: string | null = null): void {
    const r = this.db.prepare('SELECT created_at, attempts FROM svc_outbox WHERE event_id = ? AND delivered_at IS NULL AND failed_at IS NULL')
      .get(eventId) as { created_at: number; attempts: number } | undefined;
    if (!r) return;
    const attempts = r.attempts + 1;
    const next = nextAttemptAt(r.created_at, attempts, now);
    if (next === null) this.db.prepare('UPDATE svc_outbox SET attempts = ?, failed_at = ?, last_error = ? WHERE event_id = ?').run(attempts, now, reason, eventId);
    else this.db.prepare('UPDATE svc_outbox SET attempts = ?, next_at = ?, last_error = ? WHERE event_id = ?').run(attempts, next, reason, eventId);
  }

  /**
   * Removes the delivered events older than `OUTBOX_KEEP_DELIVERED_MS` (their bodies carry download links that name the
   * project). Given-up events stay: admins see them. Returns how many went.
   */
  sweep(): number {
    return Number(this.db.prepare('DELETE FROM svc_outbox WHERE delivered_at IS NOT NULL AND delivered_at < ?').run(this.now() - OUTBOX_KEEP_DELIVERED_MS).changes);
  }

  /** How many events of the client were given up. */
  failedCount(clientId: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM svc_outbox WHERE client_id = ? AND failed_at IS NOT NULL').get(clientId) as { n: number }).n;
  }

  /** The client's given-up events, the latest first (at most 200). */
  failed(clientId: string): OutboxRow[] {
    return (this.db.prepare('SELECT * FROM svc_outbox WHERE client_id = ? AND failed_at IS NOT NULL ORDER BY failed_at DESC, event_id LIMIT ?')
      .all(clientId, FAILED_LIST_MAX) as unknown as Raw[]).map(toRow);
  }
}

export interface WebhookWorkerDeps {
  outbox: SvcOutbox;
  clients: ServiceClients;
  /** The safe fetch's seams (tests: a transport to a local receiver, a fake DNS). */
  fetch: SafeFetchDeps;
  now: () => number;
  /** Default WEBHOOK_INTERVAL_MS (tests: shorter). */
  intervalMs?: number;
}

/**
 * Sends the due events every `intervalMs` (one round at a time; the events of a round in parallel). An event goes to the
 * client's current webhook URL with its current secret; a client revoked, without a URL or without a secret is a failed
 * attempt (an admin may set the URL within the 24 hours). `stop` ends the rounds and gives up the requests in flight,
 * which stay due (sent again after a restart: the client dedupes by `eventId`).
 */
export function startWebhookWorker(deps: WebhookWorkerDeps): { stop(): Promise<void> } {
  const { outbox, clients, now } = deps;
  // One hop allowed and refused: a redirect is RedirectRefusedError (told apart from a blocked address), never followed.
  const fetchDeps: SafeFetchDeps = { ...deps.fetch, maxRedirects: 1 };
  const stopping = new AbortController();
  let round: Promise<void> | null = null;

  /** null: delivered; else why not. */
  const attempt = async (row: OutboxRow, client: ServiceClientRow | null): Promise<string | null> => {
    if (!client || client.revokedAt !== null) return 'revoked';
    const url = client.webhookUrl;
    const secret = url ? clients.webhookSecret(row.clientId) : null;
    if (!url || !secret) return 'no-url';
    const timestamp = Math.floor(now() / 1000);
    // Given up at 10 s or when the worker stops.
    const giveUp = new AbortController();
    const onStop = () => giveUp.abort();
    stopping.signal.addEventListener('abort', onStop, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; giveUp.abort(); }, WEBHOOK_TIMEOUT_MS);
    try {
      const res = await safeFetch(fetchDeps, url, {
        method: 'POST', body: row.body, signal: giveUp.signal,
        headers: { 'content-type': 'application/json', 'x-ms-timestamp': String(timestamp), 'x-ms-signature': signWebhook(secret, timestamp, row.body), 'user-agent': 'MotionStudio-Webhooks' },
      }, { provider: 'webhook', allowHop: () => false });
      await res.body?.cancel().catch(() => {});
      return res.status >= 200 && res.status < 300 ? null : `http-${res.status}`;
    } catch (err) {
      if (timedOut) return 'timeout';
      if (err instanceof RedirectRefusedError) return 'redirect';
      if (err instanceof BlockedUrlError) return 'blocked-address';
      return 'network';
    } finally {
      clearTimeout(timer);
      stopping.signal.removeEventListener('abort', onStop);
    }
  };

  const deliver = async (row: OutboxRow): Promise<void> => {
    const failure = await attempt(row, clients.get(row.clientId));
    if (failure === null) outbox.delivered(row.eventId);
    else if (!stopping.signal.aborted) outbox.retryLater(row.eventId, now(), failure);
  };

  const tick = () => {
    if (round || stopping.signal.aborted) return;
    round = (async () => {
      try { await Promise.all(outbox.due(now()).map(deliver)); } catch { /* the database is closing: the next round tries again */ }
    })().finally(() => { round = null; });
  };
  const timer = setInterval(tick, deps.intervalMs ?? WEBHOOK_INTERVAL_MS);
  timer.unref();

  return {
    async stop() {
      clearInterval(timer);
      stopping.abort();
      await round;
    },
  };
}

/** The event a settled job's status makes; null while it is not settled. */
export function jobEventType(status: SvcJobStatus): SvcEventType | null {
  switch (status) {
    case 'done': return 'job.done';
    case 'failed': return 'job.failed';
    case 'needs_confirmation': return 'job.needs_confirmation';
    case 'cancelled': return 'job.cancelled';
    default: return null;
  }
}

export interface JobEventDeps {
  outbox: SvcOutbox;
  objects: ServiceObjects;
  clients: ServiceClients;
  /** The context a façade route of the client would have (its in-process caller as the client). */
  contextFor: (client: ServiceClientRow) => SvcContext;
  /** Aborted when the platform closes: the waits end; what is pending stays pending (the next start's sweep). */
  signal: AbortSignal;
  now: () => number;
  logError: (err: unknown) => void;
  /** How often a settled job whose cost is not final yet is read again; default 2 s. */
  pollMs?: number;
  /** How long after a job is first seen settled its event waits for the final cost; then it goes with the cost so far. Default 10 minutes. */
  finalWaitMs?: number;
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((ok) => {
  const t = setTimeout(ok, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); ok(); }, { once: true });
});

/**
 * Turns the client jobs that settled into their events, durably. A job object's `event_at` stays null until its event is
 * written (with that mark, in one transaction: one event per job). `settled(ws, jobId)` (a core's settle hook) handles that
 * job at once; `sweep()` (at start-up and then now and then) handles every pending one: those settled while the platform
 * was down, those a shutdown cut (they read `failed`, code `interrupted`), those a transient error left. Each reads the job
 * as `GET /jobs/:j` answers it, skips it while it is queued or running, and writes its event once the cost is final, or
 * `finalWaitMs` after it was first seen settled (a time kept in the database, so a restart does not restart the wait).
 */
export function jobEventProducer(deps: JobEventDeps): { settled(workspaceId: string, jobId: string): void; sweep(): Promise<void> } {
  const pollMs = deps.pollMs ?? 2_000;
  const finalWaitMs = deps.finalWaitMs ?? 600_000;
  /** Jobs being handled now (in this process): never twice at once. */
  const inFlight = new Set<string>();
  /** Jobs whose error was logged once (a sweep retries them without logging again). */
  const logged = new Set<string>();

  const produce = async (job: SvcObject): Promise<void> => {
    const client = deps.clients.get(job.clientId);
    if (!client || client.revokedAt !== null) return;
    const ctx = deps.contextFor(client);
    for (;;) {
      if (deps.signal.aborted) return;
      let read: Awaited<ReturnType<typeof readSvcJob>>;
      try {
        read = await readSvcJob(ctx, job);
      } catch (err) {
        // Its creative (or project) is gone or purged: there is nothing to tell any more.
        const gone = (err instanceof McpToolError && err.status === 404) || (err instanceof SvcError && (err.status === 404 || err.status === 410));
        if (gone) { deps.outbox.skipJob(job.publicId); return; }
        throw err;
      }
      if (deps.signal.aborted) return;
      const type = jobEventType(read.body.status);
      if (!type) return; // queued or running: its settle (or a later sweep) comes back
      const seenAt = deps.outbox.settledSeenAt(job.publicId, deps.now());
      if (read.final || deps.now() >= seenAt + finalWaitMs) {
        const project = deps.objects.byInternal('project', job.workspaceId, job.projectSlug, job.projectSlug);
        const { files, ...view } = read.body;
        deps.outbox.enqueueForJob(job, type, {
          ...view, ...(project ? { projectId: project.publicId } : {}), ...(job.externalRef !== null ? { externalRef: job.externalRef } : {}),
          ...(files ? { files } : {}),
        });
        return;
      }
      await sleep(pollMs, deps.signal);
    }
  };

  const handle = (job: SvcObject | null): Promise<void> => {
    if (!job || inFlight.has(job.publicId) || deps.signal.aborted) return Promise.resolve();
    inFlight.add(job.publicId);
    return produce(job)
      .then(() => { logged.delete(job.publicId); })
      .catch((err: unknown) => {
        // Left pending: the next sweep tries again.
        if (!deps.signal.aborted && !logged.has(job.publicId)) { logged.add(job.publicId); deps.logError(err); }
      })
      .finally(() => { inFlight.delete(job.publicId); });
  };

  return {
    settled: (workspaceId, jobId) => { void handle(deps.objects.jobByInternal(workspaceId, jobId)); },
    sweep: async () => {
      const pending = deps.outbox.pendingJobs().filter((p) => !inFlight.has(p.publicId));
      // Started together; a sweep does not wait for the ones still waiting for their final cost.
      for (const p of pending) void handle(deps.objects.jobByInternal(p.workspaceId, p.internalId));
    },
  };
}
