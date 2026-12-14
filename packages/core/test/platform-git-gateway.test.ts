// @vitest-environment node
/**
 * Server phase 7, Task 3: the internal git over smart HTTP (`/git/<ws>/<slug>.git`), with the real `git` binary against a
 * platform listening on a port. Fetches come from the project's own repository; pushes land in a quarantine repository, in
 * `refs/incoming/<id>` only.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git } from '../src/git.ts';
import { hardenedGitEnv } from '../src/git-safety.ts';
import { t } from '../src/i18n.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { totpCode } from '../src/platform/crypto.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { GitGateway } from '../src/platform/git-gateway.ts';
import { PluginTokens } from '../src/platform/plugin-tokens.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

const exec = promisify(execFile);
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const REDIRECT = 'http://127.0.0.1:5123/callback';
const TOKEN_NAME = 'Claude Code (laptop)';

let dir: string;
let work: string;
let app: FastifyInstance;
let p: PlatformDb;
let acc: Accounts;
let wss: Workspaces;
let tokens: PluginTokens;
let base: string;
const git = new Git();

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-git-gw-'));
  work = mkdtempSync(join(tmpdir(), 'ms-git-gw-client-'));
  const key = randomBytes(32);
  p = openPlatformDb(dir);
  acc = new Accounts(p, key);
  wss = new Workspaces(p, dir);
  tokens = new PluginTokens(p, Date.now);
  const host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key,
    baseDeps: {
      git, runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
      sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
    },
  });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: () => {}, log: () => {} });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${addr.port}`;
});
afterEach(async () => {
  await app?.close();
  p.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

let n = 0;
async function pluginUser(name: string) {
  const email = `g${++n}@x.test`;
  const { token: invite } = acc.createInvite({ email, isAdmin: false, createdBy: null });
  const user = (await acc.acceptInvite(invite, { name, password: PW })).user;
  const { secret } = acc.beginTotp(user.id);
  acc.confirmTotp(user.id, totpCode(secret, Math.floor(Date.now() / 30_000)));
  const verifier = randomBytes(32).toString('base64url');
  const code = tokens.createCode({
    userId: user.id, codeChallenge: createHash('sha256').update(verifier).digest('base64url'), redirectUri: REDIRECT, clientName: TOKEN_NAME,
  });
  const out = tokens.exchange({ code, codeVerifier: verifier, redirectUri: REDIRECT });
  if (!out) throw new Error('no token');
  return { user, token: out.token };
}

/** A workspace with a member, a viewer and a project `acme` with a commit of its own. */
async function setup() {
  const member = await pluginUser('Mia');
  const viewer = await pluginUser('Vic');
  const ws = wss.create('A', member.user.id);
  wss.setMember(ws.id, member.user.id, 'member', { isServerAdmin: true });
  wss.setMember(ws.id, viewer.user.id, 'viewer', { isServerAdmin: true });
  const created = await app.inject({ method: 'POST', url: `/api/w/${ws.id}/projects`, payload: { name: 'Acme' }, headers: { authorization: `Bearer ${member.token}` } });
  expect(created.statusCode, created.body).toBeLessThan(300);
  const projectDir = join(dir, 'workspaces', ws.id, 'projects', 'acme');
  writeFileSync(join(projectDir, 'notes.md'), 'hello\n');
  await git.commitAll(projectDir, 'test: a commit of the project');
  const head = (await exec('git', ['rev-parse', 'HEAD'], { cwd: projectDir, env: hardenedGitEnv(projectDir) })).stdout.trim();
  return { ws, member, viewer, projectDir, head, url: `${base}/git/${ws.id}/acme.git` };
}

/** The client's git: no system or global config, no prompt, the token (if any) in an environment variable only. */
function clientEnv(token?: string, header = token ? `Authorization: Bearer ${token}` : undefined): NodeJS.ProcessEnv {
  return {
    ...hardenedGitEnv(),
    GIT_AUTHOR_NAME: 'Mia', GIT_AUTHOR_EMAIL: 'mia@x.test', GIT_COMMITTER_NAME: 'Mia', GIT_COMMITTER_EMAIL: 'mia@x.test',
    ...(header ? { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: header } : {}),
  };
}

/** Runs the client's git; never throws: the exit code and both streams. */
async function client(args: string[], env: NodeJS.ProcessEnv, cwd = work): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const r = await exec('git', args, { cwd, env, timeout: 30_000 });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

const auditRows = (action: string, ws: string) =>
  p.db.prepare('SELECT * FROM audit_log WHERE action = ? AND workspace_id = ? ORDER BY id').all(action, ws) as Array<Record<string, unknown>>;

