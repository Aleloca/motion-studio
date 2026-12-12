// @vitest-environment node
/** Server phase 4, Task 7: server and workspace queue limits for agent runs and renders (spec §17, Review Focus 2). */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import type { JobKind, JobSummary } from '@motion-studio/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobQueue } from '../src/jobs/job-queue.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { ClaudeAccounts, type VerifyClaudeToken } from '../src/platform/claude-accounts.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { DEFAULT_QUEUE_LIMITS, ServerJobGate } from '../src/platform/server-job-gate.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Git } from '../src/git.ts';
import type { ServerDeps } from '../src/server/app.ts';

const PW = 'correct horse battery';
const ADMIN = { userId: 'u-admin', label: 'boss@x.test' };
const verify: VerifyClaudeToken = async () => ({ ok: true });

let dir: string;
let p: PlatformDb;
let key: Buffer;
let audit: AuditLog;
let wss: Workspaces;
let gate: ServerJobGate | null = null;
let app: FastifyInstance | undefined;
const queues: JobQueue[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-job-gate-'));
  p = openPlatformDb(dir);
  key = randomBytes(32);
  audit = new AuditLog(p);
  wss = new Workspaces(p, dir);
});
afterEach(async () => {
  for (const q of queues.splice(0)) { for (const j of q.list()) q.cancel(j.id); q.close(); }
  gate?.close();
  gate = null;
  await app?.close();
  app = undefined;
  vi.useRealTimers();
  p.close();
  rmSync(dir, { recursive: true, force: true });
});

const tick = async () => { for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r)); };
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
};

/** A workspace core's queue behind the gate, with roomy lanes (the gate is the limit under test). */
function core(workspaceId: string) {
  const q = new JobQueue({ concurrency: 8, lanes: { render: 8, coordinator: 2 }, gate: gate!.forWorkspace(workspaceId) });
  queues.push(q);
  const runs = new Map<string, () => void>();
  const add = (kind: JobKind, label: string) => {
    const d = deferred();
    const job = q.enqueue({ key: `${workspaceId}:${label}`, kind, label, ...(kind === 'render' ? { lane: 'render' } : kind === 'creative-group' ? { lane: 'coordinator' } : {}), run: () => d.promise });
    runs.set(label, d.resolve);
    return job.id;
  };
  const job = (label: string): JobSummary => q.list().find((j) => j.label === label)!;
  return { q, add, job, end: (label: string) => runs.get(label)!(), state: (label: string) => job(label).state };
}

const ws = (name: string) => wss.create(name, 'u-admin').id;

