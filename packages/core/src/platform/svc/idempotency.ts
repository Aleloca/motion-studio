import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ServiceClientRow } from './clients.ts';
import { SVC_MESSAGES, SvcError, svcErrorBody, toSvcError } from './errors.ts';

/** How long a stored answer is replayed (spec §2). */
export const SVC_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const KEY = /^[\x21-\x7e]{1,255}$/;

/** The service API's state of a request, set by the façade's key check (facade.ts). */
export interface SvcRequestState {
  client: ServiceClientRow;
  idempotency: SvcIdempotency;
}

declare module 'fastify' {
  interface FastifyRequest {
    svc: SvcRequestState | null;
  }
}

/** Answers that say "not now" rather than "no": a retry with the same key runs again. */
const NOT_STORED = new Set(['conflict', 'budget-exceeded']);
const errorCodeOf = (body: unknown): string => {
  const code = (body as { error?: { code?: unknown } } | null | undefined)?.error?.code;
  return typeof code === 'string' ? code : '';
};

type Begun = { kind: 'run' } | { kind: 'replay'; status: number; body: string | null };

/**
 * The `Idempotency-Key` store (`svc_idempotency`), per client and route (method and path). A key is first written
 * `pending`; the answer replaces it when it is a 2xx or a 4xx (a 5xx, a 429, a `conflict` or a `budget-exceeded` is deleted: the retry runs again). All
 * calls are synchronous on the one database, so the check and the claim cannot interleave with another request's.
 */
export class SvcIdempotency {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number = Date.now) {}

  begin(clientId: string, route: string, key: string, bodyHash: string): Begun {
    const row = this.db.prepare(
      'SELECT body_hash, status, response_status, response_body, created_at FROM svc_idempotency WHERE client_id = ? AND route = ? AND key = ?',
    ).get(clientId, route, key) as { body_hash: string; status: 'pending' | 'done'; response_status: number | null; response_body: string | null; created_at: number } | undefined;
    if (row && row.created_at > this.now() - SVC_IDEMPOTENCY_TTL_MS) {
      if (row.body_hash !== bodyHash) throw new SvcError(409, 'idempotency-conflict', SVC_MESSAGES.idempotencyConflict);
      if (row.status === 'pending') throw new SvcError(409, 'idempotency-in-progress', SVC_MESSAGES.idempotencyInProgress);
      return { kind: 'replay', status: row.response_status!, body: row.response_body };
    }
    this.db.prepare(
      `INSERT INTO svc_idempotency (client_id, route, key, body_hash, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)
       ON CONFLICT (client_id, route, key) DO UPDATE SET body_hash = excluded.body_hash, status = 'pending', response_status = NULL,
       response_body = NULL, created_at = excluded.created_at`,
    ).run(clientId, route, key, bodyHash, this.now());
    return { kind: 'run' };
  }

  finish(clientId: string, route: string, key: string, status: number, body: unknown): void {
    if (status >= 500 || status === 429 || NOT_STORED.has(errorCodeOf(body))) { this.abort(clientId, route, key); return; }
    this.db.prepare(
      `UPDATE svc_idempotency SET status = 'done', response_status = ?, response_body = ? WHERE client_id = ? AND route = ? AND key = ?`,
    ).run(status, body === undefined ? null : JSON.stringify(body), clientId, route, key);
  }

  abort(clientId: string, route: string, key: string): void {
    this.db.prepare('DELETE FROM svc_idempotency WHERE client_id = ? AND route = ? AND key = ?').run(clientId, route, key);
  }

  /** Hourly: keys older than 24 h. Returns how many were removed. */
  sweep(): number {
    return Number(this.db.prepare('DELETE FROM svc_idempotency WHERE created_at <= ?').run(this.now() - SVC_IDEMPOTENCY_TTL_MS).changes);
  }

  /** At start: a key left `pending` belongs to a request that died with the previous process. */
  dropPending(): void {
    this.db.prepare(`DELETE FROM svc_idempotency WHERE status = 'pending'`).run();
  }
}

const pathOf = (url: string) => url.split('?', 1)[0]!;
const hashBody = (body: unknown): string => createHash('sha256').update(JSON.stringify(body ?? null)).digest('hex');

/**
 * Runs a state-changing service route under its `Idempotency-Key` (when the request has one) and sends the answer: the
 * stored one for a repeat with the same body, 409 `idempotency-conflict` for another body, 409 `idempotency-in-progress`
 * while the first is still running.
 */
export async function withIdempotency(
  req: FastifyRequest, reply: FastifyReply, run: () => Promise<{ status: number; body: unknown }>,
): Promise<void> {
  const header = req.headers['idempotency-key'];
  const send = (status: number, body: unknown) => { reply.status(status).send(body); };
  if (header === undefined || !req.svc) {
    const out = await run();
    send(out.status, out.body);
    return;
  }
  if (typeof header !== 'string' || !KEY.test(header)) throw new SvcError(400, 'invalid-request', SVC_MESSAGES.idempotencyKeyInvalid);
  const { idempotency } = req.svc;
  const clientId = req.svc.client.id;
  const route = `${req.method} ${pathOf(req.url)}`;
  const begun = idempotency.begin(clientId, route, header, hashBody(req.body));
  if (begun.kind === 'replay') {
    reply.header('idempotent-replayed', 'true').header('content-type', 'application/json; charset=utf-8');
    reply.status(begun.status).send(begun.body ?? '');
    return;
  }
  let out: { status: number; body: unknown };
  try {
    out = await run();
  } catch (err) {
    const e = toSvcError(err);
    if (e.status < 500) idempotency.finish(clientId, route, header, e.status, svcErrorBody(e));
    else idempotency.abort(clientId, route, header);
    throw err;
  }
  idempotency.finish(clientId, route, header, out.status, out.body);
  send(out.status, out.body);
}