/** Clones the project and commits a change in the clone; the clone's folder. */
async function cloneAndChange(url: string, token: string): Promise<string> {
  const clone = await client(['clone', '-q', url, 'acme'], clientEnv(token));
  expect(clone.code, clone.stderr).toBe(0);
  const cwd = join(work, 'acme');
  writeFileSync(join(cwd, 'notes.md'), 'changed locally\n');
  const commit = await client(['commit', '-q', '-am', 'local change'], clientEnv(), cwd);
  expect(commit.code, commit.stderr).toBe(0);
  return cwd;
}

describe('git clone and fetch', () => {
  it('a member clones the project and gets its HEAD commit; the fetch is audited as the plugin', async () => {
    const { ws, member, head, url } = await setup();
    const res = await client(['clone', '-q', url, 'acme'], clientEnv(member.token));
    expect(res.code, res.stderr).toBe(0);
    const got = await client(['rev-parse', 'HEAD'], clientEnv(), join(work, 'acme'));
    expect(got.stdout.trim()).toBe(head);
    const rows = auditRows('source.fetch', ws.id);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toMatchObject({ actor_type: 'plugin', actor_id: member.user.id, actor_label: `${member.user.email} · ${TOKEN_NAME}`, client: 'plugin', target: 'acme' });
  });

  it('HTTP Basic with the token as the password works', async () => {
    const { member, head, url } = await setup();
    const basic = `Authorization: Basic ${Buffer.from(`x:${member.token}`).toString('base64')}`;
    const res = await client(['clone', '-q', url, 'acme'], clientEnv(undefined, basic));
    expect(res.code, res.stderr).toBe(0);
    expect((await client(['rev-parse', 'HEAD'], clientEnv(), join(work, 'acme'))).stdout.trim()).toBe(head);
  });

  it('a revoked token: the clone fails without a prompt', async () => {
    const { member, url } = await setup();
    tokens.revoke(member.user.id, tokens.list(member.user.id)[0]!.id);
    const res = await client(['clone', '-q', url, 'acme'], clientEnv(member.token));
    expect(res.code).not.toBe(0);
    // And the server's answer is the git sign-in one: 401 with a challenge.
    const raw = await fetch(`${url}/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${member.token}` } });
    expect(raw.status).toBe(401);
    expect(raw.headers.get('www-authenticate')).toBe('Basic realm="Motion Studio"');
  });
});

describe('who may use git', () => {
  it('no token: 401 with WWW-Authenticate and the sign-in hint', async () => {
    const { url } = await setup();
    const res = await fetch(`${url}/info/refs?service=git-upload-pack`);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Basic realm="Motion Studio"');
    expect(await res.text()).toBe(`${t().platform.pluginGitSignIn}\n`);
  });

  it('a cookie session alone is not enough', async () => {
    const { member, url } = await setup();
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: member.user.email, password: PW }),
    });
    const cookie = String(login.headers.get('set-cookie')).split(';')[0]!;
    const res = await fetch(`${url}/info/refs?service=git-upload-pack`, { headers: { cookie } });
    expect(res.status).toBe(401);
  });

  it('a viewer\'s token: 403', async () => {
    const { viewer, url } = await setup();
    const res = await fetch(`${url}/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${viewer.token}` } });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('plugin-viewer');
    const clone = await client(['clone', '-q', url, 'acme'], clientEnv(viewer.token));
    expect(clone.code).not.toBe(0);
  });

  it('unknown workspace, project or service: 404', async () => {
    const { ws, member } = await setup();
    const auth = { authorization: `Bearer ${member.token}` };
    for (const url of [
      `${base}/git/${randomUUID()}/acme.git/info/refs?service=git-upload-pack`,
      `${base}/git/not-a-uuid/acme.git/info/refs?service=git-upload-pack`,
      `${base}/git/${ws.id}/nope.git/info/refs?service=git-upload-pack`,
      `${base}/git/${ws.id}/acme/info/refs?service=git-upload-pack`,
      `${base}/git/${ws.id}/acme.git/info/refs?service=git-upload-archive`,
      `${base}/git/${ws.id}/acme.git/HEAD`,
    ]) {
      const res = await fetch(url, { headers: auth });
      expect(res.status, url).toBe(404);
    }
  });
});

/** The `git http-backend` children of this process still running. */
async function backendChildren(): Promise<string[]> {
  const out = (await exec('ps', ['-A', '-o', 'ppid=,command='])).stdout;
  return out.split('\n').filter((l) => l.trim().split(/\s+/)[0] === String(process.pid) && l.includes('http-backend'));
}

