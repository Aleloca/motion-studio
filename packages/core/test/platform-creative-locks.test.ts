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
import { fileURLToPath } from 'node:url';
import type { JobSummary } from '@motion-studio/shared';
import { AppConfigStore } from '../src/app-config.ts';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git } from '../src/git.ts';
import { buildTestCore } from './helpers/core-app.ts';
import { t } from '../src/i18n.ts';
import { RunLockedError, type RunLeaseRequest } from '../src/agent/run-hooks.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { ClaudeAccounts } from '../src/platform/claude-accounts.ts';
import { PlatformAgentRuns } from '../src/platform/agent-runs.ts';
import { ServerJobGate } from '../src/platform/server-job-gate.ts';
import { JobCancelledError } from '../src/jobs/job-queue.ts';
import {
  CreativeLocks, LockError, LOCK_EXPIRY_MS, LOCK_IDLE_MS, LOCK_SWEEP_MS, MCP_LOCK_EXPIRY_MS, TAKEOVER_ANSWER_MS,
} from '../src/platform/creative-locks.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { PlatformError } from '../src/platform/guards.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import type { ServerDeps } from '../src/server/app.ts';
import { testDownloads } from './helpers/downloads.ts';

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

  it('a lock taken through the remote MCP says so (via mcp); a later heartbeat from the app clears it, and each change is reported', () => {
    const plugin: PlatformActor = { ...ann, via: 'mcp', tokenName: 'Claude' };
    expect(locks.acquire(WS, 'acme', 'promo', plugin).via).toBe('mcp');
    expect(locks.list(WS)[0]!.via).toBe('mcp');
    clock += 1000;
    expect(locks.heartbeat(WS, 'acme', 'promo', plugin, false).via).toBe('mcp');
    const before = changes.length;
    clock += 1000;
    const browser = locks.heartbeat(WS, 'acme', 'promo', ann, true);
    expect(browser).not.toHaveProperty('via');
    expect(locks.list(WS)[0]).not.toHaveProperty('via');
    expect(changes.slice(before).map((c) => c.lock?.via)).toEqual([undefined]);
    // Back in Claude: the label returns.
    expect(locks.heartbeat(WS, 'acme', 'promo', plugin, true).via).toBe('mcp');
    // A lock passed to someone else is the app's until their own take or heartbeat says otherwise.
    locks.requestTakeover(WS, 'acme', 'promo', bob);
    expect(locks.answerTakeover(WS, 'acme', 'promo', plugin, true)).not.toHaveProperty('via');
  });

  it('an actor of the retired plugin (via plugin) holds a lock as the app does', () => {
    expect(locks.acquire(WS, 'acme', 'promo', { ...ann, via: 'plugin', tokenName: 'Laptop' })).not.toHaveProperty('via');
  });

  describe('locks held through the remote MCP (via mcp)', () => {
    const mcp = (a: PlatformActor): PlatformActor => ({ ...a, via: 'mcp', tokenName: 'Claude' });

    it('an mcp lock survives 2 minutes without heartbeat and expires after 15', () => {
      expect(MCP_LOCK_EXPIRY_MS).toBe(900_000);
      expect(locks.touchMcp(WS, 'acme', 'promo', mcp(ann)).via).toBe('mcp');
      clock += LOCK_EXPIRY_MS + 1;
      locks.sweep();
      expect(locks.list(WS).map((l) => [l.holder.userId, l.via])).toEqual([['u-ann', 'mcp']]);
      // Each MCP call is a heartbeat: the 15 minutes start again.
      clock += MCP_LOCK_EXPIRY_MS - LOCK_EXPIRY_MS - 2;
      expect(locks.touchMcp(WS, 'acme', 'promo', mcp(ann)).holder.userId).toBe('u-ann');
      clock += MCP_LOCK_EXPIRY_MS - 1;
      locks.sweep();
      expect(locks.list(WS)).toHaveLength(1);
      clock += 1;
      locks.sweep();
      expect(locks.list(WS)).toEqual([]);
      expect(JSON.parse(audits().filter((a) => a.action === 'lock.released').at(-1)!.details_json!)).toMatchObject({ reason: 'expired' });
      // Someone else's: touchMcp answers 423 with the holder.
      locks.acquire(WS, 'acme', 'promo', bob);
      expect(thrown(() => locks.touchMcp(WS, 'acme', 'promo', mcp(ann)))).toBeInstanceOf(LockError);
      // A heartbeat from the app gives the lock the app's 2 minutes again.
      locks.release(WS, 'acme', 'promo', bob);
      locks.touchMcp(WS, 'acme', 'promo', mcp(ann));
      expect(locks.heartbeat(WS, 'acme', 'promo', ann, true)).not.toHaveProperty('via');
      clock += LOCK_EXPIRY_MS;
      locks.sweep();
      expect(locks.list(WS)).toEqual([]);
    });

    it('a colleague takes an mcp lock at once after 10 idle minutes', () => {
      locks.touchMcp(WS, 'acme', 'promo', mcp(ann));
      clock += LOCK_IDLE_MS - 1;
      const asked = locks.requestTakeover(WS, 'acme', 'promo', bob);
      expect(asked.holder.userId).toBe('u-ann');
      expect(asked.takeover?.userId).toBe('u-bob');
      // The pending request passes at the 10-minute mark (the lock has not expired meanwhile).
      clock += 1;
      locks.sweep();
      const now = locks.list(WS)[0]!;
      expect(now.holder.userId).toBe('u-bob');
      expect(now).not.toHaveProperty('via');
      expect(JSON.parse(audits().filter((a) => a.action === 'lock.transferred').at(-1)!.details_json!)).toMatchObject({ reason: 'inactive' });
      // A new request on an mcp lock idle for 10 minutes passes at once.
      locks.release(WS, 'acme', 'promo', bob);
      locks.touchMcp(WS, 'acme', 'promo', mcp(ann));
      clock += LOCK_IDLE_MS;
      const passed = locks.requestTakeover(WS, 'acme', 'promo', cid);
      expect(passed.holder.userId).toBe('u-cid');
      expect(JSON.parse(audits().filter((a) => a.action === 'lock.transferred').at(-1)!.details_json!)).toMatchObject({ reason: 'inactive' });
    });

    it('takeover of an mcp lock passes after 2 minutes unanswered', () => {
      locks.touchMcp(WS, 'acme', 'promo', mcp(ann));
      clock += 1000;
      locks.requestTakeover(WS, 'acme', 'promo', bob);
      clock += TAKEOVER_ANSWER_MS - 1;
      locks.sweep();
      expect(locks.list(WS)[0]!.holder.userId).toBe('u-ann');
      clock += 1;
      locks.sweep();
      expect(locks.list(WS)[0]!.holder.userId).toBe('u-bob');
      expect(JSON.parse(audits().filter((a) => a.action === 'lock.transferred').at(-1)!.details_json!)).toMatchObject({ reason: 'no-answer' });
    });

    it('releasing an mcp lock while an agent runs lets it expire as soon as the agent ends', () => {
      locks.touchMcp(WS, 'acme', 'promo', mcp(ann));
      running.add(`${WS}/acme/promo`);
      locks.release(WS, 'acme', 'promo', mcp(ann));
      expect(locks.list(WS)).toHaveLength(1);
      running.clear();
      locks.agentChanged(WS, 'acme', 'promo');
      expect(locks.list(WS)).toEqual([]);
    });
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
    const baseDeps = { git: new Git(), runner: { start: () => { throw new Error('no'); } }, doctor: async () => [], sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [] };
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

describe('the lock of an agent run (rulings T8-A, T8-B, T8-C)', () => {
  const ADMIN = { userId: 'u-admin', label: 'boss@x.test' };
  let host: WorkspaceHost;
  let ws: string;
  let accountId: string;
  let accounts: ClaudeAccounts;
  let hooks: NonNullable<ServerDeps['runHooks']>;
  beforeEach(async () => {
    const audit = new AuditLog(p, now);
    accounts = new ClaudeAccounts(p, randomBytes(32), dir, { verify: async () => ({ ok: true }), now, audit });
    ws = new Workspaces(p, dir, now).create('One', 'u-admin').id;
    accountId = (await accounts.add('A', 'oauth-token', 'sk-ant-oat01-AAAAsecret_0123456789abcdef', ADMIN)).id;
    accounts.assign(ws, [accountId], ADMIN);
    const seen: Array<ServerDeps['runHooks']> = [];
    const build = async (deps: ServerDeps) => { seen.push(deps.runHooks); deps.onRoute?.({ method: 'GET', url: '/api/x' }); return Fastify(); };
    const baseDeps = { git: new Git(), runner: { start: () => { throw new Error('no'); } }, doctor: async () => [], sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [] };
    host = new WorkspaceHost({ dataDir: dir, store: p, secretKey: randomBytes(32), baseDeps, build: build as never, claudeAccounts: accounts, now });
    await host.get(ws);
    hooks = seen[0]!;
  });
  afterEach(async () => { await host.close(); });
  const req = (over: Partial<RunLeaseRequest> = {}): RunLeaseRequest => ({
    jobId: 'j1', kind: 'creative', projectSlug: 'acme', projectDir: '/x/acme', creativeSlug: 'promo',
    actor: ann, signal: new AbortController().signal, onWaiting: () => {}, ...over,
  });
  const runRows = () => (p.db.prepare('SELECT COUNT(*) AS n FROM agent_runs').get() as { n: number }).n;

  it('T8-B: a run on a free creative takes its lock for the run\'s actor', async () => {
    const lease = await hooks.begin(req());
    expect(host.locks.list(ws)).toEqual([expect.objectContaining({ scope: 'promo', holder: { userId: 'u-ann', name: 'Ann' }, agentRunning: true })]);
    // Nobody else can take it or write while the agent works.
    expect(host.locks.check(ws, 'acme', 'promo', bob)?.holder.name).toBe('Ann');
    lease.end({ status: 'succeeded' });
  });

  it('T8-B: a run on a creative its actor holds starts as usual', async () => {
    host.locks.acquire(ws, 'acme', 'promo', ann);
    const lease = await hooks.begin(req());
    expect(host.locks.list(ws)).toEqual([expect.objectContaining({ holder: { userId: 'u-ann', name: 'Ann' }, agentRunning: true })]);
    lease.end({ status: 'succeeded' });
  });

  it('T8-B: a run on a creative someone else took meanwhile is cancelled before any process, naming the holder', async () => {
    host.locks.acquire(ws, 'acme', 'promo', bob);
    const err = await hooks.begin(req()).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(RunLockedError);
    expect((err as Error).message).toBe(t().jobs.runLockedBy({ name: 'Bob' }));
    expect(runRows()).toBe(0);
    expect(accounts.get(accountId).running).toBe(0);
    expect(host.agentRuns!.agentRunning(ws, 'acme', 'promo')).toBe(false);
    expect(host.locks.list(ws)).toEqual([expect.objectContaining({ holder: { userId: 'u-bob', name: 'Bob' }, agentRunning: false })]);
  });

  it('T8-C: an asset description (a project-level run) neither counts on @project nor takes a lock; a brand analysis does', async () => {
    const asset = await hooks.begin(req({ kind: 'describe', creativeSlug: null }));
    expect(hooks.agentRunning('acme', PROJECT_LOCK_SCOPE)).toBe(false);
    expect(host.locks.list(ws)).toEqual([]);
    // Bob's brand-kit lock is not frozen by it.
    host.locks.acquire(ws, 'acme', PROJECT_LOCK_SCOPE, bob);
    clock += LOCK_EXPIRY_MS;
    host.locks.sweep();
    expect(host.locks.list(ws)).toEqual([]);
    asset.end({ status: 'succeeded' });
    const brand = await hooks.begin(req({ kind: 'brand-analysis', creativeSlug: null }));
    expect(hooks.agentRunning('acme', PROJECT_LOCK_SCOPE)).toBe(true);
    expect(host.locks.list(ws)).toEqual([expect.objectContaining({ scope: PROJECT_LOCK_SCOPE, holder: { userId: 'u-ann', name: 'Ann' }, agentRunning: true })]);
    brand.end({ status: 'succeeded' });
  });

  it('T8-A: an agent on a variant (promo~b) holds and freezes its host\'s lock', async () => {
    host.locks.acquire(ws, 'acme', 'promo', ann);
    const lease = await hooks.begin(req({ creativeSlug: 'promo~b' }));
    expect(host.locks.list(ws)).toEqual([expect.objectContaining({ scope: 'promo', agentRunning: true })]);
    expect(hooks.agentRunning('acme', 'promo')).toBe(true);
    expect(hooks.agentRunning('acme', 'promo~c')).toBe(true);
    expect(() => host.locks.requestTakeover(ws, 'acme', 'promo~b', bob)).toThrow(t().platform.lockAgentRunning);
    lease.end({ status: 'succeeded' });
    expect(hooks.agentRunning('acme', 'promo')).toBe(false);
  });
});

describe('a run waiting for a Claude account mid-run (ruling F-B)', () => {
  const ADMIN = { userId: 'u-admin', label: 'boss@x.test' };
  let ws: string;
  let accountId: string;
  let accounts: ClaudeAccounts;
  let gate: ServerJobGate;
  let runs: PlatformAgentRuns;
  let l2: CreativeLocks;
  /** The first sleep of a wait holds until `wake`; then the clock runs on by itself. */
  let wake: () => void;
  let asleep: Promise<void>;
  beforeEach(async () => {
    const audit = new AuditLog(p, now);
    accounts = new ClaudeAccounts(p, randomBytes(32), dir, { verify: async () => ({ ok: true }), now, audit });
    ws = new Workspaces(p, dir, now).create('One', 'u-admin').id;
    accountId = (await accounts.add('A', 'oauth-token', 'sk-ant-oat01-AAAAsecret_0123456789abcdef', ADMIN)).id;
    accounts.assign(ws, [accountId], ADMIN);
    gate = new ServerJobGate({ store: p, accounts, now });
    let held: Promise<void> | null = new Promise<void>((r) => { wake = r; });
    let fellAsleep!: () => void;
    asleep = new Promise<void>((r) => { fellAsleep = r; });
    // As WorkspaceHost wires them.
    runs = new PlatformAgentRuns({
      store: p, accounts, audit, now,
      sleep: async (ms) => { fellAsleep(); if (held) { await held; held = null; } clock += ms; },
      onRunningChange: (w, project, scope) => l2.agentChanged(w, project, scope),
      claimLock: (w, project, scope, actor, o) => l2.claimForRun(w, project, scope, actor, o),
      onWaiting: (w, jobId) => gate.pause(w, jobId),
      onResumed: (w, jobId) => gate.resume(w, jobId),
    });
    l2 = new CreativeLocks(p, { now, audit, agentRunning: (w, project, scope) => runs.agentRunning(w, project, scope), onChange: () => {} });
  });
  afterEach(() => { gate.close(); });
  const req = (): RunLeaseRequest => ({
    jobId: 'j1', kind: 'creative', projectSlug: 'acme', projectDir: '/x/acme', creativeSlug: 'promo',
    actor: ann, signal: new AbortController().signal, onWaiting: () => {},
  });

  /** A started run whose account hits its limit, and the `next` that waits for the reset (10 min). */
  async function waiting() {
    expect(gate.forWorkspace(ws).admit({ id: 'j1', kind: 'creative' }).ok).toBe(true);
    const lease = await runs.forWorkspace(ws).begin(req());
    expect(gate.runningCount('agent', ws)).toBe(1);
    expect(runs.agentRunning(ws, 'acme', 'promo')).toBe(true);
    lease.observe({ kind: 'rate_limit', status: 'rejected', resetsAt: Math.floor(clock / 1000) + 600 });
    const next = lease.next(undefined);
    next.catch(() => {});
    await asleep;
    return { lease, next };
  }

  it('while it waits the run counts neither in the queue gate nor for agentRunning; it counts again once it goes on', async () => {
    const { lease, next } = await waiting();
    expect(gate.runningCount('agent', ws)).toBe(0);
    expect(gate.runningCount('agent')).toBe(0);
    expect(runs.agentRunning(ws, 'acme', 'promo')).toBe(false);
    // Its place is free meanwhile: with a server limit of 1, another workspace's run (with its own account) may start.
    const ws2 = new Workspaces(p, dir, now).create('Two', 'u-admin').id;
    const b = await accounts.add('B', 'oauth-token', 'sk-ant-oat01-BBBBsecret_0123456789abcdef', { userId: 'u-admin', label: 'boss@x.test' });
    accounts.assign(ws2, [b.id], { userId: 'u-admin', label: 'boss@x.test' });
    gate.setLimits({ server: { agent: 1, render: 1 }, workspaceDefault: { agent: 1, render: 1 } });
    expect(gate.forWorkspace(ws2).admit({ id: 'k1', kind: 'creative' }).ok).toBe(true);
    wake();
    // Free lock on resume (Ann's own, expired meanwhile): taken again for her, and the run goes on.
    const { lease: after } = await next;
    lease.end({ status: 'failed', error: 'limit' });
    expect(after.accountId).toBe(accountId);
    expect(runs.agentRunning(ws, 'acme', 'promo')).toBe(true);
    expect(gate.runningCount('agent', ws)).toBe(1);
    expect(gate.runningCount('agent')).toBe(2); // a brief overshoot of the server limit on resume is accepted
    expect(l2.list(ws)).toEqual([expect.objectContaining({ scope: 'promo', holder: { userId: 'u-ann', name: 'Ann' }, agentRunning: true })]);
    after.end({ status: 'succeeded' });
    expect(runs.agentRunning(ws, 'acme', 'promo')).toBe(false);
  });

  it('its lock may pass meanwhile: resumed with the lock someone else holds, the run is cancelled with RunLockedError', async () => {
    const { lease, next } = await waiting();
    // Ann's tab is gone: no heartbeat, and no agent running holds the lock now: it expires and Bob takes the creative
    // shortly before the reset (the wait's last slice).
    clock += 600_000;
    l2.sweep();
    expect(l2.check(ws, 'acme', 'promo', bob)).toBeNull();
    wake();
    const err = await next.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(RunLockedError);
    expect(err).toBeInstanceOf(JobCancelledError);
    expect((err as Error).message).toBe(t().jobs.runLockLostBy({ name: 'Bob' }));
    lease.end({ status: 'cancelled' });
    expect(runs.agentRunning(ws, 'acme', 'promo')).toBe(false);
    expect(l2.list(ws)).toEqual([expect.objectContaining({ holder: { userId: 'u-bob', name: 'Bob' } })]);
    // No process was recorded for the new account.
    expect((p.db.prepare('SELECT COUNT(*) AS n FROM agent_runs').get() as { n: number }).n).toBe(1);
  });

  it('a brand analysis refused by the project lock says so (not "this creative")', async () => {
    l2.acquire(ws, 'acme', PROJECT_LOCK_SCOPE, bob);
    const err = await runs.forWorkspace(ws).begin({ ...req(), kind: 'brand-analysis', creativeSlug: null }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(RunLockedError);
    expect((err as Error).message).toBe(t().jobs.runLockedProjectBy({ name: 'Bob' }));
  });
});

describe('WorkspaceHost wires the wait to the queue gate (ruling F-B)', () => {
  it('a run waiting in begin for an account leaves the gate\'s count until it goes on', async () => {
    const ADMIN = { userId: 'u-admin', label: 'boss@x.test' };
    const audit = new AuditLog(p, now);
    const accounts = new ClaudeAccounts(p, randomBytes(32), dir, { verify: async () => ({ ok: true }), now: Date.now, audit });
    const ws = new Workspaces(p, dir, now).create('One', 'u-admin').id;
    const a = await accounts.add('A', 'oauth-token', 'sk-ant-oat01-AAAAsecret_0123456789abcdef', ADMIN);
    accounts.assign(ws, [a.id], ADMIN);
    const gate = new ServerJobGate({ store: p, accounts });
    const seen: Array<ServerDeps['runHooks']> = [];
    const build = async (deps: ServerDeps) => { seen.push(deps.runHooks); deps.onRoute?.({ method: 'GET', url: '/api/x' }); return Fastify(); };
    const baseDeps = { git: new Git(), runner: { start: () => { throw new Error('no'); } }, doctor: async () => [], sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [] };
    const host = new WorkspaceHost({ dataDir: dir, store: p, secretKey: randomBytes(32), baseDeps, build: build as never, claudeAccounts: accounts, jobGate: gate, now });
    try {
      await host.get(ws);
      expect(gate.forWorkspace(ws).admit({ id: 'j1', kind: 'creative' }).ok).toBe(true);
      expect(gate.runningCount('agent', ws)).toBe(1);
      accounts.markLimited(a.id, Date.now() + 150);
      let waitingSeen = -1;
      const lease = await seen[0]!.begin({
        jobId: 'j1', kind: 'creative', projectSlug: 'acme', projectDir: '/x/acme', creativeSlug: 'promo', actor: ann,
        signal: new AbortController().signal, onWaiting: () => { queueMicrotask(() => { waitingSeen = gate.runningCount('agent', ws); }); },
      });
      expect(waitingSeen).toBe(0);
      expect(gate.runningCount('agent', ws)).toBe(1);
      lease.end({ status: 'succeeded' });
    } finally {
      await host.close();
      gate.close();
    }
  });
});

describe('a creative turn refused by the lock (ruling T8-B)', () => {
  it('ends cancelled with the holder named, in the job and the chat; the creative is as it was; no process starts', async () => {
    const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
    let spawned = 0;
    const runner = new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 });
    const counting = { start: (...a: Parameters<typeof runner.start>) => { spawned += 1; return runner.start(...a); } };
    const app = await buildTestCore({ requireSandbox: false, workspace: join(dir, 'ws'), downloads: testDownloads(),
      sandbox: async () => ({ available: false, reason: 'test' }), appConfig: new AppConfigStore(join(dir, 'config')),
      git: new Git(), runner: counting as never, doctor: async () => [],
      runHooks: { begin: async () => { throw new RunLockedError('Bob'); }, agentRunning: () => false },
    });
    try {
      await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
      const created = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', payload: {
        title: 'Promo', generate: false, brief: { goal: 'g', message: '', formats: ['instagram-post-1x1'], durationSec: 4, assets: [], notes: '' },
      } });
      expect(created.statusCode, created.body).toBeLessThan(300);
      const slug = created.json().slug as string;
      const turn = await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/turns`, payload: { prompt: 'ciao' } });
      expect(turn.statusCode, turn.body).toBe(202);
      const id = turn.json().id as string;
      let job: JobSummary | undefined;
      for (let i = 0; i < 500; i++) {
        job = ((await app.inject({ url: '/api/jobs' })).json() as JobSummary[]).find((j) => j.id === id);
        if (job && job.state !== 'queued' && job.state !== 'running') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const message = t().jobs.runLockedBy({ name: 'Bob' });
      expect(job).toMatchObject({ state: 'cancelled', error: message });
      expect(spawned).toBe(0);
      const detail = (await app.inject({ url: `/api/projects/acme/creatives/${slug}` })).json();
      expect(detail.creative.status).toBe('draft');
      const chat = (await app.inject({ url: `/api/projects/acme/creatives/${slug}/conversation` })).body;
      expect(chat).toContain(message);
    } finally {
      await app.close();
    }
  });
});
