// @vitest-environment node
/** Server phase 4, Task 5: the launcher runs each `claude` process on a leased account, switching account on a limit. */
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent } from '@motion-studio/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clockTime, MAX_ACCOUNT_SWITCHES } from '../src/agent/launcher.ts';
import type { AgentRunner, AgentRunResult, AgentTurnRequest } from '../src/agent/runner.ts';
import { AgentBridge } from '../src/bridge/bridge.ts';
import { t } from '../src/i18n.ts';
import { RunLockedError, type RunLease } from '../src/agent/run-hooks.ts';
import { PlatformAgentRuns } from '../src/platform/agent-runs.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { ClaudeAccounts } from '../src/platform/claude-accounts.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { testLauncher } from './helpers/launcher.ts';

const ADMIN = { userId: 'u-admin', label: 'boss@x.test' };
const TOKEN_A = 'sk-ant-oat01-AAAAsecret_0123456789abcdef';
const TOKEN_B = 'sk-ant-oat01-BBBBsecret_0123456789abcdef';
const ACTOR = { userId: 'u-1', label: 'ann@x.test', role: 'member' as const };

type Script = (req: AgentTurnRequest, emit: (e: AgentEvent) => void) => AgentRunResult;
interface Captured { req: AgentTurnRequest; mcpConfig: string | null }

class FakeRunner implements AgentRunner {
  readonly calls: Captured[] = [];
  constructor(private readonly scripts: Script[]) {}
  start(req: AgentTurnRequest, onEvent: (e: AgentEvent) => void) {
    const mcpConfig = req.mcpConfigPath ? readFileSync(req.mcpConfigPath, 'utf8') : null;
    this.calls.push({ req, mcpConfig });
    const script = this.scripts[this.calls.length - 1] ?? ok('s-x');
    return { done: Promise.resolve().then(() => script(req, onEvent)), cancel() {} };
  }
}

