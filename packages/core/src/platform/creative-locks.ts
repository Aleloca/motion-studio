import { lockScopeOf, type LockView, type PlatformActor } from '@motion-studio/shared';
import { RunLockedError } from '../agent/run-hooks.ts';
import { t } from '../i18n.ts';
import { auditActorOf, type AuditLog } from './audit.ts';
import type { PlatformDb } from './db.ts';
import { PlatformError } from './guards.ts';

/** A lock with no heartbeat for this long, and no agent running on it, expires (spec §11; the client beats every 30 s). */
export const LOCK_EXPIRY_MS = 120_000;
/** A takeover request with no answer for this long passes the lock to the requester (spec §11). */
export const TAKEOVER_ANSWER_MS = 120_000;
/** A holder inactive for this long, with no agent running, gives the lock to a requester at once (spec §11). */
export const LOCK_IDLE_MS = 600_000;
/**
 * Remote MCP (spec §5.5): a lock held through the MCP (`via = 'mcp'`) expires after this long without an MCP call, not
 * after LOCK_EXPIRY_MS: a stateless MCP cannot beat between the person's calls. LOCK_IDLE_MS and TAKEOVER_ANSWER_MS stay
 * as they are, so a colleague who asks never waits more than 2 minutes.
 */
export const MCP_LOCK_EXPIRY_MS = 900_000;
/** How often the platform applies the rules above to every lock (`sweep`). */
export const LOCK_SWEEP_MS = 15_000;

/** The lock is someone else's: 423 `locked`, with the holder's name in the message and their view of it. */
export class LockError extends PlatformError {
  constructor(readonly lock: LockView) {
    super(423, 'locked', t().platform.lockedBy({ name: lock.holder.name }));
    this.name = 'LockError';
  }
}

export interface CreativeLocksOptions {
  now?: () => number;
  audit: AuditLog;
  /** True while an agent runs on the project's `scope` (the platform's agent runs: creative slug, or '@project'). */
  agentRunning(ws: string, project: string, scope: string): boolean;
  /** Every change of a lock (taken, takeover asked or answered, passed, released, an agent started or ended on it). */
  onChange(ws: string, project: string, scope: string, lock: LockView | null): void;
}

interface Row {
  workspace_id: string; project: string; scope: string; holder_id: string; since: number;
  last_seen_at: number; last_active_at: number; takeover_by: string | null; takeover_at: number | null;
  /**
   * 'mcp' when the holder's last take or heartbeat came from the remote MCP (its own expiry, MCP_LOCK_EXPIRY_MS). The
   * local plugin's 'plugin' locks were released at 0.3.0 (migration 15).
   */
  via: LockVia;
}

type LockVia = 'mcp' | null;

type Actor = Pick<PlatformActor, 'userId' | 'label' | 'via' | 'tokenName'> | null;

const viaOf = (a: Pick<PlatformActor, 'via'>): LockVia => (a.via === 'mcp' ? 'mcp' : null);

/** How long the row lives without a heartbeat (and with no agent running there). */
const expiryOf = (row: Pick<Row, 'via'>): number => (row.via === 'mcp' ? MCP_LOCK_EXPIRY_MS : LOCK_EXPIRY_MS);

const agentBusy = () => new PlatformError(409, 'agent-running', t().platform.lockAgentRunning);

/**
 * Server phase 4, Task 8 (spec §11): who edits a creative (scope = its slug) or the project's brand kit (scope =
 * '@project') right now. One row per lock in `creative_locks`; a creative lock and the project lock never block each other.
 *
 * - A lock is taken by opening the creative (`acquire`), implicitly by the first change to it (`check`, from the route
 *   policy), or by an agent run that starts on it (`claimForRun`). A variant (`foo~b`) shares its host's lock
 *   (`lockScopeOf`, applied by every public method). The holder keeps it with heartbeats; a lock with none for 2 min
 *   (15 min for one held through the remote MCP) expires, unless an agent runs on it: an agent run holds its starter's lock until it ends (then the rules apply again,
 *   `agentChanged`).
 * - Another member asks to take over (`requestTakeover`); the holder gives or keeps it (`answerTakeover`). With no answer
 *   in 2 min, or with a holder inactive for 10 min, the lock passes to the requester. Never while an agent runs.
 *
 * Every change is audited (`lock.*`, target `<project>/<scope>`) and reported to `onChange`; heartbeats are neither.
 */
export class CreativeLocks {
  private readonly now: () => number;

