// @vitest-environment node
/** Server phase 2, Task 3: monthly budgets per workspace, 80% warning and 100% block (spec §2.7, §16). */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import type { PlatformActor, UsageRecord } from '@motion-studio/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git } from '../src/git.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { Budgets, currentUtcMonth } from '../src/platform/budgets.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { buildServer, type ServerDeps } from '../src/server/app.ts';
import { paidRecord, type PaidBill } from '../src/usage/paid-usage.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const CLIENT_ACTOR = { actorType: 'client', actorId: 'client:c1', actorLabel: 'Trion', ip: null, client: 'service' } as const;
const ACTOR: PlatformActor = { userId: 'u-1', label: 'ann@x.test', role: 'member' };
const ADMIN = { userId: 'u-admin', label: 'boss@x.test' };

let dir: string;
let p: PlatformDb;
let clock: number;
const now = () => clock;
let audit: AuditLog;
let budgets: Budgets;
let ws: string;
let app: FastifyInstance | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-platform-budgets-'));
  p = openPlatformDb(dir);
  clock = Date.UTC(2026, 11, 10, 12, 0, 0);
  audit = new AuditLog(p, now);
  budgets = new Budgets(p, audit, now);
  ws = new Workspaces(p, dir, now).create('A', 'u-admin').id;
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  p.close();
  rmSync(dir, { recursive: true, force: true });
});

const bill = (provider: 'openai' | 'elevenlabs', costUsd: number): PaidBill => provider === 'openai'
  ? { provider, service: 'images', model: 'gpt-image-2', units: { amount: 1, unit: 'images' }, costUsd }
  : { provider, service: 'voice', model: 'eleven_multilingual_v2', units: { amount: 100, unit: 'characters' }, costUsd };
const paid = (provider: 'openai' | 'elevenlabs', costUsd: number, jobId = 'job-1'): UsageRecord => paidRecord({ jobId, bill: bill(provider, costUsd) });
const claude = (costUsd: number): UsageRecord => ({
  at: new Date(clock).toISOString(), jobId: 'turn-1', kind: 'creative', creativeSlug: 'intro', version: 1, attempt: 1,
  tokens: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 }, costUsd, models: [], durationMs: 1000, outcome: 'ok',
  sessionId: null, cumulativeCostUsd: null, cumulativeModels: [],
});
const caps = (c: Partial<{ totalUsd: number | null; openaiUsd: number | null; elevenlabsUsd: number | null; higgsfieldUsd: number | null }>) =>
  budgets.setCaps(ws, { totalUsd: null, openaiUsd: null, elevenlabsUsd: null, higgsfieldUsd: null, ...c }, ADMIN);

