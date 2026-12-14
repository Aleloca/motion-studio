// @vitest-environment node
/** Server phase 4, Task 5: run leases — the account of each run, limits, refused tokens, session copy, records and audit. */
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Git } from '../src/git.ts';
import { runDoctor } from '../src/doctor.ts';
import type { CommandExec } from '../src/exec.ts';
import { t } from '../src/i18n.ts';
import type { ServerDeps } from '../src/server/app.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { NoClaudeAccountError, type RunLeaseRequest } from '../src/agent/run-hooks.ts';
import { DEFAULT_LIMIT_MS, MIN_LIMIT_MS, PlatformAgentRuns } from '../src/platform/agent-runs.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { ClaudeAccounts } from '../src/platform/claude-accounts.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

const ADMIN = { userId: 'u-admin', label: 'boss@x.test' };
const TOKEN_A = 'sk-ant-oat01-AAAAsecret_0123456789abcdef';
const TOKEN_B = 'sk-ant-oat01-BBBBsecret_0123456789abcdef';
const TOKEN_C = 'sk-ant-api03-CCCCsecret_0123456789abcdef';

let dir: string;
let p: PlatformDb;
let clock: number;
const now = () => clock;
let accounts: ClaudeAccounts;
let runs: PlatformAgentRuns;
let ws: string;
let waits: number[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-agent-runs-'));
  p = openPlatformDb(dir);
  clock = Date.UTC(2026, 11, 11, 12, 0, 0);
  const audit = new AuditLog(p, now);
  accounts = new ClaudeAccounts(p, randomBytes(32), dir, { verify: async () => ({ ok: true }), now, audit });
  waits = [];
  runs = new PlatformAgentRuns({ store: p, accounts, audit, now, sleep: async (ms) => { waits.push(ms); clock += ms; } });
  ws = new Workspaces(p, dir, now).create('One', 'u-admin').id;
});
afterEach(() => {
  p.close();
  rmSync(dir, { recursive: true, force: true });
});

const req = (over: Partial<RunLeaseRequest> = {}): RunLeaseRequest => ({
  jobId: 'j1', kind: 'creative', projectSlug: 'acme', projectDir: '/x/acme', creativeSlug: 'promo',
  actor: { userId: 'u-1', label: 'ann@x.test', role: 'member' }, signal: new AbortController().signal, onWaiting: () => {}, ...over,
});
const three = async () => {
  const a = await accounts.add('A', 'oauth-token', TOKEN_A, ADMIN);
  const b = await accounts.add('B', 'oauth-token', TOKEN_B, ADMIN);
  const c = await accounts.add('C', 'api-key', TOKEN_C, ADMIN);
  accounts.assign(ws, [a.id, b.id, c.id], ADMIN);
  return { a: a.id, b: b.id, c: c.id };
};
const audits = () => p.db.prepare('SELECT action, target, details_json, actor_label, cost_usd FROM audit_log ORDER BY id').all() as Array<{ action: string; target: string | null; details_json: string | null; actor_label: string; cost_usd: number | null }>;
const agentRuns = () => p.db.prepare('SELECT * FROM agent_runs ORDER BY started_at, rowid').all() as Array<Record<string, unknown>>;