  constructor(private readonly store: PlatformDb, private readonly opts: CreativeLocksOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Takes the lock for `user`, or refreshes it when it is theirs already; someone else's: LockError (423). */
  acquire(ws: string, project: string, rawScope: string, user: PlatformActor): LockView {
    const scope = lockScopeOf(rawScope);
    const row = this.current(ws, project, scope);
    if (!row) return this.take(ws, project, scope, user, false);
    if (row.holder_id !== user.userId) throw new LockError(this.view(row));
    return this.view(this.touch(row, true, viaOf(user)));
  }

  /** The holder's page is still there (`active`: the person did something since the last beat). Free: taken again. */
  heartbeat(ws: string, project: string, rawScope: string, user: PlatformActor, active: boolean): LockView {
    const scope = lockScopeOf(rawScope);
    const row = this.current(ws, project, scope);
    if (!row) return this.take(ws, project, scope, user, false);
    if (row.holder_id !== user.userId) throw new LockError(this.view(row));
    return this.view(this.touch(row, active, viaOf(user)));
  }

  /**
   * Remote MCP: the heartbeat every MCP tool that touches the scope sends (a stateless MCP has no page to beat from). Free:
   * taken; the person's own: refreshed as active, and held `via: 'mcp'` from now (its 15-minute expiry); someone else's:
   * LockError (423), with their view.
   */
  touchMcp(ws: string, project: string, rawScope: string, user: PlatformActor): LockView {
    return this.heartbeat(ws, project, rawScope, { ...user, via: 'mcp' }, true);
  }

  /**
   * The holder lets go. While an agent runs there the lock stays (the agent works under it) and expires as soon as the
   * agent ends. Anyone else's call changes nothing.
   */
  release(ws: string, project: string, rawScope: string, user: PlatformActor): void {
    const scope = lockScopeOf(rawScope);
    const row = this.current(ws, project, scope);
    if (!row || row.holder_id !== user.userId) return;
    if (this.opts.agentRunning(ws, project, scope)) {
      this.store.db.prepare('UPDATE creative_locks SET last_seen_at = ? WHERE workspace_id = ? AND project = ? AND scope = ?')
        .run(this.now() - expiryOf(row), ws, project, scope);
      return;
    }
    this.drop(row, 'released', user);
  }

  /**
   * Asks the holder for the lock. Free (or already `user`'s): taken. An agent running there: 409 `agent-running`. A holder
   * inactive for 10 min: passed at once. A request by someone else already pending: that one stays (the view says whose).
   */
  requestTakeover(ws: string, project: string, rawScope: string, user: PlatformActor): LockView {
    const scope = lockScopeOf(rawScope);
    const row = this.current(ws, project, scope);
    if (!row) return this.take(ws, project, scope, user, false);
    if (row.holder_id === user.userId) return this.view(row);
    if (this.opts.agentRunning(ws, project, scope)) throw agentBusy();
    if (this.now() - row.last_active_at >= LOCK_IDLE_MS) return this.view(this.transfer(row, user.userId, 'inactive', user));
    if (row.takeover_by !== null) return this.view(row);
    const at = this.now();
    this.store.db.prepare('UPDATE creative_locks SET takeover_by = ?, takeover_at = ? WHERE workspace_id = ? AND project = ? AND scope = ?')
      .run(user.userId, at, ws, project, scope);
    const next = { ...row, takeover_by: user.userId, takeover_at: at };
    this.log(next, 'lock.takeover.requested', user, { holder: row.holder_id });
    return this.changed(next);
  }

  /**
   * The holder's answer to the pending request: `give` passes the lock to the requester (not while an agent runs there:
   * 409 `agent-running`), otherwise the request is cleared. Not the holder, or nothing asked: 409 `no-takeover`.
   */
  answerTakeover(ws: string, project: string, rawScope: string, holder: PlatformActor, give: boolean): LockView | null {
    const scope = lockScopeOf(rawScope);
    const row = this.current(ws, project, scope);
    if (!row || row.holder_id !== holder.userId || row.takeover_by === null) {
      throw new PlatformError(409, 'no-takeover', t().platform.lockNoTakeover);
    }
    if (give && this.opts.agentRunning(ws, project, scope)) throw agentBusy();
    this.log(row, 'lock.takeover.answered', holder, { give, requester: row.takeover_by });
    if (give) return this.view(this.transfer(row, row.takeover_by, 'given', holder));
    this.store.db.prepare('UPDATE creative_locks SET takeover_by = NULL, takeover_at = NULL WHERE workspace_id = ? AND project = ? AND scope = ?')
      .run(ws, project, scope);
    return this.changed({ ...row, takeover_by: null, takeover_at: null });
  }

  /**
   * The route policy's check of a change to the scope: free → taken for `user` (implicitly) and null; `user`'s → null (a
   * change counts as activity); someone else's → their view (the change is refused). `o.uiExpiry`: a free lock is taken
   * with the UI's expiry even for an MCP actor (an MCP change outside a draft: no 15-minute lock left behind, M1).
   */
  check(ws: string, project: string, rawScope: string, user: PlatformActor, o: { uiExpiry?: boolean } = {}): LockView | null {
    const scope = lockScopeOf(rawScope);
    const row = this.current(ws, project, scope);
    if (!row) { this.take(ws, project, scope, user, true, o.uiExpiry ? null : viaOf(user)); return null; }
    if (row.holder_id !== user.userId) return this.view(row);
    this.touch(row, true);
    return null;
  }

  /**
   * Phase 7 (a dry-run sync): read-only. Someone else's lock: its view; free or the user's own: null. A free lock is not
   * taken and the user's own is not refreshed.
   */
  peek(ws: string, project: string, rawScope: string, user: PlatformActor): LockView | null {
    const row = this.current(ws, project, lockScopeOf(rawScope));
    return row && row.holder_id !== user.userId ? this.view(row) : null;
  }

  /**
   * Ruling T8-B: an agent run is about to start on the scope. Free: taken for the run's actor (the run holds it from now
   * on). The actor's own: refreshed. Someone else's: RunLockedError (the run is cancelled before any process starts).
   * A run with no actor (none in this phase) is not checked. `whileWaiting` (ruling F-B): the claim of a run that resumes
   * after waiting for a Claude account (only the refusal's wording differs).
   */
  claimForRun(ws: string, project: string, rawScope: string, actor: PlatformActor | null, opts: { whileWaiting?: boolean } = {}): void {
    if (!actor) return;
    const scope = lockScopeOf(rawScope);
    const row = this.current(ws, project, scope);
    if (!row) { this.take(ws, project, scope, actor, true); return; }
    if (row.holder_id !== actor.userId) throw new RunLockedError(this.nameOf(row.holder_id), { scope, ...opts });
    this.touch(row, true);
  }

  /** The workspace's locks, with the rules applied first. */
  list(ws: string): LockView[] {
    const rows = this.store.db.prepare('SELECT * FROM creative_locks WHERE workspace_id = ? ORDER BY project, scope').all(ws) as unknown as Row[];
    return rows.map((r) => this.settle(r).row).filter((r): r is Row => r !== null).map((r) => this.view(r));
  }

  /** Applies expiry and transfers to every lock (the platform runs it every LOCK_SWEEP_MS). */
  sweep(): void {
    const rows = this.store.db.prepare('SELECT * FROM creative_locks').all() as unknown as Row[];
    for (const r of rows) this.settle(r);
  }

  /**
   * An agent started or ended on the scope (the platform's agent runs say so): a lock there is reported again (its
   * `agentRunning` changed), or expires / passes now that the agent no longer holds it.
   */
  agentChanged(ws: string, project: string, rawScope: string): void {
    const scope = lockScopeOf(rawScope);
    const row = this.row(ws, project, scope);
    if (!row) return;
    const { row: after, changed } = this.settle(row);
    if (after && !changed) this.changed(after);
  }

  /** A user lost access (removed from the workspace, made a viewer, disabled): their locks go, their requests too. */
  releaseAllOf(userId: string, ws?: string): void {
    const where = ws === undefined ? '' : ' AND workspace_id = ?';
    const args = ws === undefined ? [userId] : [userId, ws];
    const held = this.store.db.prepare(`SELECT * FROM creative_locks WHERE holder_id = ?${where}`).all(...args) as unknown as Row[];
    for (const r of held) this.drop(r, 'access-removed', null);
    const asked = this.store.db.prepare(`SELECT * FROM creative_locks WHERE takeover_by = ?${where}`).all(...args) as unknown as Row[];
    for (const r of asked) {
      this.store.db.prepare('UPDATE creative_locks SET takeover_by = NULL, takeover_at = NULL WHERE workspace_id = ? AND project = ? AND scope = ?')
        .run(r.workspace_id, r.project, r.scope);
      this.changed({ ...r, takeover_by: null, takeover_at: null });
    }
  }

  // ---- internals ----

  private row(ws: string, project: string, scope: string): Row | null {
    return (this.store.db.prepare('SELECT * FROM creative_locks WHERE workspace_id = ? AND project = ? AND scope = ?').get(ws, project, scope) as Row | undefined) ?? null;
  }

  /** The lock as it stands once the rules are applied (null: free). */
  private current(ws: string, project: string, scope: string): Row | null {
    const row = this.row(ws, project, scope);
    return row ? this.settle(row).row : null;
  }

  /** Expiry, then the takeover rules; nothing while an agent runs there. `changed`: a change was reported. */
  private settle(row: Row): { row: Row | null; changed: boolean } {
    if (this.opts.agentRunning(row.workspace_id, row.project, row.scope)) return { row, changed: false };
    const now = this.now();
    if (now - row.last_seen_at >= expiryOf(row)) {
      this.drop(row, 'expired', null);
      return { row: null, changed: true };
    }
    if (row.takeover_by !== null) {
      const unanswered = now - (row.takeover_at ?? now) >= TAKEOVER_ANSWER_MS;
      const idle = now - row.last_active_at >= LOCK_IDLE_MS;
      if (unanswered || idle) return { row: this.transfer(row, row.takeover_by, unanswered ? 'no-answer' : 'inactive', null), changed: true };
    }
    return { row, changed: false };
  }

  private take(ws: string, project: string, scope: string, user: PlatformActor, implicit: boolean, via: LockVia = viaOf(user)): LockView {
    const now = this.now();
    const row: Row = {
      workspace_id: ws, project, scope, holder_id: user.userId, since: now, last_seen_at: now, last_active_at: now, takeover_by: null, takeover_at: null,
      via,
    };
    this.store.db.prepare(
      `INSERT INTO creative_locks (workspace_id, project, scope, holder_id, since, last_seen_at, last_active_at, takeover_by, takeover_at, via)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
    ).run(ws, project, scope, user.userId, now, now, now, row.via);
    this.log(row, 'lock.taken', user, implicit ? { implicit: true } : {});
    return this.changed(row);
  }

  /** Refreshes the lock; `via` (a take or a heartbeat of the holder): where it is held from now, else unchanged. */
  private touch(row: Row, active: boolean, via?: LockVia): Row {
    const now = this.now();
    const next = { ...row, last_seen_at: now, last_active_at: active ? now : row.last_active_at, ...(via !== undefined ? { via } : {}) };
    this.store.db.prepare('UPDATE creative_locks SET last_seen_at = ?, last_active_at = ?, via = ? WHERE workspace_id = ? AND project = ? AND scope = ?')
      .run(next.last_seen_at, next.last_active_at, next.via, row.workspace_id, row.project, row.scope);
    if (via !== undefined && via !== row.via) this.changed(next);
    return next;
  }

  private transfer(row: Row, to: string, reason: 'given' | 'no-answer' | 'inactive', actor: Actor): Row {
    const now = this.now();
    const next: Row = { ...row, holder_id: to, since: now, last_seen_at: now, last_active_at: now, takeover_by: null, takeover_at: null, via: null };
    this.store.db.prepare(
      `UPDATE creative_locks SET holder_id = ?, since = ?, last_seen_at = ?, last_active_at = ?, takeover_by = NULL, takeover_at = NULL, via = NULL
       WHERE workspace_id = ? AND project = ? AND scope = ?`,
    ).run(to, now, now, now, row.workspace_id, row.project, row.scope);
    this.log(next, 'lock.transferred', actor, { from: row.holder_id, to, reason });
    this.changed(next);
    return next;
  }

  private drop(row: Row, reason: 'released' | 'expired' | 'access-removed', actor: Actor): void {
    this.store.db.prepare('DELETE FROM creative_locks WHERE workspace_id = ? AND project = ? AND scope = ?').run(row.workspace_id, row.project, row.scope);
    this.log(row, 'lock.released', actor, { holder: row.holder_id, reason });
    this.notify(row, null);
  }

  /** Reports the row's view and returns it. */
  private changed(row: Row): LockView {
    const view = this.view(row);
    this.notify(row, view);
    return view;
  }

  private notify(row: Row, view: LockView | null): void {
    try { this.opts.onChange(row.workspace_id, row.project, row.scope, view); } catch { /* a listener never stops a lock change */ }
  }

  private log(row: Row, action: string, actor: Actor, details: Record<string, unknown>): void {
    this.opts.audit.append({
      ...(actor ? auditActorOf(actor) : { actorType: 'system' as const, actorId: null, actorLabel: 'system' }),
      workspaceId: row.workspace_id, action, target: `${row.project}/${row.scope}`, details,
    });
  }

  /** The display name of a user (decision 2036: the users table's name, never the email). */
  private nameOf(userId: string): string {
    return (this.store.db.prepare('SELECT name FROM users WHERE id = ?').get(userId) as { name: string } | undefined)?.name ?? '?';
  }

  private view(row: Row): LockView {
    return {
      project: row.project, scope: row.scope,
      holder: { userId: row.holder_id, name: this.nameOf(row.holder_id) },
      since: row.since, lastActiveAt: row.last_active_at,
      agentRunning: this.opts.agentRunning(row.workspace_id, row.project, row.scope),
      takeover: row.takeover_by === null ? null : { userId: row.takeover_by, name: this.nameOf(row.takeover_by), askedAt: row.takeover_at ?? row.since },
      ...(row.via !== null ? { via: row.via } : {}),
    };
  }
}