describe('Budgets', () => {
  it('counts gemini and anthropic in total and caps neither on its own', () => {
    caps({ totalUsd: 1, higgsfieldUsd: 0.01 });
    budgets.recordLlm(ws, { provider: 'gemini', model: 'gemini-3.5-flash', costUsd: 0.5, callId: 'l_1', actorId: 'client:c1', actor: CLIENT_ACTOR });
    expect(budgets.spent(ws)).toEqual({ total: 0.5, openai: 0, elevenlabs: 0, higgsfield: 0, gemini: 0.5, anthropic: 0 });
    expect(budgets.check(ws, 'gemini', 0.4).ok).toBe(true);
    expect(budgets.check(ws, 'gemini', 0.6)).toMatchObject({ ok: false, code: 'budget-exceeded' });
  });
  it('recordLlm moves the reservation of its callId to the spend and audits service.call', () => {
    const gate = budgets.check(ws, 'anthropic', 0.3, { jobId: 'l_2' });
    expect(gate.ok).toBe(true);
    budgets.recordLlm(ws, { provider: 'anthropic', model: 'claude-x', costUsd: 0.1, callId: 'l_2', actorId: 'client:c1', actor: CLIENT_ACTOR });
    const pending = (budgets as unknown as { pendingOf(w: string): Record<string, number> }).pendingOf(ws);
    expect(pending.anthropic).toBeCloseTo(0.2, 6);
    const rows = audit.query({ workspaceId: ws, action: 'service.call' }).entries;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.target).toBe('anthropic');
    expect(rows[0]).toMatchObject({ actorType: 'client', actorId: 'client:c1', actorLabel: 'Trion' });
    const d = rows[0]!.details as Record<string, unknown>;
    expect(d.service).toBe('llm');
    expect(Object.keys(d).sort()).toEqual(['costUsd', 'job', 'model', 'project', 'provider', 'service']);
    const u = p.db.prepare('SELECT provider, kind, project, job_id, actor_id FROM workspace_usage WHERE workspace_id = ?').get(ws);
    expect(u).toMatchObject({ provider: 'anthropic', kind: 'llm', project: null, job_id: 'l_2', actor_id: 'client:c1' });
  });
  it('caps Higgsfield spending like the other providers', () => {
    caps({ higgsfieldUsd: 1 });
    expect(budgets.caps(ws).higgsfieldUsd).toBe(1);
    expect(budgets.check(ws, 'higgsfield', 2)).toMatchObject({ ok: false, code: 'budget-exceeded' });
    expect(budgets.check(ws, 'higgsfield', 0.5)).toMatchObject({ ok: true });
    expect(budgets.check(ws, 'openai', 5)).toMatchObject({ ok: true });
  });
  it('without caps every call passes, with no warning', () => {
    budgets.record(ws, paid('openai', 50), ACTOR, 'promo');
    expect(budgets.check(ws, 'openai', 10)).toMatchObject({ ok: true });
    expect(budgets.check(ws, 'openai', 10)).not.toHaveProperty('warn');
  });

  it('refuse at 100% of the provider cap and of the total', () => {
    caps({ openaiUsd: 5 });
    budgets.record(ws, paid('openai', 5), ACTOR, 'promo');
    const r = budgets.check(ws, 'openai', null);
    expect(r).toMatchObject({ ok: false, code: 'budget-exceeded' });
    expect(r.ok ? '' : r.message).toMatch(/OpenAI/);
    expect(budgets.check(ws, 'elevenlabs', 0.1)).toMatchObject({ ok: true });

    caps({ totalUsd: 6 });
    budgets.record(ws, paid('elevenlabs', 1), ACTOR, 'promo');
    expect(budgets.check(ws, 'elevenlabs', null)).toMatchObject({ ok: false, code: 'budget-exceeded' });
    expect(budgets.check(ws, 'openai', 0.01)).toMatchObject({ ok: false, code: 'budget-exceeded' });
  });

  it('a cap of 0 refuses the provider at once', () => {
    caps({ openaiUsd: 0 });
    expect(budgets.check(ws, 'openai', null)).toMatchObject({ ok: false });
    expect(budgets.check(ws, 'openai', 0.01)).toMatchObject({ ok: false });
  });

  it('warn at 80%', () => {
    caps({ openaiUsd: 10 });
    budgets.record(ws, paid('openai', 7), ACTOR, 'promo');
    const below = budgets.check(ws, 'openai', 0.5);
    expect(below.ok && below.warn).toBeFalsy();
    below.ok && below.release?.();
    budgets.record(ws, paid('openai', 1), ACTOR, 'promo');
    const r = budgets.check(ws, 'openai', 0.5);
    expect(r.ok).toBe(true);
    expect(r.ok && r.warn).toMatch(/8\d%/);
  });

  it('estimate that would cross the cap is refused', () => {
    caps({ elevenlabsUsd: 1 });
    budgets.record(ws, paid('elevenlabs', 0.9), ACTOR, 'promo');
    expect(budgets.check(ws, 'elevenlabs', 0.2)).toMatchObject({ ok: false, code: 'budget-exceeded' });
    expect(budgets.check(ws, 'elevenlabs', 0.1)).toMatchObject({ ok: true });
  });

  it('two concurrent checks at 99% → only one passes until the first is recorded or released (Review Focus 1)', () => {
    caps({ openaiUsd: 10 });
    budgets.record(ws, paid('openai', 9.9), ACTOR, 'promo');
    const first = budgets.check(ws, 'openai', 0.08, { jobId: 'a' });
    const second = budgets.check(ws, 'openai', 0.08, { jobId: 'b' });
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, code: 'budget-exceeded' });

    // Released (failed or cancelled call): the reservation is gone, the next call passes.
    first.ok && first.release?.();
    first.ok && first.release?.(); // idempotent
    const third = budgets.check(ws, 'openai', 0.08, { jobId: 'c' });
    expect(third.ok).toBe(true);
    expect(budgets.check(ws, 'openai', 0.08, { jobId: 'd' })).toMatchObject({ ok: false });

    // Recorded: the cost moves from the reservation to the spend (cheaper than estimated: 0.07 stays reserved).
    budgets.record(ws, paid('openai', 0.01, 'c'), ACTOR, 'promo');
    expect(budgets.check(ws, 'openai', 0.08, { jobId: 'd' })).toMatchObject({ ok: false });
    // Once the call is over its release frees the rest: only what was spent counts.
    third.ok && third.release?.();
    const fourth = budgets.check(ws, 'openai', 0.08, { jobId: 'd' });
    expect(fourth.ok).toBe(true);
    expect(budgets.check(ws, 'openai', 0.08, { jobId: 'e' })).toMatchObject({ ok: false });
  });

  it('a batch pass keeps what is left of its reservation after each record (localize voices)', () => {
    caps({ elevenlabsUsd: 1 });
    const batch = budgets.check(ws, 'elevenlabs', 1, { jobId: 'loc-1' });
    expect(batch.ok).toBe(true);
    budgets.record(ws, paid('elevenlabs', 0.25, 'loc-1'), ACTOR, 'promo');
    // 0.25 spent + 0.75 still reserved: another job's 0.5 would go past the cap.
    expect(budgets.check(ws, 'elevenlabs', 0.5, { jobId: 'other' })).toMatchObject({ ok: false, code: 'budget-exceeded' });
    budgets.record(ws, paid('elevenlabs', 0.25, 'loc-1'), ACTOR, 'promo');
    expect(budgets.check(ws, 'elevenlabs', 0.5, { jobId: 'other' })).toMatchObject({ ok: false });
    // Released (the batch ended cheaper than estimated): only what was spent counts.
    batch.ok && batch.release?.();
    expect(budgets.check(ws, 'elevenlabs', 0.5, { jobId: 'other' }).ok).toBe(true);
  });

  it('a transcription billed by pieces behaves the same', () => {
    caps({ openaiUsd: 1 });
    const stt = budgets.check(ws, 'openai', 0.9, { jobId: 'an-1' });
    expect(stt.ok).toBe(true);
    const piece = (cost: number): UsageRecord => ({ ...paidRecord({ jobId: 'an-1', bill: { provider: 'openai', service: 'transcription', model: 'whisper-1', units: { amount: 1, unit: 'minutes' }, costUsd: cost } }) });
    budgets.record(ws, piece(0.3), ACTOR, 'promo');
    expect(budgets.check(ws, 'openai', 0.2, { jobId: 'other' })).toMatchObject({ ok: false });
    budgets.record(ws, piece(0.3), ACTOR, 'promo');
    budgets.record(ws, piece(0.3), ACTOR, 'promo');
    // The reservation is used up (0.9 spent, nothing pending): a 0.1 call still fits.
    expect(budgets.check(ws, 'openai', 0.1, { jobId: 'other' }).ok).toBe(true);
    stt.ok && stt.release?.();
  });

  it('a non-finite cost is recorded as 0 (never throws, never blocks the month)', () => {
    caps({ openaiUsd: 1 });
    expect(() => budgets.record(ws, { ...paid('openai', 0), costUsd: Number.NaN }, ACTOR, 'promo')).not.toThrow();
    expect(() => budgets.record(ws, { ...paid('openai', 0), costUsd: Number.POSITIVE_INFINITY }, ACTOR, 'promo')).not.toThrow();
    expect(() => budgets.record(ws, { ...claude(0), costUsd: Number.NaN }, ACTOR, 'promo')).not.toThrow();
    expect(budgets.spent(ws)).toEqual({ total: 0, openai: 0, elevenlabs: 0, higgsfield: 0, gemini: 0, anthropic: 0 });
    expect(budgets.check(ws, 'openai', 0.5).ok).toBe(true);
  });

  it('a null estimate reserves nothing but is still refused at the cap', () => {
    caps({ openaiUsd: 10 });
    budgets.record(ws, paid('openai', 9.9), ACTOR, 'promo');
    const a = budgets.check(ws, 'openai', null);
    expect(a.ok).toBe(true);
    expect(budgets.check(ws, 'openai', null).ok).toBe(true);
    const big = budgets.check(ws, 'openai', 0.1, { jobId: 'x' });
    expect(big.ok).toBe(true);
    expect(budgets.check(ws, 'openai', null)).toMatchObject({ ok: false });
  });

  it('a check released at once (Generate\'s pre-check) leaves no residue; the same job then reserves normally', () => {
    caps({ openaiUsd: 1 });
    for (let i = 0; i < 5; i++) {
      const pre = budgets.check(ws, 'openai', 0.6, { jobId: 'gen-1' });
      expect(pre.ok).toBe(true);
      pre.ok && pre.release?.();
    }
    const real = budgets.check(ws, 'openai', 0.6, { jobId: 'gen-1' });
    expect(real.ok).toBe(true);
    expect(budgets.check(ws, 'openai', 0.6, { jobId: 'gen-2' })).toMatchObject({ ok: false });
  });

  it('month rolls over at UTC midnight on the 1st', () => {
    clock = Date.UTC(2026, 11, 31, 23, 59, 59);
    expect(currentUtcMonth(now)).toBe('2026-12');
    caps({ openaiUsd: 1 });
    budgets.record(ws, paid('openai', 1), ACTOR, 'promo');
    expect(budgets.check(ws, 'openai', null)).toMatchObject({ ok: false });
    clock = Date.UTC(2027, 0, 1, 0, 0, 0);
    expect(currentUtcMonth(now)).toBe('2027-01');
    expect(budgets.spent(ws)).toEqual({ total: 0, openai: 0, elevenlabs: 0, higgsfield: 0, gemini: 0, anthropic: 0 });
    expect(budgets.spent(ws, '2026-12')).toEqual({ total: 1, openai: 1, elevenlabs: 0, higgsfield: 0, gemini: 0, anthropic: 0 });
    expect(budgets.check(ws, 'openai', 0.5)).toMatchObject({ ok: true });
  });

  it('service.call audit entry with cost, no secrets', () => {
    budgets.record(ws, paid('openai', 0.21, 'job-9'), ACTOR, 'promo');
    const entries = audit.query({ workspaceId: ws, action: 'service.call' }).entries;
    expect(entries).toHaveLength(1);
    const e = entries[0]!;
    expect(e).toMatchObject({ actorType: 'user', actorId: ACTOR.userId, actorLabel: ACTOR.label, target: 'openai', costUsd: 0.21 });
    expect(e.details).toEqual({ provider: 'openai', service: 'images', model: 'gpt-image-2', costUsd: 0.21, project: 'promo', job: 'job-9' });
    expect(JSON.stringify(e)).not.toMatch(/sk-|apiKey|secret/i);
    // No actor (a job nobody started): written as the system.
    budgets.record(ws, paid('elevenlabs', 0.1), null, null);
    expect(audit.query({ workspaceId: ws, action: 'service.call' }).entries[0]).toMatchObject({ actorType: 'system', actorId: null });
  });

  it('a call confirmed in Claude Code: the service.call row names the plugin and says confirmedBy plugin', () => {
    budgets.record(ws, { ...paid('openai', 0.21, 'job-9'), confirmedBy: 'plugin' }, { ...ACTOR, via: 'plugin', tokenName: 'Laptop' }, 'promo');
    const e = audit.query({ workspaceId: ws, action: 'service.call' }).entries[0]!;
    expect(e).toMatchObject({ actorType: 'plugin', actorId: ACTOR.userId, actorLabel: `${ACTOR.label} · Laptop` });
    expect(e.details).toMatchObject({ confirmedBy: 'plugin', job: 'job-9' });
  });

  it('budget.threshold emitted once per month per scope', () => {
    caps({ openaiUsd: 10, totalUsd: 100 });
    budgets.record(ws, paid('openai', 7), ACTOR, 'promo');
    budgets.record(ws, paid('openai', 1), ACTOR, 'promo'); // 80% of openai
    budgets.record(ws, paid('openai', 0.5), ACTOR, 'promo');
    budgets.record(ws, paid('openai', 1.5), ACTOR, 'promo'); // 100% of openai
    budgets.record(ws, paid('openai', 0.1), ACTOR, 'promo');
    const thresholds = () => audit.query({ workspaceId: ws, action: 'budget.threshold' }).entries.map((e) => e.details).reverse();
    expect(thresholds()).toEqual([
      { scope: 'openai', percent: 80, month: '2026-12' },
      { scope: 'openai', percent: 100, month: '2026-12' },
    ]);
    clock = Date.UTC(2027, 0, 2);
    budgets.record(ws, paid('openai', 9), ACTOR, 'promo');
    expect(thresholds()).toEqual([
      { scope: 'openai', percent: 80, month: '2026-12' },
      { scope: 'openai', percent: 100, month: '2026-12' },
      { scope: 'openai', percent: 80, month: '2027-01' },
    ]);
  });

  it('claude usage is listed separately and never counted against a cap', () => {
    caps({ totalUsd: 1, openaiUsd: 1 });
    budgets.record(ws, claude(25), ACTOR, 'promo');
    budgets.record(ws, claude(5), ACTOR, 'promo');
    expect(budgets.spent(ws)).toEqual({ total: 0, openai: 0, elevenlabs: 0, higgsfield: 0, gemini: 0, anthropic: 0 });
    expect(budgets.check(ws, 'openai', 0.5)).toMatchObject({ ok: true });
    expect(budgets.view(ws).claude).toEqual({ runs: 2, costUsd: 30 });
    const rows = p.db.prepare('SELECT provider, kind, cost_usd FROM workspace_usage WHERE workspace_id = ?').all(ws);
    expect(rows).toEqual([{ provider: 'claude', kind: 'creative', cost_usd: 25 }, { provider: 'claude', kind: 'creative', cost_usd: 5 }]);
    expect(audit.query({ workspaceId: ws, action: 'service.call' }).entries).toEqual([]);
    expect(audit.query({ workspaceId: ws, action: 'budget.threshold' }).entries).toEqual([]);
  });

  it('view: caps, spent, month, warn and blocked scopes', () => {
    caps({ totalUsd: 20, openaiUsd: 5, elevenlabsUsd: 10, higgsfieldUsd: null });
    budgets.record(ws, paid('openai', 5), ACTOR, 'promo');
    budgets.record(ws, paid('elevenlabs', 8.5), ACTOR, 'promo');
    expect(budgets.view(ws)).toEqual({
      caps: { totalUsd: 20, openaiUsd: 5, elevenlabsUsd: 10, higgsfieldUsd: null },
      spent: { total: 13.5, openai: 5, elevenlabs: 8.5, higgsfield: 0, gemini: 0, anthropic: 0 },
      month: '2026-12', warn: true, blocked: ['openai'], claude: { runs: 0, costUsd: 0 },
    });
  });
});