describe('ServerJobGate', () => {
  it('starts with the default limits: server agent 4, render 2; workspace default agent 2, render 1', () => {
    gate = new ServerJobGate({ store: p });
    expect(DEFAULT_QUEUE_LIMITS).toEqual({ server: { agent: 4, render: 2 }, workspaceDefault: { agent: 2, render: 1 } });
    expect(gate.limits()).toEqual(DEFAULT_QUEUE_LIMITS);
  });

  it('ruling F-B: a paused job (waiting for a Claude account) leaves its place; on resume it counts again, briefly over the limit', async () => {
    gate = new ServerJobGate({ store: p });
    gate.setLimits({ server: { agent: 4, render: 1 }, workspaceDefault: { agent: 2, render: 1 } }, ADMIN);
    const wa = ws('A');
    const a = core(wa);
    a.add('render', 'a1'); a.add('render', 'a2');
    await tick();
    expect(['a1', 'a2'].map(a.state)).toEqual(['running', 'queued']);
    const id = a.job('a1').id;
    gate!.pause(wa, id);
    await tick();
    expect(a.state('a2')).toBe('running');
    expect(gate!.runningCount('render')).toBe(1);
    gate!.resume(wa, id);
    expect(gate!.runningCount('render')).toBe(2);
    a.end('a1');
    a.end('a2');
    await tick();
    expect(gate!.runningCount('render')).toBe(0);
  });

  it('a job beyond the server limit waits with server-queue and position, and starts when one ends', async () => {
    gate = new ServerJobGate({ store: p });
    gate.setLimits({ server: { agent: 4, render: 2 }, workspaceDefault: { agent: 2, render: 2 } }, ADMIN);
    const a = core(ws('A'));
    const b = core(ws('B'));
    a.add('render', 'a1'); a.add('render', 'a2');
    b.add('render', 'b1'); b.add('render', 'b2');
    await tick();
    expect(['a1', 'a2'].map(a.state)).toEqual(['running', 'running']);
    expect(b.job('b1')).toMatchObject({ state: 'queued', waitReason: 'server-queue', queuePosition: 1 });
    expect(b.job('b2')).toMatchObject({ state: 'queued', waitReason: 'server-queue', queuePosition: 2 });
    a.end('a1');
    await tick();
    expect(b.state('b1')).toBe('running');
    expect(b.job('b2')).toMatchObject({ state: 'queued', waitReason: 'server-queue', queuePosition: 1 });
  });

  it('workspace limit applies under the server limit; a workspace value above the server limit is capped', async () => {
    gate = new ServerJobGate({ store: p });
    const idA = ws('A');
    const a = core(idA);
    a.add('creative', 'c1'); a.add('creative', 'c2'); a.add('creative', 'c3');
    await tick();
    // Workspace default for agent runs: 2.
    expect(['c1', 'c2'].map(a.state)).toEqual(['running', 'running']);
    expect(a.job('c3')).toMatchObject({ state: 'queued', waitReason: 'workspace-queue', queuePosition: 1 });
    // The workspace's own 3, then the server lowered to 1: capped at 1 (no new start until two have ended).
    gate.setWorkspaceLimits(idA, { agent: 3, render: null }, ADMIN);
    await tick();
    expect(a.state('c3')).toBe('running');
    gate.setLimits({ server: { agent: 1, render: 2 }, workspaceDefault: { agent: 1, render: 1 } }, ADMIN);
    expect(gate.effectiveLimit(idA, 'agent')).toBe(1);
    a.add('creative', 'c4');
    a.end('c1'); a.end('c2');
    await tick();
    expect(a.state('c4')).toBe('queued');
    a.end('c3');
    await tick();
    expect(a.state('c4')).toBe('running');
  });

  it('FIFO across workspaces: the oldest admissible job starts first', async () => {
    gate = new ServerJobGate({ store: p });
    gate.setLimits({ server: { agent: 1, render: 2 }, workspaceDefault: { agent: 1, render: 1 } }, ADMIN);
    const a = core(ws('A'));
    const b = core(ws('B'));
    const c = core(ws('C'));
    a.add('creative', 'a1');
    await tick();
    b.add('creative', 'b1');
    await tick();
    c.add('creative', 'c1');
    await tick();
    expect(b.job('b1')).toMatchObject({ waitReason: 'server-queue', queuePosition: 1 });
    expect(c.job('c1')).toMatchObject({ waitReason: 'server-queue', queuePosition: 2 });
    a.end('a1');
    await tick();
    expect(b.state('b1')).toBe('running');
    expect(c.state('c1')).toBe('queued');
    b.end('b1');
    await tick();
    expect(c.state('c1')).toBe('running');
  });

  it('head of line: workspace A at its own limit with earlier waiting jobs does not hold up a later job of workspace B (ruling T7-B)', async () => {
    gate = new ServerJobGate({ store: p });
    gate.setLimits({ server: { agent: 4, render: 2 }, workspaceDefault: { agent: 1, render: 1 } });
    const a = core(ws('A'));
    const b = core(ws('B'));
    a.add('creative', 'a1');
    await tick();
    a.add('creative', 'a2'); a.add('creative', 'a3');
    await tick();
    expect(a.job('a2')).toMatchObject({ state: 'queued', waitReason: 'workspace-queue', queuePosition: 1 });
    expect(a.job('a3')).toMatchObject({ state: 'queued', waitReason: 'workspace-queue', queuePosition: 2 });
    b.add('creative', 'b1');
    await tick();
    expect(b.state('b1')).toBe('running');
    expect(['a2', 'a3'].map(a.state)).toEqual(['queued', 'queued']);
    a.end('a1');
    await tick();
    expect(a.state('a2')).toBe('running');
  });

  it('the coordinator kind is never gated', async () => {
    gate = new ServerJobGate({ store: p });
    gate.setLimits({ server: { agent: 1, render: 1 }, workspaceDefault: { agent: 1, render: 1 } }, ADMIN);
    const a = core(ws('A'));
    a.add('creative', 'turn');
    a.add('creative-group', 'group');
    await tick();
    expect(a.state('turn')).toBe('running');
    expect(a.state('group')).toBe('running');
  });

  it('all accounts limited: claude-limit with waitUntil; it starts by itself at the reset', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.UTC(2026, 11, 11, 12, 0, 0) });
    const accounts = new ClaudeAccounts(p, key, dir, { verify, audit, now: () => Date.now() });
    gate = new ServerJobGate({ store: p, accounts });
    const idA = ws('A');
    const first = await accounts.add('Team', 'oauth-token', 'sk-ant-oat01-aaaaaaaaaaaaaaaa', ADMIN);
    const second = await accounts.add('Spare', 'api-key', 'sk-ant-api03-bbbbbbbbbbbbbbbb', ADMIN);
    accounts.assign(idA, [first.id, second.id], ADMIN);
    // Review Focus 2: no `resetsAt`, the limit lasts 1 h; the other account resets later.
    const reset = Date.now() + 60 * 60_000;
    accounts.markLimited(first.id, reset);
    accounts.markLimited(second.id, reset + 30 * 60_000);
    expect(accounts.availability(idA)).toEqual({ limitedUntil: reset });
    const a = core(idA);
    a.add('creative', 'turn');
    a.add('render', 'render');
    await vi.advanceTimersByTimeAsync(0);
    expect(a.job('turn')).toMatchObject({ state: 'queued', waitReason: 'claude-limit', waitUntil: new Date(reset).toISOString() });
    // A render takes no Claude account.
    expect(a.state('render')).toBe('running');
    await vi.advanceTimersByTimeAsync(60 * 60_000 - 1000);
    expect(a.state('turn')).toBe('queued');
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.state('turn')).toBe('running');
    expect(a.job('turn').waitReason).toBeUndefined();
    expect(a.job('turn').waitUntil).toBeUndefined();
  });

  it('cancelling a queued job forgets it and moves the positions', async () => {
    gate = new ServerJobGate({ store: p });
    gate.setLimits({ server: { agent: 1, render: 2 }, workspaceDefault: { agent: 1, render: 1 } }, ADMIN);
    const a = core(ws('A'));
    const b = core(ws('B'));
    const c = core(ws('C'));
    a.add('creative', 'a1');
    await tick();
    const b1 = b.add('creative', 'b1');
    await tick();
    c.add('creative', 'c1');
    await tick();
    expect(c.job('c1')).toMatchObject({ waitReason: 'server-queue', queuePosition: 2 });
    b.q.cancel(b1);
    await tick();
    expect(c.job('c1')).toMatchObject({ waitReason: 'server-queue', queuePosition: 1 });
    a.end('a1');
    await tick();
    expect(c.state('c1')).toBe('running');
  });

  it('estimateSec appears after 3 finished jobs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.UTC(2026, 11, 11, 12, 0, 0) });
    gate = new ServerJobGate({ store: p });
    gate.setLimits({ server: { agent: 4, render: 1 }, workspaceDefault: { agent: 2, render: 1 } }, ADMIN);
    const a = core(ws('A'));
    const b = core(ws('B'));
    const step = () => vi.advanceTimersByTimeAsync(0);
    for (let i = 1; i <= 3; i++) {
      a.add('render', `r${i}`);
      await step();
      if (i === 3) {
        b.add('render', 'waiting');
        await step();
        // Two finished renders: no estimate yet.
        expect(b.job('waiting')).toMatchObject({ waitReason: 'server-queue', queuePosition: 1 });
        expect(b.job('waiting').estimateSec).toBeUndefined();
      }
      await vi.advanceTimersByTimeAsync(60_000 * i);
      a.end(`r${i}`);
      await step();
    }
    // r1 60 s, r2 120 s, r3 180 s; the waiting render started when r3 ended. A next one waits behind it.
    expect(b.state('waiting')).toBe('running');
    a.add('render', 'next');
    await step();
    // Mean 120 s × ceil(1 / 1) (A runs nothing: the server's limit is what it waits for).
    expect(a.job('next')).toMatchObject({ waitReason: 'server-queue', queuePosition: 1, estimateSec: 120 });
  });
});