const usage = (costUsd: number): AgentEvent => ({ kind: 'usage', live: false, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, costUsd, models: [] });
const ok = (sessionId: string, cumulative = 0.1): Script => (_req, emit) => {
  emit({ kind: 'session', sessionId });
  emit({ kind: 'result', ok: true, sessionId, text: 'done', cumulativeCostUsd: cumulative });
  emit(usage(cumulative));
  return { status: 'succeeded', sessionId };
};
/** A run that hits its account's limit; `write` leaves the session file in the account's folder first. */
const limited = (sessionId: string, opts: { resetsAt?: number; write?: boolean; cost?: number } = {}): Script => (req, emit) => {
  emit({ kind: 'session', sessionId });
  if (opts.write) {
    const folder = join(req.env!.CLAUDE_CONFIG_DIR!, 'projects', req.cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${sessionId}.jsonl`), '{"turn":1}\n');
  }
  emit({ kind: 'rate_limit', status: 'rejected', ...(opts.resetsAt !== undefined ? { resetsAt: opts.resetsAt } : {}) });
  emit({ kind: 'result', ok: false, sessionId, error: 'Claude AI usage limit reached', cumulativeCostUsd: opts.cost ?? 0.05 });
  emit(usage(opts.cost ?? 0.05));
  return { status: 'failed', sessionId, error: 'Claude AI usage limit reached' };
};
const authFailed = (sessionId: string): Script => (_req, emit) => {
  emit({ kind: 'session', sessionId });
  emit({ kind: 'result', ok: false, sessionId, error: 'Failed to authenticate. API Error: 401 OAuth access token is invalid.' });
  return { status: 'failed', sessionId, error: 'Failed to authenticate. API Error: 401 OAuth access token is invalid.' };
};

let dir: string;
let projectDir: string;
let p: PlatformDb;
let clock: number;
const now = () => clock;
let accounts: ClaudeAccounts;
let runs: PlatformAgentRuns;
let ws: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-rotation-'));
  projectDir = join(dir, 'workspace', 'acme');
  mkdirSync(projectDir, { recursive: true });
  p = openPlatformDb(dir);
  clock = Date.UTC(2026, 11, 11, 12, 0, 0);
  const audit = new AuditLog(p, now);
  accounts = new ClaudeAccounts(p, randomBytes(32), dir, { verify: async () => ({ ok: true }), now, audit });
  runs = new PlatformAgentRuns({ store: p, accounts, audit, now, sleep: async (ms) => { clock += ms; } });
  ws = new Workspaces(p, dir, now).create('One', 'u-admin').id;
});
afterEach(() => {
  p.close();
  rmSync(dir, { recursive: true, force: true });
});

const two = async () => {
  const a = await accounts.add('A', 'oauth-token', TOKEN_A, ADMIN);
  const b = await accounts.add('B', 'oauth-token', TOKEN_B, ADMIN);
  accounts.assign(ws, [a.id, b.id], ADMIN);
  return { a: a.id, b: b.id };
};

async function launch(runner: FakeRunner, over: { mcp?: boolean; resumeSessionId?: string; signal?: AbortSignal; onWarning?: (w: string) => void; hooks?: PlatformAgentRuns } = {}) {
  const bridge = new AgentBridge();
  if (over.mcp) bridge.setOrigin('http://127.0.0.1:9');
  const launcher = testLauncher(runner, {
    runHooks: (over.hooks ?? runs).forWorkspace(ws), currentActor: () => ACTOR, bridge,
    ...(over.mcp ? { mcpCommand: [process.execPath, '/nowhere/server.mjs'] } : {}),
  });
  const events: AgentEvent[] = [];
  const warnings: string[] = [];
  const started = launcher.start({
    kind: 'creative', jobId: 'j1', projectSlug: 'acme', projectDir, creativeSlug: 'promo', codebases: [],
    request: { prompt: 'make the video', ...(over.resumeSessionId ? { resumeSessionId: over.resumeSessionId } : {}) },
    onEvent: (e) => events.push(e), onWarning: (w) => { warnings.push(w); over.onWarning?.(w); },
    ...(over.signal ? { signal: over.signal } : {}),
  });
  return { started, events, warnings };
}

const rows = () => p.db.prepare('SELECT * FROM agent_runs ORDER BY started_at, rowid').all() as Array<Record<string, unknown>>;

describe('AgentLauncher with run leases', () => {
  it('env carries CLAUDE_CONFIG_DIR of the account, the token var and the scrub flag; argv and the run files never contain the token', async () => {
    const { a } = await two();
    const runner = new FakeRunner([ok('s-1')]);
    const { started } = await launch(runner, { mcp: true });
    const r = await (await started).done;
    expect(r.status).toBe('succeeded');
    const { req, mcpConfig } = runner.calls[0]!;
    expect(req.env).toMatchObject({ CLAUDE_CONFIG_DIR: accounts.configDirOf(a), CLAUDE_CODE_OAUTH_TOKEN: TOKEN_A, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' });
    // The server's own Claude credentials never reach a leased run.
    expect(req.unsetEnv).toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']));
    expect(req.unsetEnv).not.toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(req.unsetEnv).not.toContain('CLAUDE_CONFIG_DIR');
    const { env: _env, ...rest } = req;
    expect(JSON.stringify(rest)).not.toContain(TOKEN_A);
    expect(JSON.stringify(req.settings ?? {})).not.toContain(TOKEN_A);
    expect(mcpConfig).not.toBeNull();
    expect(mcpConfig).not.toContain(TOKEN_A);
    expect(JSON.stringify(rows())).not.toContain(TOKEN_A);
  });

  it('a rejected rate_limit event marks the account limited until resetsAt and the launcher restarts on the next account with --resume and the prompt t().jobs.continueAfterAccountSwitch', async () => {
    const { a, b } = await two();
    const resetsAt = Math.floor(clock / 1000) + 3 * 3600;
    const runner = new FakeRunner([limited('s-1', { resetsAt, write: true }), ok('s-1', 0.15)]);
    const { started, events } = await launch(runner);
    const r = await (await started).done;
    expect(r.status).toBe('succeeded');
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[1]!.req).toMatchObject({ resumeSessionId: 's-1', prompt: t().jobs.continueAfterAccountSwitch });
    expect(runner.calls[1]!.req.env!.CLAUDE_CONFIG_DIR).toBe(accounts.configDirOf(b));
    expect(runner.calls[1]!.req.env!.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN_B);
    expect(accounts.get(a)).toMatchObject({ status: 'limited', limitedUntil: resetsAt * 1000 });
    // The limited process's failure is not shown: the turn goes on on the other account.
    expect(events.filter((e) => e.kind === 'result').map((e) => (e as { ok: boolean }).ok)).toEqual([true]);
    expect(r.usage?.costUsd).toBeCloseTo(0.1); // the second process alone: 0.15 cumulative minus the 0.05 of the first
  });

  it('without resetsAt the limit lasts 1 h', async () => {
    const { a } = await two();
    const runner = new FakeRunner([limited('s-1'), ok('s-2')]);
    const { started } = await launch(runner);
    await (await started).done;
    expect(accounts.get(a)).toMatchObject({ status: 'limited', limitedUntil: clock + 3_600_000 });
  });

  it('an authentication failure marks the account error and moves on', async () => {
    const { a, b } = await two();
    const runner = new FakeRunner([authFailed('s-1'), ok('s-2')]);
    const { started } = await launch(runner);
    const r = await (await started).done;
    expect(r.status).toBe('succeeded');
    expect(runner.calls[1]!.req.env!.CLAUDE_CONFIG_DIR).toBe(accounts.configDirOf(b));
    expect(accounts.get(a)).toMatchObject({ status: 'error', lastError: expect.stringContaining('Failed to authenticate') });
    expect(accounts.get(b).status).toBe('active');
  });

  it('when every account is limited mid-run, the run waits and the chat shows t().jobs.claudeAccountsLimited({time})', async () => {
    const solo = await accounts.add('Solo', 'oauth-token', TOKEN_A, ADMIN);
    accounts.assign(ws, [solo.id], ADMIN);
    const resetsAt = Math.floor(clock / 1000) + 1800;
    const runner = new FakeRunner([limited('s-1', { resetsAt }), ok('s-1', 0.2)]);
    const { started, warnings } = await launch(runner);
    const r = await (await started).done;
    expect(r.status).toBe('succeeded');
    expect(warnings).toContain(t().jobs.claudeAccountsLimited({ time: clockTime(resetsAt * 1000) }));
    expect(clock).toBeGreaterThanOrEqual(resetsAt * 1000);
    // Same account after its reset: the session is already there, so the run resumes it.
    expect(runner.calls[1]!.req).toMatchObject({ resumeSessionId: 's-1', prompt: t().jobs.continueAfterAccountSwitch });
  });

  it('with no account assigned the job fails with no-claude-account', async () => {
    const runner = new FakeRunner([ok('s-1')]);
    const { started } = await launch(runner);
    await expect(started).rejects.toMatchObject({ apiCode: 'no-claude-account', message: t().platform.noClaudeAccount });
    expect(runner.calls).toHaveLength(0);
  });

  it('agent_runs gets one row per Claude process with account, session, outcome and cost', async () => {
    const { a, b } = await two();
    const runner = new FakeRunner([
      (req, emit) => {
        emit({ kind: 'session', sessionId: 's-1' });
        emit({ kind: 'tool_use', id: 't1', name: 'Bash', input: { command: 'y'.repeat(900) } });
        emit({ kind: 'tool_use', id: 't2', name: 'Write', input: { file_path: join(projectDir, 'a.txt') } });
        emit({ kind: 'approval_decided', toolName: 'Bash', decision: 'once', toolUseId: 't1' });
        return limited('s-1', { write: true, cost: 0.05 })(req, emit);
      },
      ok('s-1', 0.3),
    ]);
    const { started } = await launch(runner);
    await (await started).done;
    const r = rows();
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ account_id: a, session_id: 's-1', outcome: 'limited', started_by: 'u-1', project: 'acme', creative: 'promo', kind: 'creative' });
    expect(r[0]!.cost_usd).toBeCloseTo(0.05);
    expect(r[1]).toMatchObject({ account_id: b, session_id: 's-1', outcome: 'succeeded' });
    expect(r[1]!.cost_usd).toBeCloseTo(0.25);
    const log = p.db.prepare("SELECT action, actor_label, details_json FROM audit_log WHERE action LIKE 'agent.%' ORDER BY id").all() as Array<{ action: string; actor_label: string; details_json: string }>;
    expect(log.map((e) => e.action)).toEqual(['agent.run.started', 'agent.tool', 'agent.tool', 'agent.permission', 'agent.run.started', 'agent.run.finished', 'agent.run.finished']);
    expect(log.every((e) => e.actor_label === ACTOR.label)).toBe(true);
    expect(JSON.parse(log[1]!.details_json).command).toHaveLength(500);
    expect(JSON.parse(log[2]!.details_json).paths).toEqual([join(projectDir, 'a.txt')]);
    expect(JSON.parse(log[6]!.details_json)).toMatchObject({ account: 'B', outcome: 'succeeded' });
    expect(accounts.get(a).running + accounts.get(b).running).toBe(0);
    expect(runs.agentRunning(ws, 'acme', 'promo')).toBe(false);
  });

  it('fallback without session copy: a new session starts with t().jobs.resumedWithoutHistory and the original prompt', async () => {
    const { a } = await two();
    // The job resumes s-0, which account A holds (a run of this project recorded it, final review A-M6); the limited run's
    // own session (s-1) is never written, so it cannot be copied.
    const owner = await runs.forWorkspace(ws).begin({ jobId: 'j0', kind: 'creative', projectSlug: 'acme', projectDir, creativeSlug: 'promo', actor: null, signal: new AbortController().signal, onWaiting: () => {} });
    expect(owner.accountId).toBe(a);
    owner.end({ status: 'succeeded', sessionId: 's-0' });
    const folder = join(accounts.configDirOf(a), 'projects', projectDir.replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 's-0.jsonl'), '{}\n');
    const runner = new FakeRunner([limited('s-1'), ok('s-2')]);
    const { started, warnings } = await launch(runner, { resumeSessionId: 's-0' });
    const r = await (await started).done;
    expect(r.status).toBe('succeeded');
    expect(warnings).toContain(t().jobs.resumedWithoutHistory);
    expect(runner.calls[0]!.req.resumeSessionId).toBe('s-0');
    expect(runner.calls[1]!.req.prompt).toBe('make the video');
    expect(runner.calls[1]!.req.resumeSessionId).toBeUndefined();
  });

  it(`gives up after ${MAX_ACCOUNT_SWITCHES} switches with the last error`, async () => {
    const solo = await accounts.add('Solo', 'oauth-token', TOKEN_A, ADMIN);
    accounts.assign(ws, [solo.id], ADMIN);
    const runner = new FakeRunner(Array.from({ length: 10 }, () => limited('s-1')));
    const { started, events } = await launch(runner);
    const r = await (await started).done;
    expect(runner.calls).toHaveLength(MAX_ACCOUNT_SWITCHES + 1);
    expect(r).toMatchObject({ status: 'failed', error: 'Claude AI usage limit reached' });
    // The last failure is shown.
    expect(events.filter((e) => e.kind === 'result')).toHaveLength(1);
    expect(rows()).toHaveLength(MAX_ACCOUNT_SWITCHES + 1);
  });

  it('every account refused: the run fails with no-claude-account after trying each', async () => {
    await two();
    const runner = new FakeRunner([authFailed('s-1'), authFailed('s-2'), ok('s-3')]);
    const r = await (await (await launch(runner)).started).done;
    expect(runner.calls).toHaveLength(2);
    expect(r).toMatchObject({ status: 'failed', error: t().platform.noClaudeAccount });
  });

  it('fix round 1: cancelling the job while begin waits for a reset stops at once; nothing is spawned or recorded', async () => {
    const solo = await accounts.add('Solo', 'oauth-token', TOKEN_A, ADMIN);
    accounts.assign(ws, [solo.id], ADMIN);
    accounts.markLimited(solo.id, clock + 3 * 3_600_000);
    // A real wait: it ends only when the signal aborts (no clock moves).
    const waiting = new PlatformAgentRuns({
      store: p, accounts, audit: new AuditLog(p, now), now,
      sleep: (_ms, signal) => new Promise((_resolve, reject) => {
        if (signal.aborted) reject(new Error('aborted'));
        else signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
    });
    const job = new AbortController();
    const runner = new FakeRunner([ok('s-1')]);
    const { started, warnings } = await launch(runner, { hooks: waiting, signal: job.signal, onWarning: () => { setTimeout(() => job.abort(), 20); } });
    const t0 = Date.now();
    await expect(started).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(warnings).toContain(t().jobs.claudeAccountsLimited({ time: clockTime(clock + 3 * 3_600_000) }));
    expect(runner.calls).toHaveLength(0);
    expect(rows()).toHaveLength(0);
    expect(accounts.get(solo.id).running).toBe(0);
    expect(waiting.agentRunning(ws, 'acme', 'promo')).toBe(false);
  });

  it('fix round 1: a job cancelled before start ends spawns no claude (the lease ends cancelled)', async () => {
    const { a } = await two();
    const job = new AbortController();
    job.abort();
    const runner = new FakeRunner([ok('s-1')]);
    const { started } = await launch(runner, { signal: job.signal });
    await expect(started).rejects.toThrow();
    expect(runner.calls).toHaveLength(0);
    expect(accounts.get(a).running).toBe(0);
    expect(rows().every((r) => r.outcome === 'cancelled')).toBe(true);
  });

  it('fix round 1: the session account is unusable and its file cannot be copied: no --resume, the notice and the original prompt', async () => {
    const { a, b } = await two();
    // A session recorded on A, whose file is not there (nothing to copy).
    const first = await runs.forWorkspace(ws).begin({ jobId: 'j0', kind: 'creative', projectSlug: 'acme', projectDir, creativeSlug: 'promo', actor: null, signal: new AbortController().signal, onWaiting: () => {} });
    expect(first.accountId).toBe(a);
    first.end({ status: 'succeeded', sessionId: 's-old' });
    accounts.markLimited(a, clock + 3_600_000);
    const runner = new FakeRunner([ok('s-new')]);
    const { started, warnings } = await launch(runner, { resumeSessionId: 's-old' });
    const r = await (await started).done;
    expect(r.status).toBe('succeeded');
    expect(runner.calls[0]!.req.env!.CLAUDE_CONFIG_DIR).toBe(accounts.configDirOf(b));
    expect(runner.calls[0]!.req.resumeSessionId).toBeUndefined();
    expect(runner.calls[0]!.req.prompt).toBe('make the video');
    expect(warnings).toContain(t().jobs.resumedWithoutHistory);
  });

  it('final review A-M6: a session with no owner row of this workspace and project is never resumed; with one, when the chosen account holds its file', async () => {
    const { a } = await two();
    const runner = new FakeRunner([ok('s-new')]);
    const { started, warnings } = await launch(runner, { resumeSessionId: 's-legacy' });
    await (await started).done;
    expect(runner.calls[0]!.req.resumeSessionId).toBeUndefined();
    expect(runner.calls[0]!.req.prompt).toBe('make the video');
    expect(warnings).toContain(t().jobs.resumedWithoutHistory);
    // The same request when the chosen account holds the file: resumed, no notice.
    clock += 1000;
    accounts.markLimited((await accounts.list()).find((x) => x.id !== a)!.id, clock + 3_600_000);
    const folder = join(accounts.configDirOf(a), 'projects', projectDir.replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 's-legacy2.jsonl'), '{}\n');
    // The account holds the file, but no run of this workspace and project names the session: not resumed.
    const legacy = new FakeRunner([ok('s-x')]);
    const third = await launch(legacy, { resumeSessionId: 's-legacy2' });
    await (await third.started).done;
    expect(legacy.calls[0]!.req.resumeSessionId).toBeUndefined();
    expect(third.warnings).toContain(t().jobs.resumedWithoutHistory);
    // Once a run of this project recorded it: resumed, no notice.
    clock += 1000;
    const owner = await runs.forWorkspace(ws).begin({ jobId: 'j0', kind: 'creative', projectSlug: 'acme', projectDir, creativeSlug: 'promo', actor: null, signal: new AbortController().signal, onWaiting: () => {} });
    owner.end({ status: 'succeeded', sessionId: 's-legacy2' });
    const again = new FakeRunner([ok('s-legacy2')]);
    const second = await launch(again, { resumeSessionId: 's-legacy2' });
    await (await second.started).done;
    expect(again.calls[0]!.req.env!.CLAUDE_CONFIG_DIR).toBe(accounts.configDirOf(a));
    expect(again.calls[0]!.req).toMatchObject({ resumeSessionId: 's-legacy2', prompt: 'make the video' });
    expect(second.warnings).not.toContain(t().jobs.resumedWithoutHistory);
  });

  it('ruling F-B: a run whose lock passed while it waited for an account ends with RunLockedError (job cancelled), nothing more spawned', async () => {
    const ended: AgentRunResult[] = [];
    const lease: RunLease = {
      accountId: 'a', accountLabel: 'A', env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN_A }, observe() {}, exhausted: () => true,
      next: () => Promise.reject(new RunLockedError('Bob', { whileWaiting: true })), end(r) { ended.push(r); },
    };
    const runner = new FakeRunner([limited('s-1')]);
    const launcher = testLauncher(runner, { runHooks: { begin: async () => lease, agentRunning: () => false }, currentActor: () => ACTOR });
    const events: AgentEvent[] = [];
    const run = await launcher.start({ kind: 'creative', jobId: 'j1', projectSlug: 'acme', projectDir, creativeSlug: 'promo', codebases: [], request: { prompt: 'x' }, onEvent: (e) => events.push(e) });
    const err = await run.done.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(RunLockedError);
    expect((err as Error).message).toBe(t().jobs.runLockLostBy({ name: 'Bob' }));
    expect(runner.calls).toHaveLength(1);
    expect(ended[0]).toMatchObject({ status: 'failed' });
  });
});