describe('a cap of 0 = disabled', () => {
  it('the view neither warns nor lists it as used up; the gate still refuses', () => {
    caps({ openaiUsd: 0, elevenlabsUsd: 10, higgsfieldUsd: null });
    expect(budgets.view(ws)).toMatchObject({ caps: { openaiUsd: 0 }, warn: false, blocked: [] });
    expect(budgets.check(ws, 'openai', 0.01)).toMatchObject({ ok: false, code: 'budget-exceeded' });
    // The other scopes keep their warnings.
    budgets.record(ws, paid('elevenlabs', 10), ACTOR, 'promo');
    expect(budgets.view(ws)).toMatchObject({ warn: true, blocked: ['elevenlabs'] });
  });
});

describe('budget routes', () => {
  async function setup() {
    const key = randomBytes(32);
    const acc = new Accounts(p, key, now);
    const wss = new Workspaces(p, dir, now);
    const mk = async (email: string, isAdmin = false) => {
      const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
      return (await acc.acceptInvite(token, { name: email, password: PW })).user;
    };
    const admin = await mk('wa@x.test');
    wss.setMember(ws, admin.id, 'admin', { isServerAdmin: true });
    const member = await mk('wm@x.test');
    wss.setMember(ws, member.id, 'member', { isServerAdmin: true });
    await mk('stranger@x.test');
    app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, now, budgets, logError: () => {} });
    const login = async (email: string, ip: string) =>
      String((await app!.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: ip })).headers['set-cookie']).split(';')[0]!;
    return { admin, member, login };
  }

  it('member GET ok, member PUT 403, admin PUT ok (audited), stranger 404, bad caps 400', async () => {
    const { admin, login } = await setup();
    const url = `/api/w/${ws}/budget`;
    const mc = await login('wm@x.test', '10.3.0.1');
    const get = await app!.inject({ method: 'GET', url, headers: { cookie: mc } });
    expect(get.statusCode).toBe(200);
    expect(get.json()).toMatchObject({ caps: { totalUsd: null, openaiUsd: null, elevenlabsUsd: null, higgsfieldUsd: null }, month: '2026-12', warn: false, blocked: [] });

    const body = { totalUsd: 50, openaiUsd: 20, elevenlabsUsd: null, higgsfieldUsd: null };
    const denied = await app!.inject({ method: 'PUT', url, payload: body, headers: { cookie: mc } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe('role');

    const ac = await login('wa@x.test', '10.3.0.2');
    const ok = await app!.inject({ method: 'PUT', url, payload: body, headers: { cookie: ac } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().caps).toEqual(body);
    expect(budgets.caps(ws)).toEqual(body);
    const changed = audit.query({ workspaceId: ws, action: 'budget.changed' }).entries;
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ actorId: admin.id, actorLabel: 'wa@x.test', details: { from: { totalUsd: null, openaiUsd: null, elevenlabsUsd: null, higgsfieldUsd: null }, to: body } });

    for (const bad of [{ ...body, totalUsd: -1 }, { ...body, openaiUsd: 'x' }, { totalUsd: 1 }, { ...body, extra: 1 }]) {
      expect((await app!.inject({ method: 'PUT', url, payload: bad, headers: { cookie: ac } })).statusCode).toBe(400);
    }

    const sc = await login('stranger@x.test', '10.3.0.3');
    expect((await app!.inject({ method: 'GET', url, headers: { cookie: sc } })).statusCode).toBe(404);
  });
});