describe('a POST that is not a git request', () => {
  it('answers 415 for any other content type, and leaves no git http-backend behind', async () => {
    const { member, url } = await setup();
    const auth = { authorization: `Bearer ${member.token}` };
    for (const service of ['git-upload-pack', 'git-receive-pack']) {
      for (const [type, body] of [['application/json', '{"a":1}'], ['text/plain', 'hello'], [undefined, undefined]] as const) {
        const res = await fetch(`${url}/${service}`, { method: 'POST', headers: { ...auth, ...(type ? { 'content-type': type } : {}) }, ...(body ? { body } : {}) });
        expect(res.status, `${service} ${type}`).toBe(415);
      }
      // The other service's content type is no better.
      const other = service === 'git-upload-pack' ? 'git-receive-pack' : 'git-upload-pack';
      const res = await fetch(`${url}/${service}`, { method: 'POST', headers: { ...auth, 'content-type': `application/x-${other}-request` }, body: '0000' });
      expect(res.status, `${service} as ${other}`).toBe(415);
    }
    await new Promise((r) => setTimeout(r, 200));
    expect(await backendChildren()).toEqual([]);
  });
});

describe('git push', () => {
  it('a push to refs/incoming/<id> lands in the quarantine repository only, and is audited', async () => {
    const { ws, member, projectDir, url } = await setup();
    const cwd = await cloneAndChange(url, member.token);
    const sha = (await client(['rev-parse', 'HEAD'], clientEnv(), cwd)).stdout.trim();
    const ref = `refs/incoming/${randomUUID()}`;
    const push = await client(['push', '-q', url, `HEAD:${ref}`], clientEnv(member.token), cwd);
    expect(push.code, push.stderr).toBe(0);

    const incoming = new GitGateway(dir, () => {}).incomingDir(ws.id, 'acme');
    expect(incoming).toBe(join(dir, 'plugin-git', ws.id, 'acme.git'));
    await expect(exec('git', ['--git-dir', incoming, 'cat-file', '-e', sha], { env: hardenedGitEnv() })).resolves.toBeDefined();
    const own = await exec('git', ['for-each-ref', 'refs/incoming/'], { cwd: projectDir, env: hardenedGitEnv(projectDir) });
    expect(own.stdout.trim()).toBe('');

    const rows = auditRows('source.upload', ws.id);
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ actor_type: 'plugin', actor_id: member.user.id, client: 'plugin', target: 'acme' });
  });

  it('a push to a branch is refused by the hook', async () => {
    const { member, url } = await setup();
    const cwd = await cloneAndChange(url, member.token);
    const push = await client(['push', url, 'HEAD:refs/heads/main'], clientEnv(member.token), cwd);
    expect(push.code).not.toBe(0);
    expect(push.stderr).toContain('refs/incoming/<id> only');
  });

  it('only refs/incoming/<uuid v4> can be pushed', async () => {
    const { member, url } = await setup();
    const cwd = await cloneAndChange(url, member.token);
    for (const ref of ['refs/incoming/a/b', 'refs/incoming/not-a-uuid', `refs/incoming/${randomUUID().toUpperCase()}`, `refs/incoming/${randomUUID()}/x`]) {
      const push = await client(['push', url, `HEAD:${ref}`], clientEnv(member.token), cwd);
      expect(push.code, ref).not.toBe(0);
      expect(push.stderr, ref).toContain('refs/incoming/<id> only');
    }
  });

  it('the same incoming ref cannot be pushed twice', async () => {
    const { member, url } = await setup();
    const cwd = await cloneAndChange(url, member.token);
    const ref = `refs/incoming/${randomUUID()}`;
    expect((await client(['push', '-q', url, `HEAD:${ref}`], clientEnv(member.token), cwd)).code).toBe(0);
    writeFileSync(join(cwd, 'notes.md'), 'again\n');
    await client(['commit', '-q', '-am', 'again'], clientEnv(), cwd);
    const again = await client(['push', '-f', url, `HEAD:${ref}`], clientEnv(member.token), cwd);
    expect(again.code).not.toBe(0);
    expect(again.stderr).toContain('already exists');
  });

  it('deleteIncoming removes a pushed ref and ignores a missing one', async () => {
    const { ws, member, url } = await setup();
    const cwd = await cloneAndChange(url, member.token);
    const ref = `refs/incoming/${randomUUID()}`;
    expect((await client(['push', '-q', url, `HEAD:${ref}`], clientEnv(member.token), cwd)).code).toBe(0);
    const gw = new GitGateway(dir, () => {});
    await gw.deleteIncoming(ws.id, 'acme', ref);
    const left = await exec('git', ['--git-dir', gw.incomingDir(ws.id, 'acme'), 'for-each-ref', 'refs/incoming/'], { env: hardenedGitEnv() });
    expect(left.stdout.trim()).toBe('');
    await expect(gw.deleteIncoming(ws.id, 'acme', ref)).resolves.toBeUndefined();
    await expect(gw.deleteIncoming(ws.id, 'other', `refs/incoming/${randomUUID()}`)).resolves.toBeUndefined();
  });
});
