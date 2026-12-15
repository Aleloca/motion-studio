// @vitest-environment node
/** Server phase 4, Task 4: Claude accounts — vault, verification, assignment, admin routes (spec §2, §16). */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { ClaudeAccounts, defaultVerifyClaudeToken, type VerifyClaudeToken } from '../src/platform/claude-accounts.ts';
import { openPlatformDb, SCHEMA_VERSION, type PlatformDb } from '../src/platform/db.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { CodedError } from '../src/workspace-store.ts';

const PW = 'correct horse battery';
const SECRET = 'sk-ant-oat01-SUPERSECRETvalue_0123456789abcdefABCDEF';
const SECRET2 = 'sk-ant-api03-ANOTHERsecret_9876543210zyxwvuZYXWVU';
const ADMIN = { userId: 'u-admin', label: 'boss@x.test' };

let dir: string;
let p: PlatformDb;
let key: Buffer;
let clock: number;
const now = () => clock;
let audit: AuditLog;
let app: FastifyInstance | undefined;

/** Fake verification: `ok` unless the secret contains "bad" (then the reason quotes the secret, to test redaction). */
const calls: Array<[string, string]> = [];
const fakeVerify: VerifyClaudeToken = async (kind, secret) => {
  calls.push([kind, secret]);
  return secret.includes('bad') ? { ok: false, reason: `Failed to authenticate (401) for ${secret}` } : { ok: true };
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-claude-accounts-'));
  p = openPlatformDb(dir);
  key = randomBytes(32);
  clock = Date.UTC(2026, 11, 11, 12, 0, 0);
  audit = new AuditLog(p, now);
  calls.length = 0;
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  p.close();
  rmSync(dir, { recursive: true, force: true });
});

const newAccounts = (verify: VerifyClaudeToken = fakeVerify) => new ClaudeAccounts(p, key, dir, { verify, now, audit });
/** Every piece of 8 characters of the secret: none may appear anywhere. */
const pieces = (s: string) => Array.from({ length: s.length - 7 }, (_, i) => s.slice(i, i + 8));
const expectNoSecret = (text: string, secret = SECRET) => { for (const piece of pieces(secret)) expect(text).not.toContain(piece); };
const auditText = () => JSON.stringify(p.db.prepare('SELECT * FROM audit_log').all());