describe('WorkspaceHost wiring', () => {
  it('passes a usage sink and a paid gate bound to the workspace to its core', async () => {
    const seen: ServerDeps[] = [];
    const host = new WorkspaceHost({
      dataDir: dir, store: p, secretKey: randomBytes(32), budgets,
      baseDeps: { git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [], sandbox: async () => ({ available: false, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [] },
      build: async (deps) => { seen.push(deps); return buildServer(deps); },
    });
    try {
      await host.get(ws);
      const deps = seen[0]!;
      caps({ openaiUsd: 1 });
      deps.usageSink!({ projectDir: join(dir, 'workspaces', ws, 'projects', 'promo'), record: paid('openai', 0.5, 'j-1'), actor: ACTOR });
      expect(budgets.spent(ws)).toEqual({ total: 0.5, openai: 0.5, elevenlabs: 0, higgsfield: 0, gemini: 0, anthropic: 0 });
      expect(audit.query({ workspaceId: ws, action: 'service.call' }).entries[0]!.details).toMatchObject({ project: 'promo', job: 'j-1' });
      const pass = deps.paidGate!({ provider: 'openai', operation: 'provider:openai-images', estimatedUsd: 0.4, actor: ACTOR, jobId: 'j-2' });
      expect(pass.ok).toBe(true);
      expect(deps.paidGate!({ provider: 'openai', operation: 'provider:openai-images', estimatedUsd: 0.4, actor: ACTOR, jobId: 'j-3' })).toMatchObject({ ok: false, code: 'budget-exceeded' });
      pass.ok && pass.release?.();
      expect(deps.paidGate!({ provider: 'openai', operation: 'provider:openai-images', estimatedUsd: 0.4, actor: ACTOR, jobId: 'j-3' }).ok).toBe(true);
    } finally {
      await host.close();
    }
  });
});
