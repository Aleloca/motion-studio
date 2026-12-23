import { createHmac, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { safeFetch, type SafeFetchDeps } from '../../providers/safe-fetch.ts';
import type { ServiceClientRow, ServiceClients } from './clients.ts';
import type { SvcFile } from './export-files.ts';
import type { SvcContext } from './facade.ts';
import type { ServiceObjects } from './objects.ts';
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
  delivered_at: number | null; failed_at: number | null;
}
const toRow = (r: Raw): OutboxRow => ({
  eventId: r.event_id, clientId: r.client_id, type: r.type, body: r.body, createdAt: r.created_at, attempts: r.attempts, nextAt: r.next_at,
  deliveredAt: r.delivered_at, failedAt: r.failed_at,
});

/** The events waiting to be delivered to the clients, and those given up (`svc_outbox`). */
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

  /** The events due now (not delivered, not given up), the earliest first. */
  due(now: number): OutboxRow[] {
    return (this.db.prepare(
      'SELECT * FROM svc_outbox WHERE delivered_at IS NULL AND failed_at IS NULL AND next_at <= ? ORDER BY next_at, event_id LIMIT ?',
    ).all(now, DUE_BATCH) as unknown as Raw[]).map(toRow);
  }

  delivered(eventId: string): void {
    this.db.prepare('UPDATE svc_outbox SET attempts = attempts + 1, delivered_at = ? WHERE event_id = ? AND delivered_at IS NULL').run(this.now(), eventId);
  }

  /** One more failed attempt: due again later (nextAttemptAt), or given up (`failed_at`) 24 hours after it was made. */
  retryLater(eventId: string, now: number): void {
    const r = this.db.prepare('SELECT created_at, attempts FROM svc_outbox WHERE event_id = ? AND delivered_at IS NULL AND failed_at IS NULL')
      .get(eventId) as { created_at: number; attempts: number } | undefined;
    if (!r) return;
    const attempts = r.attempts + 1;
    const next = nextAttemptAt(r.created_at, attempts, now);
    if (next === null) this.db.prepare('UPDATE svc_outbox SET attempts = ?, failed_at = ? WHERE event_id = ?').run(attempts, now, eventId);
    else this.db.prepare('UPDATE svc_outbox SET attempts = ?, next_at = ? WHERE event_id = ?').run(attempts, next, eventId);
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
  const fetchDeps: SafeFetchDeps = { ...deps.fetch, maxRedirects: 0 };
  const stopping = new AbortController();
  let round: Promise<void> | null = null;

  const attempt = async (row: OutboxRow, client: ServiceClientRow | null): Promise<boolean> => {
    const url = client && client.revokedAt === null ? client.webhookUrl : null;
    const secret = url ? clients.webhookSecret(row.clientId) : null;
    if (!url || !secret) return false;
    const timestamp = Math.floor(now() / 1000);
    // Given up at 10 s or when the worker stops.
    const giveUp = new AbortController();
    const onStop = () => giveUp.abort();
    stopping.signal.addEventListener('abort', onStop, { once: true });
    const timer = setTimeout(() => giveUp.abort(), WEBHOOK_TIMEOUT_MS);
    try {
      const res = await safeFetch(fetchDeps, url, {
        method: 'POST', body: row.body, signal: giveUp.signal,
        headers: { 'content-type': 'application/json', 'x-ms-timestamp': String(timestamp), 'x-ms-signature': signWebhook(secret, timestamp, row.body), 'user-agent': 'MotionStudio-Webhooks' },
      }, { provider: 'webhook' });
      await res.body?.cancel().catch(() => {});
      return res.status >= 200 && res.status < 300;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      stopping.signal.removeEventListener('abort', onStop);
    }
  };

  const deliver = async (row: OutboxRow): Promise<void> => {
    const ok = await attempt(row, clients.get(row.clientId));
    if (ok) outbox.delivered(row.eventId);
    else if (!stopping.signal.aborted) outbox.retryLater(row.eventId, now());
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
  /** Aborted when the platform closes: what was still waiting is dropped. */
  signal: AbortSignal;
  logError: (err: unknown) => void;
  /** How often a job whose cost is not final yet is read again; default 2 s. */
  pollMs?: number;
  /** How long the event waits for the final cost at most; then it is sent with the cost so far. Default 10 minutes. */
  finalWaitMs?: number;
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((ok) => {
  const t = setTimeout(ok, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); ok(); }, { once: true });
});

/**
 * Listens to the cores' settled jobs and writes the event of each one a client owns (other jobs are ignored), once, with
 * the body `GET /jobs/:j` answers: when the cost is final (the job and its children ended), or after `finalWaitMs`.
 * Returns the listener: `(workspaceId, jobId)`.
 */
export function jobEventProducer(deps: JobEventDeps): (workspaceId: string, jobId: string) => void {
  const pollMs = deps.pollMs ?? 2_000;
  const finalWaitMs = deps.finalWaitMs ?? 600_000;
  /** Jobs already handled (a job settles once, but an export may report its end more than once). */
  const seen = new Set<string>();
  const SEEN_MAX = 5_000;

  const produce = async (workspaceId: string, jobId: string): Promise<void> => {
    const job = deps.objects.jobByInternal(workspaceId, jobId);
    if (!job) return;
    const client = deps.clients.get(job.clientId);
    if (!client || client.revokedAt !== null) return;
    const ctx = deps.contextFor(client);
    const until = Date.now() + finalWaitMs;
    let read = await readSvcJob(ctx, job);
    while (!read.final && Date.now() < until && !deps.signal.aborted) {
      await sleep(pollMs, deps.signal);
      if (deps.signal.aborted) return;
      read = await readSvcJob(ctx, job);
    }
    if (deps.signal.aborted) return;
    const type = jobEventType(read.body.status);
    if (!type) return;
    const project = deps.objects.byInternal('project', job.workspaceId, job.projectSlug, job.projectSlug);
    const { files, ...view } = read.body;
    deps.outbox.enqueue(job.clientId, type, {
      ...view, ...(project ? { projectId: project.publicId } : {}), ...(job.externalRef !== null ? { externalRef: job.externalRef } : {}),
      ...(files ? { files } : {}),
    });
  };

  return (workspaceId, jobId) => {
    const k = `${workspaceId}\0${jobId}`;
    if (seen.has(k) || deps.signal.aborted) return;
    if (seen.size >= SEEN_MAX) seen.delete(seen.values().next().value!);
    seen.add(k);
    produce(workspaceId, jobId).catch((err: unknown) => { if (!deps.signal.aborted) deps.logError(err); });
  };
}