describe('WorkspaceHost', () => {
  it('gives each workspace core its view of the one gate', async () => {
    gate = new ServerJobGate({ store: p });
    gate.setLimits({ server: { agent: 1, render: 1 }, workspaceDefault: { agent: 1, render: 1 } });
    const seen: Array<ServerDeps['jobGate']> = [];
    const build = async (deps: ServerDeps) => {
      seen.push(deps.jobGate);
      deps.onRoute?.({ method: 'GET', url: '/api/x' });
      return Fastify();
    };
    const baseDeps = { git: new Git(), runner: { start: () => { throw new Error('no'); } }, doctor: async () => [], sandbox: async () => ({ available: false, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [] };
    const host = new WorkspaceHost({ dataDir: dir, store: p, secretKey: key, baseDeps, build: build as never, jobGate: gate });
    const [idA, idB] = [ws('A'), ws('B')];
    await host.get(idA);
    await host.get(idB);
    expect(host.jobGate).toBe(gate);
    const [ga, gb] = seen as [NonNullable<ServerDeps['jobGate']>, NonNullable<ServerDeps['jobGate']>];
    // One server-wide count behind both views: A's render fills the server's one place.
    expect(ga.admit({ id: 'x', kind: 'render' }).ok).toBe(true);
    expect(gb.admit({ id: 'y', kind: 'render' })).toMatchObject({ ok: false, reason: 'server-queue', position: 1 });
    await host.close();
  });
});

describe('ClaudeAccounts.availability', () => {
  it('none, available, limited until the earliest reset; all in error counts as available (the lease fails it clearly)', async () => {
    let clock = Date.UTC(2026, 11, 11, 12, 0, 0);
    const accounts = new ClaudeAccounts(p, key, dir, { verify, audit, now: () => clock });
    const idA = ws('A');
    expect(accounts.availability(idA)).toBe('none');
    const x = await accounts.add('X', 'oauth-token', 'sk-ant-oat01-xxxxxxxxxxxxxxxx', ADMIN);
    const y = await accounts.add('Y', 'oauth-token', 'sk-ant-oat01-yyyyyyyyyyyyyyyy', ADMIN);
    accounts.assign(idA, [x.id, y.id], ADMIN);
    expect(accounts.availability(idA)).toBe('available');
    accounts.markLimited(x.id, clock + 1000);
    expect(accounts.availability(idA)).toBe('available');
    accounts.markError(y.id, 'revoked');
    expect(accounts.availability(idA)).toEqual({ limitedUntil: clock + 1000 });
    accounts.markError(x.id, 'revoked');
    expect(accounts.availability(idA)).toBe('available');
    accounts.markOk(x.id);
    accounts.markLimited(x.id, clock + 5000);
    clock += 5000;
    expect(accounts.availability(idA)).toBe('available');
  });
});

describe('queue limit routes', () => {
  async function setup(withGate = true) {
    const acc = new Accounts(p, key);
    const id = ws('Acme');
    const mk = async (email: string, isAdmin = false) => {
      const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
      return (await acc.acceptInvite(token, { name: email, password: PW })).user;
    };
    await mk('root@x.test', true);
    const wa = await mk('wa@x.test');
    wss.setMember(id, wa.id, 'admin', { isServerAdmin: true });
    const wm = await mk('wm@x.test');
    wss.setMember(id, wm.id, 'member', { isServerAdmin: true });
    app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, logError: () => {}, claudeAccounts: { verify }, ...(withGate ? { jobGate: new ServerJobGate({ store: p, audit: new AuditLog(p) }) } : {}) });
    const login = async (email: string, ip: string) =>
      String((await app!.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: ip })).headers['set-cookie']).split(';')[0]!;
    return { id, login };
  }

  it('final review B1-M4: without a gate the cores wait at, the limit routes are not there (404)', async () => {
    const { id, login } = await setup(false);
    const root = await login('root@x.test', '10.8.0.1');
    const wa = await login('wa@x.test', '10.8.0.2');
    expect((await app!.inject({ method: 'GET', url: '/api/admin/queue-limits', headers: { cookie: root } })).statusCode).toBe(404);
    expect((await app!.inject({ method: 'PUT', url: `/api/w/${id}/queue-limits`, payload: { agent: 1, render: null }, headers: { cookie: wa } })).statusCode).not.toBe(200);
    expect(p.db.prepare('SELECT COUNT(*) AS n FROM workspace_limits').get()).toEqual({ n: 0 });
  });

  it('PUT /api/w/:id/queue-limits above the server limit answers 400 limit-above-server', async () => {
    const { id, login } = await setup();
    const root = await login('root@x.test', '10.8.0.1');
    const wa = await login('wa@x.test', '10.8.0.2');
    const wm = await login('wm@x.test', '10.8.0.3');
    const server = await app!.inject({ method: 'GET', url: '/api/admin/queue-limits', headers: { cookie: root } });
    expect(server.json()).toEqual(DEFAULT_QUEUE_LIMITS);
    expect((await app!.inject({ method: 'GET', url: '/api/admin/queue-limits', headers: { cookie: wa } })).statusCode).toBe(403);
    expect((await app!.inject({ method: 'GET', url: `/api/w/${id}/queue-limits`, headers: { cookie: wm } })).statusCode).toBe(403);
    expect((await app!.inject({ method: 'GET', url: `/api/w/${id}/queue-limits`, headers: { cookie: wa } })).json())
      .toMatchObject({ agent: null, render: null, server: { agent: 4, render: 2 }, workspaceDefault: { agent: 2, render: 1 } });
    const above = await app!.inject({ method: 'PUT', url: `/api/w/${id}/queue-limits`, payload: { agent: 5, render: null }, headers: { cookie: wa } });
    expect(above.statusCode).toBe(400);
    expect(above.json()).toMatchObject({ code: 'limit-above-server' });
    expect((await app!.inject({ method: 'PUT', url: `/api/w/${id}/queue-limits`, payload: { agent: 0, render: null }, headers: { cookie: wa } })).statusCode).toBe(400);
    const ok = await app!.inject({ method: 'PUT', url: `/api/w/${id}/queue-limits`, payload: { agent: 3, render: 1 }, headers: { cookie: wa } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ agent: 3, render: 1 });
    const bad = await app!.inject({ method: 'PUT', url: '/api/admin/queue-limits', payload: { server: { agent: 17, render: 2 }, workspaceDefault: { agent: 2, render: 1 } }, headers: { cookie: root } });
    expect(bad.statusCode).toBe(400);
    const changed = await app!.inject({ method: 'PUT', url: '/api/admin/queue-limits', payload: { server: { agent: 8, render: 3 }, workspaceDefault: { agent: 3, render: 2 } }, headers: { cookie: root } });
    expect(changed.json()).toEqual({ server: { agent: 8, render: 3 }, workspaceDefault: { agent: 3, render: 2 } });
    const rows = p.db.prepare("SELECT workspace_id, details_json FROM audit_log WHERE action = 'queue.limits.changed' ORDER BY id").all() as Array<{ workspace_id: string | null; details_json: string }>;
    expect(rows.map((r) => r.workspace_id)).toEqual([id, null]);
    // Saved in the database: a new gate reads them back.
    const again = new ServerJobGate({ store: p });
    expect(again.limits()).toEqual({ server: { agent: 8, render: 3 }, workspaceDefault: { agent: 3, render: 2 } });
    expect(again.workspaceLimits(id)).toEqual({ agent: 3, render: 1 });
    again.close();
  });
});
