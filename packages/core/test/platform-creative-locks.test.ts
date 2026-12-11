// @vitest-environment node
/**
 * Server phase 4, Task 8 (spec §11): creative and project locks — taking, heartbeats, expiry, takeover and transfer,
 * the agent that holds a lock while it runs (Review Focus 3), audit entries and change events.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROJECT_LOCK_SCOPE, type LockView, type PlatformActor } from '@motion-studio/shared';
import { Git } from '../src/git.ts';
import { t } from '../src/i18n.ts';
import type { RunLeaseRequest } from '../src/agent/run-hooks.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { ClaudeAccounts } from '../src/platform/claude-accounts.ts';
import {
  CreativeLocks, LockError, LOCK_EXPIRY_MS, LOCK_IDLE_MS, LOCK_SWEEP_MS, TAKEOVER_ANSWER_MS,
} from '../src/platform/creative-locks.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { PlatformError } from '../src/platform/guards.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import type { ServerDeps } from '../src/server/app.ts';

let dir: string;
let p: PlatformDb;
let clock: number;
const now = () => clock;
let running: Set<string>;
let changes: Array<{ ws: string; project: string; scope: string; lock: LockView | null }>;
let locks: CreativeLocks;
const WS = '00000000-0000-4000-8000-000000000001';

const user = (id: string, name: string): PlatformActor => {
  p.db.prepare('INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)').run(id, `${id}@x.test`, name, 'x', 0);
  return { userId: id, label: `${id}@x.test`, role: 'member' };
};
let ann: PlatformActor;
let bob: PlatformActor;
let cid: PlatformActor;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-locks-'));
  p = openPlatformDb(dir);
  clock = Date.UTC(2026, 11, 11, 12, 0, 0);
  running = new Set();
  changes = [];
  locks = new CreativeLocks(p, {
    now, audit: new AuditLog(p, now),
    agentRunning: (ws, project, scope) => running.has(`${ws}/${project}/${scope}`),
    onChange: (ws, project, scope, lock) => { changes.push({ ws, project, scope, lock }); },
  });
  ann = user('u-ann', 'Ann');
  bob = user('u-bob', 'Bob');
  cid = user('u-cid', 'Cid');
});
afterEach(() => {
  p.close();
  rmSync(dir, { recursive: true, force: true });
});

const audits = () => p.db.prepare('SELECT action, actor_label, target, details_json FROM audit_log ORDER BY id').all() as Array<{ action: string; actor_label: string; target: string | null; details_json: string | null }>;
const actions = () => audits().map((a) => a.action);
const thrown = (fn: () => unknown): unknown => { try { fn(); } catch (err) { return err; } throw new Error('did not throw'); };

describe('CreativeLocks', () => {
  it('acquire, second user gets 423 with the holder\'s name', () => {
    const view = locks.acquire(WS, 'acme', 'promo', ann);
    expect(view).toEqual({
      project: 'acme', scope: 'promo', holder: { userId: 'u-ann', name: 'Ann' }, since: clock, lastActiveAt: clock,
      agentRunning: false, takeover: null,
    });
    // The holder again: the same lock, not a new one.
    clock += 1000;
    expect(locks.acquire(WS, 'acme', 'promo', ann).since).toBe(clock - 1000);
    const err = thrown(() => locks.acquire(WS, 'acme', 'promo', bob));
    expect(err).toBeInstanceOf(LockError);
    expect(err).toBeInstanceOf(PlatformError);
    const e = err as LockError;
    expect(e.status).toBe(423);
    expect(e.platformCode).toBe('locked');
    expect(e.message).toBe(t().platform.lockedBy({ name: 'Ann' }));
    expect(e.lock.holder.name).toBe('Ann');
    // Another creative, and the project lock, are free: they never block each other.
    expect(locks.acquire(WS, 'acme', 'other', bob).holder.userId).toBe('u-bob');
    expect(locks.acquire(WS, 'acme', PROJECT_LOCK_SCOPE, bob).holder.userId).toBe('u-bob');
    expect(locks.list(WS).map((l) => l.scope).sort()).toEqual(['@project', 'other', 'promo']);
    expect(locks.list('00000000-0000-4000-8000-000000000002')).toEqual([]);
    // Ids and emails beyond the view never leave: no email in a view.
    expect(JSON.stringify(locks.list(WS))).not.toContain('@x.test');
  });

  it('check takes a free lock implicitly and returns null; the holder passes; another user gets the holder\'s view', () => {
    expect(locks.check(WS, 'acme', 'promo', ann)).toBeNull();
    expect(locks.list(WS)[0]!.holder.userId).toBe('u-ann');
    expect(locks.check(WS, 'acme', 'promo', ann)).toBeNull();
    expect(locks.check(WS, 'acme', 'promo', bob)?.holder).toEqual({ userId: 'u-ann', name: 'Ann' });
    expect(actions().filter((a) => a === 'lock.taken')).toHaveLength(1);
  });

  it('a write by the holder counts as activity', () => {
    locks.acquire(WS, 'acme', 'promo', ann);
    clock += 60_000;
    locks.check(WS, 'acme', 'promo', ann);
    expect(locks.list(WS)[0]!.lastActiveAt).toBe(clock);
  });

  it('no heartbeat for 2 min expires the lock; with an agent running it stays until the agent ends', () => {
    locks.acquire(WS, 'acme', 'promo', ann);
    clock += LOCK_EXPIRY_MS - 1;
    locks.sweep();
    expect(locks.list(WS)).toHaveLength(1);
    locks.heartbeat(WS, 'acme', 'promo', ann, false);
    clock += LOCK_EXPIRY_MS - 1;
    locks.sweep();
    expect(locks.list(WS)).toHaveLength(1); // the heartbeat kept it
    clock += 1;
    locks.sweep();
    expect(locks.list(WS)).toEqual([]);
    expect(changes.at(-1)).toEqual({ ws: WS, project: 'acme', scope: 'promo', lock: null });
    const released = audits().find((a) => a.action === 'lock.released')!;
    expect(released.target).toBe('acme/promo');
    expect(JSON.parse(released.details_json!)).toMatchObject({ reason: 'expired' });

    // Review Focus 3: the holder's tab crashes while an agent runs on the creative.
    locks.acquire(WS, 'acme', 'promo', ann);
    running.add(`${WS}/acme/promo`);
    locks.agentChanged(WS, 'acme', 'promo');
    expect(changes.at(-1)!.lock?.agentRunning).toBe(true);
    clock += 30 * 60_000;
    locks.sweep();
    expect(locks.list(WS)).toHaveLength(1);
    expect(locks.list(WS)[0]!.agentRunning).toBe(true);
    // Another user can neither take it nor write.
    expect(thrown(() => locks.acquire(WS, 'acme', 'promo', bob))).toBeInstanceOf(LockError);
    expect(locks.check(WS, 'acme', 'promo', bob)?.holder.userId).toBe('u-ann');
    // The agent ends: the lock had no heartbeat for long, so it expires at once.
    running.delete(`${WS}/acme/promo`);
    locks.agentChanged(WS, 'acme', 'promo');
    expect(locks.list(WS)).toEqual([]);
    expect(changes.at(-1)!.lock).toBeNull();
  });

  it('releasing while an agent runs keeps the lock until the agent ends', () => {
    locks.acquire(WS, 'acme', 'promo', ann);
    running.add(`${WS}/acme/promo`);
    locks.release(WS, 'acme', 'promo', ann);
    expect(locks.list(WS)).toHaveLength(1);
    running.delete(`${WS}/acme/promo`);
    locks.agentChanged(WS, 'acme', 'promo');
    expect(locks.list(WS)).toEqual([]);
  });

  it('release by the holder frees the lock; by anyone else it changes nothing', () => {
    locks.acquire(WS, 'acme', 'promo', ann);
    locks.release(WS, 'acme', 'promo', bob);
    expect(locks.list(WS)).toHaveLength(1);
    locks.release(WS, 'acme', 'promo', ann);
    expect(locks.list(WS)).toEqual([]);
    expect(locks.acquire(WS, 'acme', 'promo', bob).holder.userId).toBe('u-bob');
  });

  it('a heartbeat from someone else answers 423; on a free lock it takes it', () => {
    locks.acquire(WS, 'acme', 'promo', ann);
    expect(thrown(() => locks.heartbeat(WS, 'acme', 'promo', bob, true))).toBeInstanceOf(LockError);
    expect(locks.heartbeat(WS, 'acme', 'free', bob, true).holder.userId).toBe('u-bob');
  });

  it('takeover: holder answers give → requester holds; no answer in 2 min → requester holds; holder inactive 10 min → passes at once', () => {
    // 1. The holder gives.
    locks.acquire(WS, 'acme', 'promo', ann);
    const asked = locks.requestTakeover(WS, 'acme', 'promo', bob);
    expect(asked.holder.userId).toBe('u-ann');
    expect(asked.takeover).toEqual({ userId: 'u-bob', name: 'Bob', askedAt: clock });
    expect(changes.at(-1)!.lock?.takeover?.name).toBe('Bob');
    // Only the holder answers.
    expect((thrown(() => locks.answerTakeover(WS, 'acme', 'promo', cid, true)) as PlatformError).status).toBe(409);
    clock += 5000;
    const given = locks.answerTakeover(WS, 'acme', 'promo', ann, true)!;
    expect(given.holder).toEqual({ userId: 'u-bob', name: 'Bob' });
    expect(given.since).toBe(clock);
    expect(given.takeover).toBeNull();
    expect(actions().slice(-3)).toEqual(['lock.takeover.requested', 'lock.takeover.answered', 'lock.transferred']);

    // 1b. The holder keeps it: the request is cleared.
    locks.requestTakeover(WS, 'acme', 'promo', ann);
    const kept = locks.answerTakeover(WS, 'acme', 'promo', bob, false)!;
    expect(kept.holder.userId).toBe('u-bob');
    expect(kept.takeover).toBeNull();

    // 2. No answer in 2 min: the requester holds (the holder's heartbeats go on).
    locks.requestTakeover(WS, 'acme', 'promo', cid);
    clock += TAKEOVER_ANSWER_MS - 1;
    locks.heartbeat(WS, 'acme', 'promo', bob, true);
    locks.sweep();
    expect(locks.list(WS)[0]!.holder.userId).toBe('u-bob');
    clock += 1;
    locks.sweep();
    expect(locks.list(WS)[0]!.holder.userId).toBe('u-cid');
    const transferred = audits().filter((a) => a.action === 'lock.transferred').at(-1)!;
    expect(JSON.parse(transferred.details_json!)).toMatchObject({ reason: 'no-answer' });

    // 3. The holder inactive for 10 min (heartbeats without activity): a request passes the lock at once.
    for (let i = 0; i < LOCK_IDLE_MS / 30_000; i++) { clock += 30_000; locks.heartbeat(WS, 'acme', 'promo', cid, false); }
    const passed = locks.requestTakeover(WS, 'acme', 'promo', ann);
    expect(passed.holder.userId).toBe('u-ann');
    expect(passed.takeover).toBeNull();
    const last = audits().filter((a) => a.action === 'lock.transferred').at(-1)!;
    expect(JSON.parse(last.details_json!)).toMatchObject({ reason: 'inactive' });
  });

  it('takeover refused 409 agent-running while an agent runs', () => {
    locks.acquire(WS, 'acme', 'promo', ann);
    running.add(`${WS}/acme/promo`);
    const err = thrown(() => locks.requestTakeover(WS, 'acme', 'promo', bob)) as PlatformError;
    expect(err).toBeInstanceOf(PlatformError);
    expect(err.status).toBe(409);
    expect(err.platformCode).toBe('agent-running');
    expect(err.message).toBe(t().platform.lockAgentRunning);
    // A request made before the agent started neither passes on its own nor can be given while it runs.
    running.delete(`${WS}/acme/promo`);
    locks.requestTakeover(WS, 'acme', 'promo', bob);
    running.add(`${WS}/acme/promo`);
    clock += 30 * 60_000;
    locks.heartbeat(WS, 'acme', 'promo', ann, false);
    locks.sweep();
    expect(locks.list(WS)[0]!.holder.userId).toBe('u-ann');
    expect((thrown(() => locks.answerTakeover(WS, 'acme', 'promo', ann, true)) as PlatformError).platformCode).toBe('agent-running');
  });

  it('every change writes its audit entry and fires onChange', () => {
    locks.acquire(WS, 'acme', 'promo', ann);
    locks.requestTakeover(WS, 'acme', 'promo', bob);
    locks.answerTakeover(WS, 'acme', 'promo', ann, false);
    locks.release(WS, 'acme', 'promo', ann);
    expect(actions()).toEqual(['lock.taken', 'lock.takeover.requested', 'lock.takeover.answered', 'lock.released']);
    expect(changes.map((c) => c.lock === null ? null : c.lock.holder.name)).toEqual(['Ann', 'Ann', 'Ann', null]);
    expect(audits().every((a) => a.target === 'acme/promo')).toBe(true);
    expect(audits()[0]!.actor_label).toBe('u-ann@x.test');
    // Heartbeats are not audited.
    locks.acquire(WS, 'acme', 'promo', ann);
    const before = audits().length;
    locks.heartbeat(WS, 'acme', 'promo', ann, true);
    expect(audits()).toHaveLength(before);
  });

  it('releaseAllOf drops a user\'s locks (in one workspace or all) and their pending takeovers', () => {
    const other = '00000000-0000-4000-8000-000000000002';
    locks.acquire(WS, 'acme', 'promo', ann);
    locks.acquire(WS, 'acme', 'b', bob);
    locks.requestTakeover(WS, 'acme', 'b', ann);
    locks.acquire(other, 'acme', 'promo', ann);
    locks.releaseAllOf('u-ann', WS);
    expect(locks.list(WS).map((l) => [l.scope, l.holder.userId, l.takeover])).toEqual([['b', 'u-bob', null]]);
    expect(locks.list(other)).toHaveLength(1);
    locks.releaseAllOf('u-ann');
    expect(locks.list(other)).toEqual([]);
    const released = audits().filter((a) => a.action === 'lock.released');
    expect(released.map((a) => JSON.parse(a.details_json!).reason)).toEqual(['access-removed', 'access-removed']);
  });

  it('the sweep runs every 15 s', () => {
    expect(LOCK_SWEEP_MS).toBe(15_000);
    expect(LOCK_EXPIRY_MS).toBe(120_000);
    expect(TAKEOVER_ANSWER_MS).toBe(120_000);
    expect(LOCK_IDLE_MS).toBe(600_000);
  });
});

describe('locks and agent runs (WorkspaceHost)', () => {
  it('an agent run on a locked creative keeps the lock past its heartbeats; its end lets the lock expire', async () => {
    const ADMIN = { userId: 'u-admin', label: 'boss@x.test' };
    const audit = new AuditLog(p, now);
    const accounts = new ClaudeAccounts(p, randomBytes(32), dir, { verify: async () => ({ ok: true }), now, audit });
    const ws = new Workspaces(p, dir, now).create('One', 'u-admin').id;
    const a = await accounts.add('A', 'oauth-token', 'sk-ant-oat01-AAAAsecret_0123456789abcdef', ADMIN);
    accounts.assign(ws, [a.id], ADMIN);
    const seen: Array<ServerDeps['runHooks']> = [];
    const build = async (deps: ServerDeps) => {
      seen.push(deps.runHooks);
      deps.onRoute?.({ method: 'GET', url: '/api/x' });
      return Fastify();
    };
    const baseDeps = { git: new Git(), runner: { start: () => { throw new Error('no'); } }, doctor: async () => [], sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null };
    const host = new WorkspaceHost({ dataDir: dir, store: p, secretKey: randomBytes(32), baseDeps, build: build as never, claudeAccounts: accounts, now });
    const events: unknown[] = [];
    try {
      await host.get(ws);
      host.locks.acquire(ws, 'acme', 'promo', ann);
      const req: RunLeaseRequest = {
        jobId: 'j1', kind: 'creative', projectSlug: 'acme', projectDir: '/x/acme', creativeSlug: 'promo',
        actor: ann, signal: new AbortController().signal, onWaiting: () => {},
      };
      const unsubscribe = host.subscribe(ws, (m) => events.push(m));
      const lease = await seen[0]!.begin(req);
      expect(events.at(-1)).toMatchObject({ type: 'lock', project: 'acme', scope: 'promo', lock: { agentRunning: true } });
      clock += 10 * 60_000;
      host.locks.sweep();
      expect(host.locks.list(ws)).toHaveLength(1);
      lease.end({ status: 'succeeded' });
      expect(host.locks.list(ws)).toEqual([]);
      expect(events.at(-1)).toEqual({ type: 'lock', project: 'acme', scope: 'promo', lock: null });
      unsubscribe();
    } finally {
      await host.close();
    }
  });
});