describe('migration v7', () => {
  it('creates every table of the phase', () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(7);
    const names = (p.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
    for (const t of ['claude_accounts', 'workspace_claude_accounts', 'agent_runs', 'workspace_limits', 'creative_locks']) expect(names).toContain(t);
    const indexes = (p.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_runs'").all() as { sql: string }[]).map((r) => r.sql);
    expect(indexes.some((s) => /\(session_id\)/.test(s))).toBe(true);
    expect(indexes.some((s) => /\(workspace_id, started_at\)/.test(s))).toBe(true);
  });
});

describe('ClaudeAccounts', () => {
  it('add verifies, seals, never returns or logs the secret', async () => {
    const accounts = newAccounts();
    const view = await accounts.add('Team Max', 'oauth-token', `  ${SECRET}  `, ADMIN);
    expect(calls).toEqual([['oauth-token', SECRET]]);
    expect(view).toMatchObject({ label: 'Team Max', kind: 'oauth-token', status: 'active', limitedUntil: null, lastError: null, lastUsedAt: null, running: 0, workspaceIds: [] });
    expectNoSecret(JSON.stringify(view));
    expectNoSecret(JSON.stringify(accounts.list()));
    expectNoSecret(auditText());
    expect(auditText()).toContain('claude.account.added');
    expectNoSecret(JSON.stringify(p.db.prepare('SELECT * FROM claude_accounts').all()));
    expect(accounts.secretOf(view.id)).toEqual({ kind: 'oauth-token', secret: SECRET });
    const folder = accounts.configDirOf(view.id);
    expect(folder).toBe(join(dir, 'claude-accounts', view.id));
    expect(statSync(folder).isDirectory()).toBe(true);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'claude-accounts')).mode & 0o777).toBe(0o700);
  });

  it('add with an invalid token answers 422 claude-token-invalid and stores nothing', async () => {
    const accounts = newAccounts();
    const bad = `${SECRET}bad`;
    const err = await accounts.add('X', 'api-key', bad, ADMIN).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CodedError);
    expect(err).toMatchObject({ status: 422, apiCode: 'claude-token-invalid' });
    expect((err as Error).message).toContain('401');
    expectNoSecret((err as Error).message, bad);
    expect(accounts.list()).toEqual([]);
    expect(p.db.prepare('SELECT COUNT(*) AS n FROM claude_accounts').get()).toEqual({ n: 0 });
    expect(existsSync(join(dir, 'claude-accounts')) ? readdirSync(join(dir, 'claude-accounts')) : []).toEqual([]);
    expect(auditText()).not.toContain('claude.account.added');
  });

  it('refuses an empty label or token before verifying', async () => {
    const accounts = newAccounts();
    await expect(accounts.add('  ', 'api-key', SECRET, ADMIN)).rejects.toMatchObject({ status: 400 });
    await expect(accounts.add('A', 'api-key', '   ', ADMIN)).rejects.toMatchObject({ status: 400 });
    expect(calls).toEqual([]);
  });

  it('assign keeps order; forWorkspace returns it; removing an account drops it from every workspace', async () => {
    const accounts = newAccounts();
    const wss = new Workspaces(p, dir, now);
    const w1 = wss.create('One', 'u-admin').id;
    const w2 = wss.create('Two', 'u-admin').id;
    const a = await accounts.add('A', 'oauth-token', SECRET, ADMIN);
    const b = await accounts.add('B', 'api-key', SECRET2, ADMIN);
    accounts.assign(w1, [b.id, a.id], ADMIN);
    accounts.assign(w2, [a.id], ADMIN);
    expect(accounts.forWorkspace(w1).map((x) => x.label)).toEqual(['B', 'A']);
    expect(accounts.forWorkspace(w1)[0]).toEqual({ id: b.id, label: 'B', status: 'active', limitedUntil: null });
    expect(accounts.list().find((x) => x.id === a.id)?.workspaceIds.sort()).toEqual([w1, w2].sort());
    accounts.assign(w1, [a.id, b.id], ADMIN);
    expect(accounts.forWorkspace(w1).map((x) => x.label)).toEqual(['A', 'B']);
    expect(auditText()).toContain('claude.account.assigned');
    // Unknown account, duplicates, unknown workspace: refused, nothing changed.
    expect(() => accounts.assign(w1, ['nope'], ADMIN)).toThrow();
    expect(() => accounts.assign(w1, [a.id, a.id], ADMIN)).toThrow();
    expect(() => accounts.assign('00000000-0000-4000-8000-000000000000', [a.id], ADMIN)).toThrow();
    expect(accounts.forWorkspace(w1).map((x) => x.label)).toEqual(['A', 'B']);

    accounts.remove(a.id, ADMIN);
    expect(accounts.forWorkspace(w1).map((x) => x.label)).toEqual(['B']);
    expect(accounts.forWorkspace(w2)).toEqual([]);
    expect(existsSync(join(dir, 'claude-accounts', a.id))).toBe(false);
    expect(auditText()).toContain('claude.account.removed');
    expect(() => accounts.remove(a.id, ADMIN)).toThrow();
    accounts.assign(w1, [], ADMIN);
    expect(accounts.forWorkspace(w1)).toEqual([]);
  });

  it('markLimited shows status limited until the time passes, then active', async () => {
    const accounts = newAccounts();
    const a = await accounts.add('A', 'oauth-token', SECRET, ADMIN);
    const until = clock + 60 * 60_000;
    accounts.markLimited(a.id, until);
    expect(accounts.list()[0]).toMatchObject({ status: 'limited', limitedUntil: until });
    expect(auditText()).toContain('claude.account.limited');
    clock = until - 1;
    expect(accounts.list()[0]!.status).toBe('limited');
    clock = until;
    expect(accounts.list()[0]).toMatchObject({ status: 'active' });

    accounts.markError(a.id, `Failed to authenticate: ${SECRET}`);
    expect(accounts.list()[0]).toMatchObject({ status: 'error' });
    expectNoSecret(accounts.list()[0]!.lastError ?? '');
    accounts.markOk(a.id);
    expect(accounts.list()[0]).toMatchObject({ status: 'active', lastError: null, limitedUntil: null, lastUsedAt: clock });
  });

  it('health: error only when every assigned account is in error; availability (the job gate) stays available then', async () => {
    const accounts = newAccounts();
    const w = new Workspaces(p, dir, now).create('One', 'u-admin').id;
    expect(accounts.health(w)).toBe('none');
    const a = await accounts.add('A', 'oauth-token', SECRET, ADMIN);
    const b = await accounts.add('B', 'api-key', SECRET2, ADMIN);
    accounts.assign(w, [a.id, b.id], ADMIN);
    accounts.markError(a.id, 'revoked');
    expect(accounts.health(w)).toBe('available');
    accounts.markError(b.id, 'revoked');
    expect(accounts.health(w)).toBe('error');
    expect(accounts.availability(w)).toBe('available');
    accounts.markOk(b.id);
    expect(accounts.health(w)).toBe('available');
  });

  it('update replaces the token after verifying it (invalid → 422, old token kept), renames, clears limited/error', async () => {
    const accounts = newAccounts();
    const a = await accounts.add('A', 'oauth-token', SECRET, ADMIN);
    accounts.markLimited(a.id, clock + 60_000);
    accounts.markError(a.id, 'expired');

    await expect(accounts.update(a.id, { secret: `${SECRET2}bad` }, ADMIN)).rejects.toMatchObject({ status: 422, apiCode: 'claude-token-invalid' });
    expect(accounts.secretOf(a.id).secret).toBe(SECRET);
    expect(accounts.list()[0]).toMatchObject({ status: 'error' });

    const renamed = await accounts.update(a.id, { label: 'Renamed' }, ADMIN);
    expect(renamed).toMatchObject({ label: 'Renamed', status: 'error' });
    expect(calls.at(-1)?.[1]).toBe(`${SECRET2}bad`); // a rename alone verifies nothing

    const replaced = await accounts.update(a.id, { secret: SECRET2 }, ADMIN);
    expect(calls.at(-1)).toEqual(['oauth-token', SECRET2]);
    expect(replaced).toMatchObject({ label: 'Renamed', status: 'active', limitedUntil: null, lastError: null });
    expect(accounts.secretOf(a.id).secret).toBe(SECRET2);
    expectNoSecret(JSON.stringify(replaced), SECRET2);
    const changed = p.db.prepare("SELECT details_json FROM audit_log WHERE action = 'claude.account.changed'").all() as { details_json: string }[];
    expect(changed.map((r) => JSON.parse(r.details_json).fields)).toEqual([['label'], ['secret']]);
    expectNoSecret(auditText(), SECRET2);
    await expect(accounts.update('nope', { label: 'x' }, ADMIN)).rejects.toMatchObject({ status: 404 });
  });
});