describe('PlatformAgentRuns.begin', () => {
  it('begin picks the least busy account, then the least recently used', async () => {
    const { a, b, c } = await three();
    const l1 = await runs.forWorkspace(ws).begin(req());
    expect(l1.accountId).toBe(a); // all idle, never used: the first in the workspace's order
    clock += 1000;
    const l2 = await runs.forWorkspace(ws).begin(req());
    expect(l2.accountId).toBe(b); // A is busy
    expect(accounts.get(a).running).toBe(1);
    l1.end({ status: 'succeeded' });
    l2.end({ status: 'succeeded' });
    expect(accounts.get(a).running).toBe(0);
    clock += 1000;
    const l3 = await runs.forWorkspace(ws).begin(req());
    expect(l3.accountId).toBe(c); // all idle: C was never used
    l3.end({ status: 'succeeded' });
    clock += 1000;
    const l4 = await runs.forWorkspace(ws).begin(req());
    expect(l4.accountId).toBe(a); // the least recently used
    l4.end({ status: 'succeeded' });
  });

  it('begin resumes on the account that created the session', async () => {
    const { b } = await three();
    const first = await runs.forWorkspace(ws).begin(req());
    const second = await runs.forWorkspace(ws).begin(req());
    expect(second.accountId).toBe(b);
    second.observe({ kind: 'session', sessionId: 'sess-1' });
    second.end({ status: 'succeeded', sessionId: 'sess-1' });
    first.end({ status: 'succeeded' });
    clock += 1000;
    const again = await runs.forWorkspace(ws).begin(req({ resumeSessionId: 'sess-1' }));
    expect(again.accountId).toBe(b);
    expect(again.resumed).toBe(false); // B never wrote the file here: nothing to resume
    again.end({ status: 'succeeded' });
  });

  it('a resumed session whose account is limited goes to another account with its session file', async () => {
    const { a, b } = await three();
    const first = await runs.forWorkspace(ws).begin(req());
    expect(first.accountId).toBe(a);
    const folder = join(accounts.configDirOf(a), 'projects', '-x-acme');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'sess-2.jsonl'), '{"a":1}\n');
    first.end({ status: 'succeeded', sessionId: 'sess-2' });
    accounts.markLimited(a, clock + 60_000);
    const again = await runs.forWorkspace(ws).begin(req({ resumeSessionId: 'sess-2' }));
    expect(again.accountId).toBe(b);
    expect(again.resumed).toBe(true);
    expect(readFileSync(join(accounts.configDirOf(b), 'projects', '-x-acme', 'sess-2.jsonl'), 'utf8')).toBe('{"a":1}\n');
    again.end({ status: 'succeeded' });
  });

  it('fix round 1: a failed copy or a session the account lacks gives resumed false; a fresh request has no resumed', async () => {
    const { a, b } = await three();
    const first = await runs.forWorkspace(ws).begin(req());
    expect(first.resumed).toBeUndefined();
    first.end({ status: 'succeeded', sessionId: 'sess-4' });
    accounts.markLimited(a, clock + 60_000);
    const moved = await runs.forWorkspace(ws).begin(req({ resumeSessionId: 'sess-4' }));
    expect(moved.accountId).toBe(b);
    expect(moved.resumed).toBe(false);
    expect(agentRuns().at(-1)).toMatchObject({ account_id: b, session_id: null });
    moved.end({ status: 'succeeded' });
    const legacy = await runs.forWorkspace(ws).begin(req({ resumeSessionId: 'never-recorded' }));
    expect(legacy.resumed).toBe(false);
    legacy.end({ status: 'succeeded' });
  });

  it('env carries CLAUDE_CONFIG_DIR of the account, the token var and the scrub flag', async () => {
    const { a, c } = await three();
    const l = await runs.forWorkspace(ws).begin(req());
    expect(l.env).toEqual({ CLAUDE_CONFIG_DIR: accounts.configDirOf(a), CLAUDE_CODE_OAUTH_TOKEN: TOKEN_A, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' });
    accounts.assign(ws, [c], ADMIN);
    const k = await runs.forWorkspace(ws).begin(req());
    expect(k.env).toEqual({ CLAUDE_CONFIG_DIR: accounts.configDirOf(c), ANTHROPIC_API_KEY: TOKEN_C, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' });
    l.end({ status: 'succeeded' });
    k.end({ status: 'succeeded' });
  });

  it('with no account assigned the job fails with no-claude-account (also when every account is in error)', async () => {
    await expect(runs.forWorkspace(ws).begin(req())).rejects.toBeInstanceOf(NoClaudeAccountError);
    await expect(runs.forWorkspace(ws).begin(req())).rejects.toMatchObject({ apiCode: 'no-claude-account', status: 409 });
    const { a, b, c } = await three();
    for (const id of [a, b, c]) accounts.markError(id, 'Failed to authenticate');
    await expect(runs.forWorkspace(ws).begin(req())).rejects.toMatchObject({ apiCode: 'no-claude-account' });
  });

  it('every account limited: begin waits (onWaiting with the first reset) and starts at the reset; an abort stops the wait', async () => {
    const { a, b, c } = await three();
    accounts.markLimited(a, clock + 30 * 60_000);
    accounts.markLimited(b, clock + 20 * 60_000);
    accounts.markLimited(c, clock + 40 * 60_000);
    const told: number[] = [];
    const start = clock;
    const l = await runs.forWorkspace(ws).begin(req({ onWaiting: (u) => told.push(u) }));
    expect(told).toEqual([start + 20 * 60_000]); // said once, however many slices the wait takes
    expect(l.accountId).toBe(b);
    expect(clock).toBeGreaterThanOrEqual(start + 20 * 60_000);
    l.end({ status: 'succeeded' });
    for (const id of [a, b, c]) accounts.markLimited(id, clock + 60 * 60_000);
    const ac = new AbortController();
    const slow = new PlatformAgentRuns({ store: p, accounts, audit: new AuditLog(p, now), now, sleep: (_ms, signal) => new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))) });
    const pending = slow.forWorkspace(ws).begin(req({ signal: ac.signal }));
    ac.abort();
    await expect(pending).rejects.toThrow('aborted');
  });
});

describe('RunLease', () => {
  it('a rejected rate_limit event marks the account limited until resetsAt, and next moves to another account', async () => {
    const { a, b } = await three();
    const l = await runs.forWorkspace(ws).begin(req());
    const resetsAt = Math.floor(clock / 1000) + 2 * 3600;
    l.observe({ kind: 'rate_limit', status: 'allowed_warning', resetsAt });
    expect(l.exhausted()).toBe(false);
    l.observe({ kind: 'rate_limit', status: 'rejected', resetsAt });
    expect(l.exhausted()).toBe(true);
    const { lease, resumed } = await l.next(undefined);
    expect(resumed).toBe(false);
    expect(lease.accountId).toBe(b);
    expect(accounts.get(a)).toMatchObject({ status: 'limited', limitedUntil: resetsAt * 1000, running: 0 });
    l.end({ status: 'failed', error: 'limit' });
    lease.end({ status: 'succeeded' });
  });

  it('without resetsAt the limit lasts 1 h (the result text says so)', async () => {
    const { a } = await three();
    const l = await runs.forWorkspace(ws).begin(req());
    l.observe({ kind: 'result', ok: false, error: "Claude AI usage limit reached|1765000000" });
    expect(l.exhausted()).toBe(true);
    l.end({ status: 'failed', error: 'usage limit reached' });
    expect(DEFAULT_LIMIT_MS).toBe(3_600_000);
    expect(accounts.get(a)).toMatchObject({ status: 'limited', limitedUntil: clock + 3_600_000 });
  });

  it('an authentication failure marks the account error (the admin sees the reason) and moves on', async () => {
    const { a, b } = await three();
    const l = await runs.forWorkspace(ws).begin(req());
    l.observe({ kind: 'result', ok: false, error: 'Failed to authenticate. API Error: 401 OAuth access token is invalid.' });
    expect(l.exhausted()).toBe(true);
    const { lease } = await l.next(undefined);
    expect(lease.accountId).toBe(b);
    expect(accounts.get(a)).toMatchObject({ status: 'error', lastError: 'Failed to authenticate. API Error: 401 OAuth access token is invalid.' });
    l.end({ status: 'failed' });
    lease.end({ status: 'succeeded' });
    expect(agentRuns().map((r) => r.outcome)).toEqual(['auth-error', 'succeeded']);
  });

  it('next copies the session file under the same folder name, never through a link', async () => {
    const { a, b, c } = await three();
    accounts.markLimited(c, clock + 10 * 3_600_000); // only A and B take turns here
    const l = await runs.forWorkspace(ws).begin(req());
    const from = join(accounts.configDirOf(a), 'projects', '-private-var-acme');
    mkdirSync(from, { recursive: true });
    writeFileSync(join(from, 'sess-3.jsonl'), 'history\n');
    l.observe({ kind: 'rate_limit', status: 'rejected' });
    const { lease, resumed } = await l.next('sess-3');
    expect(resumed).toBe(true);
    expect(lease.accountId).toBe(b);
    const copied = join(accounts.configDirOf(b), 'projects', '-private-var-acme', 'sess-3.jsonl');
    expect(readFileSync(copied, 'utf8')).toBe('history\n');
    expect(agentRuns()[1]).toMatchObject({ account_id: b, session_id: 'sess-3' });
    // A link planted where the copy would go: nothing is written through it.
    lease.observe({ kind: 'rate_limit', status: 'rejected' });
    const outside = mkdtempSync(join(tmpdir(), 'ms-outside-'));
    rmSync(join(accounts.configDirOf(a), 'projects'), { recursive: true });
    mkdirSync(join(accounts.configDirOf(a), 'projects'));
    symlinkSync(outside, join(accounts.configDirOf(a), 'projects', '-private-var-acme'));
    accounts.markOk(a);
    const moved = await lease.next('sess-3');
    expect(moved.lease.accountId).toBe(a);
    expect(readdirSync(outside)).toEqual([]);
    expect(lstatSync(join(accounts.configDirOf(a), 'projects', '-private-var-acme')).isSymbolicLink()).toBe(true);
    // An invalid session id is never used as a file name.
    moved.lease.observe({ kind: 'rate_limit', status: 'rejected' });
    accounts.markOk(b);
    expect((await moved.lease.next('../../etc/passwd')).resumed).toBe(false);
    rmSync(outside, { recursive: true, force: true });
  });

  it('agent_runs gets one row per Claude process with account, session, outcome and cost; the audit names the account by label', async () => {
    const { a, b } = await three();
    const l = await runs.forWorkspace(ws).begin(req());
    l.observe({ kind: 'session', sessionId: 'sess-9' });
    l.observe({ kind: 'tool_use', id: 't1', name: 'Bash', input: { command: `echo ${'x'.repeat(700)}` } });
    l.observe({ kind: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/x/acme/a.txt' } });
    l.observe({ kind: 'tool_use', id: 't3', name: 'NotebookEdit', input: { notebook_path: '/x/acme/n.ipynb' } });
    l.observe({ kind: 'approval_decided', toolName: 'Bash', decision: 'once', toolUseId: 't1' });
    l.observe({ kind: 'rate_limit', status: 'rejected' });
    const { lease } = await l.next('sess-9');
    l.end({ status: 'failed', sessionId: 'sess-9', error: 'limit', usage: { costUsd: 0.25 } as never });
    clock += 5000;
    lease.end({ status: 'succeeded', sessionId: 'sess-9', usage: { costUsd: 0.5 } as never });
    const rows = agentRuns();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ job_id: 'j1', workspace_id: ws, project: 'acme', creative: 'promo', kind: 'creative', started_by: 'u-1', account_id: a, session_id: 'sess-9', outcome: 'limited', cost_usd: 0.25, error: 'limit' });
    expect(rows[1]).toMatchObject({ account_id: b, outcome: 'succeeded', cost_usd: 0.5 });
    expect(rows[1]!.ended_at).toBe(clock);
    const log = audits();
    const actions = log.map((e) => e.action);
    expect(actions.filter((x) => x === 'agent.run.started')).toHaveLength(2);
    expect(actions.filter((x) => x === 'agent.run.finished')).toHaveLength(2);
    const tools = log.filter((e) => e.action === 'agent.tool').map((e) => JSON.parse(e.details_json!));
    expect(tools[0].tool).toBe('Bash');
    expect(tools[0].command).toHaveLength(500);
    expect(tools[1]).toMatchObject({ tool: 'Read', paths: ['/x/acme/a.txt'] });
    expect(tools[2]).toMatchObject({ tool: 'NotebookEdit', paths: ['/x/acme/n.ipynb'] });
    const perm = log.find((e) => e.action === 'agent.permission')!;
    expect(JSON.parse(perm.details_json!)).toMatchObject({ tool: 'Bash', decision: 'once', account: 'A' });
    const finished = log.filter((e) => e.action === 'agent.run.finished');
    expect(JSON.parse(finished[0]!.details_json!)).toMatchObject({ account: 'A', outcome: 'limited', costUsd: 0.25 });
    expect(finished[1]!.cost_usd).toBe(0.5);
    expect(log.every((e) => e.actor_label === 'ann@x.test' || e.action.startsWith('claude.'))).toBe(true);
    const all = JSON.stringify(log) + JSON.stringify(rows);
    for (const tok of [TOKEN_A, TOKEN_B, TOKEN_C]) expect(all).not.toContain(tok);
  });

  it('agentRunning holds from begin to the last end, across an account switch', async () => {
    await three();
    const hooks = runs.forWorkspace(ws);
    expect(hooks.agentRunning('acme', 'promo')).toBe(false);
    const l = await hooks.begin(req());
    const brand = await hooks.begin(req({ kind: 'brand-analysis', creativeSlug: null }));
    expect(hooks.agentRunning('acme', 'promo')).toBe(true);
    expect(hooks.agentRunning('acme', '@project')).toBe(true);
    expect(hooks.agentRunning('other', 'promo')).toBe(false);
    l.observe({ kind: 'rate_limit', status: 'rejected' });
    const { lease } = await l.next(undefined);
    l.end({ status: 'failed' });
    expect(hooks.agentRunning('acme', 'promo')).toBe(true);
    lease.end({ status: 'succeeded' });
    l.end({ status: 'succeeded' }); // a second end changes nothing
    expect(hooks.agentRunning('acme', 'promo')).toBe(false);
    brand.end({ status: 'cancelled' });
    expect(hooks.agentRunning('acme', '@project')).toBe(false);
  });
});