describe('the default verification', () => {
  /** A fake `claude`: records its argv and environment, answers like `claude -p --output-format json`. */
  function fakeClaude(behaviour: 'ok' | 'invalid' | 'hang'): { command: string[]; seen: () => { argv: string[]; env: Record<string, string> } } {
    const script = join(dir, `fake-claude-${behaviour}.mjs`);
    const out = join(dir, `seen-${behaviour}.json`);
    writeFileSync(script, `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd() }));
      const b = ${JSON.stringify(behaviour)};
      if (b === 'hang') setTimeout(() => {}, 60000);
      else if (b === 'ok') { process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'ok' })); }
      else {
        const token = process.env.CLAUDE_CODE_OAUTH_TOKEN ?? process.env.ANTHROPIC_API_KEY;
        process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'Failed to authenticate. API Error: 401 OAuth access token is invalid: ' + token }));
        process.exitCode = 1;
      }
    `);
    return { command: [process.execPath, script], seen: () => JSON.parse(readFileSync(out, 'utf8')) };
  }

  it('runs one tiny turn with the secret only in the child environment, an allow-listed env and an empty config folder', async () => {
    const fake = fakeClaude('ok');
    process.env.SECRET_KEY_FOR_TEST_ONLY = 'nope';
    try {
      const env = { PATH: process.env.PATH ?? '', HOME: '/home/x', SECRET_KEY: 'server-key', S3_SECRET_KEY: 's3', LC_ALL: 'C' };
      const r = await defaultVerifyClaudeToken(fake.command, { env })('oauth-token', SECRET);
      expect(r).toEqual({ ok: true });
      const seen = fake.seen() as { argv: string[]; env: Record<string, string>; cwd: string };
      expect(seen.argv).toEqual(expect.arrayContaining(['-p', 'reply ok', '--model', 'haiku', '--max-turns', '1', '--output-format', 'json']));
      expectNoSecret(JSON.stringify(seen.argv));
      expect(seen.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(SECRET);
      expect(seen.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(seen.env.SECRET_KEY).toBeUndefined();
      expect(seen.env.S3_SECRET_KEY).toBeUndefined();
      expect(seen.env.SECRET_KEY_FOR_TEST_ONLY).toBeUndefined();
      expect(seen.env.LC_ALL).toBe('C');
      expect(seen.env.HOME).toBe('/home/x');
      const configDir = seen.env.CLAUDE_CONFIG_DIR!;
      expect(configDir).toBeTruthy();
      expect(existsSync(configDir)).toBe(false); // removed afterwards
    } finally { delete process.env.SECRET_KEY_FOR_TEST_ONLY; }
  });

  it('an API key goes in ANTHROPIC_API_KEY; a refused token gives the reason with the token redacted', async () => {
    const fake = fakeClaude('invalid');
    const r = await defaultVerifyClaudeToken(fake.command, { env: { PATH: process.env.PATH ?? '' } })('api-key', SECRET2);
    expect(r.ok).toBe(false);
    const reason = r.ok ? '' : r.reason;
    expect(reason).toContain('401');
    expectNoSecret(reason, SECRET2);
    const seen = fake.seen();
    expect(seen.env.ANTHROPIC_API_KEY).toBe(SECRET2);
    expect(seen.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it('a turn that does not answer in time is "timeout"', async () => {
    const fake = fakeClaude('hang');
    const r = await defaultVerifyClaudeToken(fake.command, { env: { PATH: process.env.PATH ?? '' }, timeoutMs: 500 })('oauth-token', SECRET);
    expect(r).toEqual({ ok: false, reason: 'timeout' });
  });

  it('a missing program is a reason, not a crash', async () => {
    const r = await defaultVerifyClaudeToken([join(dir, 'no-such-claude')], { env: { PATH: '' } })('oauth-token', SECRET);
    expect(r.ok).toBe(false);
  });
});

describe('claude account routes', () => {
  async function setup() {
    const acc = new Accounts(p, key, now);
    const wss = new Workspaces(p, dir, now);
    const ws = wss.create('Acme', 'u-admin').id;
    const mk = async (email: string, isAdmin = false) => {
      const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
      return (await acc.acceptInvite(token, { name: email, password: PW })).user;
    };
    await mk('root@x.test', true);
    const wa = await mk('wa@x.test');
    wss.setMember(ws, wa.id, 'admin', { isServerAdmin: true });
    const wm = await mk('wm@x.test');
    wss.setMember(ws, wm.id, 'member', { isServerAdmin: true });
    await mk('stranger@x.test');
    app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, now, logError: () => {}, claudeAccounts: { verify: fakeVerify } });
    const login = async (email: string, ip: string) =>
      String((await app!.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: ip })).headers['set-cookie']).split(';')[0]!;
    return { ws, login };
  }

  it('member and workspace admin cannot call /api/admin/claude-accounts (403); workspace admin reads /api/w/:id/claude-accounts', async () => {
    const { ws, login } = await setup();
    const root = await login('root@x.test', '10.7.0.1');
    const wa = await login('wa@x.test', '10.7.0.2');
    const wm = await login('wm@x.test', '10.7.0.3');
    const stranger = await login('stranger@x.test', '10.7.0.4');
    for (const cookie of [wa, wm]) {
      expect((await app!.inject({ method: 'GET', url: '/api/admin/claude-accounts', headers: { cookie } })).statusCode).toBe(403);
      expect((await app!.inject({ method: 'POST', url: '/api/admin/claude-accounts', payload: { label: 'A', kind: 'oauth-token', secret: SECRET }, headers: { cookie } })).statusCode).toBe(403);
      expect((await app!.inject({ method: 'PUT', url: `/api/admin/workspaces/${ws}/claude-accounts`, payload: { accountIds: [] }, headers: { cookie } })).statusCode).toBe(403);
    }
    expect(calls).toEqual([]);

    const added = await app!.inject({ method: 'POST', url: '/api/admin/claude-accounts', payload: { label: 'Team', kind: 'oauth-token', secret: SECRET }, headers: { cookie: root } });
    expect(added.statusCode).toBe(200);
    expectNoSecret(added.body);
    const id = added.json().id as string;
    for (const cookie of [wa, wm]) {
      expect((await app!.inject({ method: 'PATCH', url: `/api/admin/claude-accounts/${id}`, payload: { label: 'x' }, headers: { cookie } })).statusCode).toBe(403);
      expect((await app!.inject({ method: 'DELETE', url: `/api/admin/claude-accounts/${id}`, headers: { cookie } })).statusCode).toBe(403);
    }
    const assigned = await app!.inject({ method: 'PUT', url: `/api/admin/workspaces/${ws}/claude-accounts`, payload: { accountIds: [id] }, headers: { cookie: root } });
    expect(assigned.statusCode).toBe(200);

    const read = await app!.inject({ method: 'GET', url: `/api/w/${ws}/claude-accounts`, headers: { cookie: wa } });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual([{ id, label: 'Team', status: 'active', limitedUntil: null }]);
    expect((await app!.inject({ method: 'GET', url: `/api/w/${ws}/claude-accounts`, headers: { cookie: root } })).statusCode).toBe(200);
    expect((await app!.inject({ method: 'GET', url: `/api/w/${ws}/claude-accounts`, headers: { cookie: wm } })).statusCode).toBe(403);
    expect((await app!.inject({ method: 'GET', url: `/api/w/${ws}/claude-accounts`, headers: { cookie: stranger } })).statusCode).toBe(404);
  });

  it('server admin: add (422 on a bad token), list, rename, replace, delete; each change audited without the value', async () => {
    const { ws, login } = await setup();
    const root = await login('root@x.test', '10.7.1.1');
    const refused = await app!.inject({ method: 'POST', url: '/api/admin/claude-accounts', payload: { label: 'Bad', kind: 'api-key', secret: `${SECRET}bad` }, headers: { cookie: root } });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().code).toBe('claude-token-invalid');
    expectNoSecret(refused.body, `${SECRET}bad`);
    expect((await app!.inject({ method: 'POST', url: '/api/admin/claude-accounts', payload: { label: 'X', kind: 'nope', secret: SECRET }, headers: { cookie: root } })).statusCode).toBe(400);

    const id = (await app!.inject({ method: 'POST', url: '/api/admin/claude-accounts', payload: { label: 'Team', kind: 'oauth-token', secret: SECRET }, headers: { cookie: root } })).json().id as string;
    await app!.inject({ method: 'PUT', url: `/api/admin/workspaces/${ws}/claude-accounts`, payload: { accountIds: [id] }, headers: { cookie: root } });
    const list = await app!.inject({ method: 'GET', url: '/api/admin/claude-accounts', headers: { cookie: root } });
    expect(list.json()).toEqual([{ id, label: 'Team', kind: 'oauth-token', status: 'active', limitedUntil: null, lastError: null, lastUsedAt: null, running: 0, workspaceIds: [ws] }]);

    const badPatch = await app!.inject({ method: 'PATCH', url: `/api/admin/claude-accounts/${id}`, payload: { secret: `${SECRET2}bad` }, headers: { cookie: root } });
    expect(badPatch.statusCode).toBe(422);
    const patched = await app!.inject({ method: 'PATCH', url: `/api/admin/claude-accounts/${id}`, payload: { label: 'Renamed', secret: SECRET2 }, headers: { cookie: root } });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ label: 'Renamed', status: 'active' });
    expectNoSecret(patched.body, SECRET2);
    expect((await app!.inject({ method: 'PATCH', url: `/api/admin/claude-accounts/${id}`, payload: {}, headers: { cookie: root } })).statusCode).toBe(400);
    expect((await app!.inject({ method: 'PUT', url: `/api/admin/workspaces/${ws}/claude-accounts`, payload: { accountIds: ['nope'] }, headers: { cookie: root } })).statusCode).toBe(404);

    expect((await app!.inject({ method: 'DELETE', url: `/api/admin/claude-accounts/${id}`, headers: { cookie: root } })).statusCode).toBe(200);
    expect((await app!.inject({ method: 'DELETE', url: `/api/admin/claude-accounts/${id}`, headers: { cookie: root } })).statusCode).toBe(404);
    expect((await app!.inject({ method: 'GET', url: '/api/admin/claude-accounts', headers: { cookie: root } })).json()).toEqual([]);

    const actions = (p.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'claude.account.%' ORDER BY id").all() as { action: string }[]).map((r) => r.action);
    expect(actions).toEqual(['claude.account.added', 'claude.account.assigned', 'claude.account.changed', 'claude.account.removed']);
    expectNoSecret(auditText());
    expectNoSecret(auditText(), SECRET2);
  });

  it('no environment variable or file creates or changes an account: accounts exist only through the routes', async () => {
    const names = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_ACCOUNTS', 'MOTION_STUDIO_CLAUDE_ACCOUNTS', 'CLAUDE_ACCOUNT_TOKEN'];
    const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
    for (const n of names) process.env[n] = SECRET;
    try {
      mkdirSync(join(dir, 'claude-accounts', 'planted'), { recursive: true });
      writeFileSync(join(dir, 'claude-accounts', 'planted', 'token'), SECRET);
      writeFileSync(join(dir, 'claude-accounts.json'), JSON.stringify([{ label: 'Env', kind: 'oauth-token', secret: SECRET }]));
      const { login } = await setup();
      const root = await login('root@x.test', '10.7.2.1');
      expect((await app!.inject({ method: 'GET', url: '/api/admin/claude-accounts', headers: { cookie: root } })).json()).toEqual([]);
      expect(newAccounts().list()).toEqual([]);
      expect(calls).toEqual([]);
    } finally {
      for (const n of names) { if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n]; }
    }
  });
});