describe('final review fixes (A-M6, A-M7, T5)', () => {
  const sessionFile = (accountId: string, sessionId: string) => {
    const folder = join(accounts.configDirOf(accountId), 'projects', '-x-acme');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${sessionId}.jsonl`), '{"a":1}\n');
  };

  it('A-M6: a session is resumed only when a run of this workspace and project recorded it', async () => {
    const { a } = await three();
    const other = new Workspaces(p, dir, now).create('Two', 'u-admin').id;
    accounts.assign(other, [a], ADMIN);
    accounts.assign(ws, [a], ADMIN);
    // Workspace Two's run on the shared account A leaves its session file in A's folder.
    const theirs = await runs.forWorkspace(other).begin(req());
    expect(theirs.accountId).toBe(a);
    theirs.observe({ kind: 'session', sessionId: 'sess-theirs' });
    sessionFile(a, 'sess-theirs');
    theirs.end({ status: 'succeeded', sessionId: 'sess-theirs' });
    clock += 1000;
    const here = await runs.forWorkspace(ws).begin(req({ resumeSessionId: 'sess-theirs' }));
    expect(here.accountId).toBe(a);
    expect(here.resumed).toBe(false);
    here.end({ status: 'succeeded' });
    // The same workspace, another project: not resumed either.
    const mine = await runs.forWorkspace(ws).begin(req({ projectSlug: 'beta' }));
    mine.observe({ kind: 'session', sessionId: 'sess-beta' });
    sessionFile(mine.accountId, 'sess-beta');
    mine.end({ status: 'succeeded', sessionId: 'sess-beta' });
    clock += 1000;
    const elsewhere = await runs.forWorkspace(ws).begin(req({ resumeSessionId: 'sess-beta' }));
    expect(elsewhere.resumed).toBe(false);
    elsewhere.end({ status: 'succeeded' });
    // Its own project: resumed.
    const again = await runs.forWorkspace(ws).begin(req({ projectSlug: 'beta', resumeSessionId: 'sess-beta' }));
    expect(again.resumed).toBe(true);
    again.end({ status: 'succeeded' });
  });

  it('A-M7: agent_runs.error never holds the account\'s secret', async () => {
    await three();
    const l = await runs.forWorkspace(ws).begin(req());
    l.end({ status: 'failed', error: `spawn failed with CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_A} in its env` });
    const row = agentRuns().at(-1)!;
    expect(String(row.error)).not.toContain(TOKEN_A);
    expect(String(row.error)).toContain('CLAUDE_CODE_OAUTH_TOKEN=•••');
  });

  it('T5: a reset time already past still limits the account for at least a minute', async () => {
    const { a } = await three();
    const l = await runs.forWorkspace(ws).begin(req());
    l.observe({ kind: 'rate_limit', status: 'rejected', resetsAt: Math.floor(clock / 1000) - 3600 });
    expect(l.exhausted()).toBe(true);
    l.end({ status: 'failed', error: 'limit' });
    expect(MIN_LIMIT_MS).toBe(60_000);
    expect(accounts.get(a)).toMatchObject({ status: 'limited', limitedUntil: clock + 60_000 });
  });
});

describe('ClaudeAccounts token change', () => {
  it('a new token empties the account folder (links removed, never followed); a rename keeps it', async () => {
    const a = await accounts.add('A', 'oauth-token', TOKEN_A, ADMIN);
    const folder = accounts.configDirOf(a.id);
    mkdirSync(join(folder, 'projects', '-x'), { recursive: true });
    writeFileSync(join(folder, 'projects', '-x', 's.jsonl'), 'old identity');
    writeFileSync(join(folder, '.claude.json'), '{}');
    const outside = mkdtempSync(join(tmpdir(), 'ms-outside-'));
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    symlinkSync(outside, join(folder, 'link'));
    await accounts.update(a.id, { label: 'A2' }, ADMIN);
    expect(existsSync(join(folder, '.claude.json'))).toBe(true);
    await accounts.update(a.id, { secret: TOKEN_B }, ADMIN);
    expect(readdirSync(folder)).toEqual([]);
    expect(lstatSync(folder).isDirectory()).toBe(true);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
    rmSync(outside, { recursive: true, force: true });
  });
});

describe('WorkspaceHost', () => {
  it('gives each workspace core run hooks bound to its workspace when the server has Claude accounts', async () => {
    const { a } = await three();
    const seen: Array<ServerDeps['runHooks']> = [];
    const build = async (deps: ServerDeps) => {
      seen.push(deps.runHooks);
      deps.onRoute?.({ method: 'GET', url: '/api/x' });
      return Fastify();
    };
    const baseDeps = { git: new Git(), runner: { start: () => { throw new Error('no'); } }, doctor: async () => [], sandbox: async () => ({ available: false, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [] };
    const host = new WorkspaceHost({ dataDir: dir, store: p, secretKey: randomBytes(32), baseDeps, build: build as never, claudeAccounts: accounts });
    await host.get(ws);
    const hooks = seen[0]!;
    expect(hooks).toBeDefined();
    const l = await hooks.begin(req());
    expect(l.accountId).toBe(a);
    expect(host.agentRuns!.agentRunning(ws, 'acme', 'promo')).toBe(true);
    l.end({ status: 'succeeded' });
    await host.close();
    const bare = new WorkspaceHost({ dataDir: dir, store: p, secretKey: randomBytes(32), baseDeps, build: build as never });
    await bare.get(ws);
    expect(seen[1]).toBeUndefined();
    await bare.close();
  });
  it('the start-up checks of each workspace read its assigned Claude accounts, not the server\'s own sign-in', async () => {
    await three();
    const other = new Workspaces(p, dir, now).create('Two', 'u-admin').id;
    const doctors: Array<ServerDeps['doctor']> = [];
    const build = async (deps: ServerDeps) => {
      doctors.push(deps.doctor);
      deps.onRoute?.({ method: 'GET', url: '/api/x' });
      return Fastify();
    };
    // The machine's doctor as core-deps builds it, on a Claude Code that is not signed in.
    const exec: CommandExec = async (cmd, args) => {
      const line = [cmd, ...args].join(' ');
      if (line === 'claude auth status --json') return { code: 0, stdout: '{"loggedIn":false}', stderr: '', notFound: false };
      return { code: 0, stdout: 'version 2.1.292', stderr: '', notFound: false };
    };
    const doctor: ServerDeps['doctor'] = (extra) => runDoctor({ exec, claudeCommand: ['claude'], nodeVersion: 'v24.9.0', ...(extra.claudeAccounts ? { claudeAccounts: extra.claudeAccounts } : {}) });
    const baseDeps = { git: new Git(), runner: { start: () => { throw new Error('no'); } }, doctor, sandbox: async () => ({ available: false, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [] };
    const host = new WorkspaceHost({ dataDir: dir, store: p, secretKey: randomBytes(32), baseDeps, build: build as never, claudeAccounts: accounts });
    await host.get(ws);
    await host.get(other);
    const sandbox = async () => ({ available: true, reason: '' });
    const rowOf = async (d: ServerDeps['doctor']) => (await d({ sandbox })).find((c) => c.id === 'claude-auth');
    expect(await rowOf(doctors[0]!)).toMatchObject({ ok: true, required: true, message: t().doctor.claudeAccountAssigned });
    expect(await rowOf(doctors[1]!)).toMatchObject({ ok: false, required: true, message: t().doctor.claudeAccountNone, fix: t().doctor.claudeAccountNoneFix });
    await host.close();
    // Without the server's accounts the core's own sign-in is checked, as in the single-user app.
    const bare = new WorkspaceHost({ dataDir: dir, store: p, secretKey: randomBytes(32), baseDeps, build: build as never });
    await bare.get(ws);
    expect(await rowOf(doctors[2]!)).toMatchObject({ ok: false, fix: 'claude auth login' });
    await bare.close();
  });
});
