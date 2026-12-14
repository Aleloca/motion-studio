// @vitest-environment node
/**
 * Server phase 7, Task 4: a sync through the platform, after a real `git push` of the plugin's token to the quarantine
 * repository (Task 3): the person's locks are checked (someone else's: 423), the versioned creative's lock is released after
 * a successful sync, and the sync is audited as the plugin (`source.sync`).
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlatformActor } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { Git } from '../src/git.ts';
import { hardenedGitEnv } from '../src/git-safety.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { totpCode } from '../src/platform/crypto.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { PluginTokens } from '../src/platform/plugin-tokens.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

const exec = promisify(execFile);
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const REDIRECT = 'http://127.0.0.1:5123/callback';
const TOKEN_NAME = 'Claude Code (laptop)';
const FORMAT = 'instagram-post-1x1';

let dir: string;
let work: string;
let app: FastifyInstance;
let host: WorkspaceHost;
let p: PlatformDb;
let acc: Accounts;
let wss: Workspaces;
let tokens: PluginTokens;
let base: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-plugin-sync-'));
  work = mkdtempSync(join(tmpdir(), 'ms-plugin-sync-client-'));
  const key = randomBytes(32);
  p = openPlatformDb(dir);
  acc = new Accounts(p, key);
  wss = new Workspaces(p, dir);
  tokens = new PluginTokens(p, Date.now);
  host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key,
    baseDeps: {
      git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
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
  const email = `s${++n}@x.test`;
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

/** A workspace with two members (Mia pushes, Bob is a colleague), a project `acme` and a creative with no version yet. */
async function setup() {
  const mia = await pluginUser('Mia');
  const bob = await pluginUser('Bob');
  const ws = wss.create('A', mia.user.id);
  wss.setMember(ws.id, mia.user.id, 'member', { isServerAdmin: true });
  wss.setMember(ws.id, bob.user.id, 'member', { isServerAdmin: true });
  const call = (method: 'GET' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url: `/api/w/${ws.id}${url}`, ...(payload ? { payload } : {}), headers: { authorization: `Bearer ${mia.token}` } });
  expect((await call('POST', '/projects', { name: 'Acme' })).statusCode).toBeLessThan(300);
  const created = await call('POST', '/projects/acme/creatives', {
    title: 'Promo', generate: false, brief: { goal: 'g', message: '', formats: [FORMAT], durationSec: 4, assets: [], notes: '' },
  });
  expect(created.statusCode, created.body).toBeLessThan(300);
  const slug = (created.json() as { slug: string }).slug;
  const projectDir = join(dir, 'workspaces', ws.id, 'projects', 'acme');
  const actor = (u: { user: { id: string; email: string } }): PlatformActor => ({ userId: u.user.id, label: u.user.email, role: 'member' });
  return { ws, mia, bob, slug, projectDir, call, actor, url: `${base}/git/${ws.id}/acme.git` };
}

function clientEnv(token?: string): NodeJS.ProcessEnv {
  return {
    ...hardenedGitEnv(),
    GIT_AUTHOR_NAME: 'Mia', GIT_AUTHOR_EMAIL: 'mia@x.test', GIT_COMMITTER_NAME: 'Mia', GIT_COMMITTER_EMAIL: 'mia@x.test',
    ...(token ? { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}` } : {}),
  };
}

/** The plugin's push: clone over HTTP, write v1's composition, commit, push to `refs/incoming/<uuid>`. */
async function pushVersion(url: string, token: string, slug: string): Promise<{ base: string; commit: string; ref: string }> {
  const cwd = join(work, randomUUID());
  await exec('git', ['clone', '-q', url, cwd], { env: clientEnv(token) });
  const file = join(cwd, 'creatives', slug, 'outputs', 'v1', 'compositions', FORMAT, 'composition.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({
    $schema: 'motion-studio/composition@1', width: 1080, height: 1080, fps: 30, duration: 4, background: '#101010', fonts: [], scenes: [],
    tracks: [{ id: 'visual', kind: 'visual', clips: [{ id: 'bg', type: 'shape', start: 0, duration: 4, props: { x: 0, y: 0, width: 1080, height: 1080, fill: '#2060c0' } }] }],
  }, null, 2));
  const run = (args: string[], env = clientEnv()) => exec('git', args, { cwd, env });
  await run(['add', '-A', '-f']);
  await run(['commit', '-q', '-m', 'v1 from Claude Code']);
  const ref = `refs/incoming/${randomUUID()}`;
  await run(['push', '-q', 'origin', `HEAD:${ref}`], clientEnv(token));
  return { base: (await run(['rev-parse', 'HEAD~1'])).stdout.trim(), commit: (await run(['rev-parse', 'HEAD'])).stdout.trim(), ref };
}

const auditRows = (action: string, ws: string) =>
  p.db.prepare('SELECT * FROM audit_log WHERE action = ? AND workspace_id = ? ORDER BY id').all(action, ws) as Array<Record<string, unknown>>;

describe('sync through the platform', { timeout: 60_000 }, () => {
  it('a creative locked by someone else: 423 locked with the lock held, nothing written', async () => {
    const { ws, mia, bob, slug, projectDir, call, actor, url } = await setup();
    host.locks.acquire(ws.id, 'acme', slug, actor(bob));
    const pushed = await pushVersion(url, mia.token, slug);
    const r = await call('POST', '/projects/acme/sync', { ...pushed, message: 'v1' });
    expect(r.statusCode, r.body).toBe(423);
    expect(r.json().code).toBe('locked');
    // The lock held rides along: the plugin names its holder and creative.
    expect(r.json().lock).toMatchObject({ scope: slug, holder: { userId: bob.user.id } });
    expect(await new CreativeStore(projectDir).readVersions(slug)).toEqual([]);
    expect(host.locks.list(ws.id).find((l) => l.scope === slug)?.holder.userId).toBe(bob.user.id);
  });

  it('a successful sync makes the version, releases the person\'s lock, and is audited as the plugin with its versions', async () => {
    const { ws, mia, slug, projectDir, call, actor, url } = await setup();
    host.locks.acquire(ws.id, 'acme', slug, actor(mia));
    const pushed = await pushVersion(url, mia.token, slug);
    const r = await call('POST', '/projects/acme/sync', { ...pushed, message: 'first cut' });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().versions).toEqual([{ creative: slug, version: 1 }]);
    const v1 = (await new CreativeStore(projectDir).readVersions(slug))[0]!;
    expect(v1).toMatchObject({ n: 1, origin: 'local', author: 'Mia', request: 'first cut' });
    expect((await exec('git', ['log', '-1', '--format=%an <%ae>'], { cwd: projectDir, env: hardenedGitEnv(projectDir) })).stdout.trim()).toBe(`Mia <${mia.user.email}>`);
    expect(host.locks.list(ws.id).find((l) => l.scope === slug)).toBeUndefined();
    const rows = auditRows('source.sync', ws.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_type: 'plugin', actor_id: mia.user.id, client: 'plugin', target: 'acme' });
    expect(JSON.parse(String(rows[0]!.details_json))).toEqual({
      changed: [`creatives/${slug}/outputs/v1/compositions/${FORMAT}/composition.json`], versions: [{ creative: slug, version: 1 }],
    });
    // The pushed ref is gone from the quarantine repository.
    const gone = await exec('git', ['--git-dir', join(dir, 'plugin-git', ws.id, 'acme.git'), 'rev-parse', '--verify', '--quiet', pushed.ref], { env: hardenedGitEnv() }).then(() => false, () => true);
    expect(gone).toBe(true);
  });

  it('a dry run takes no lock: a free creative stays free; someone else\'s lock is still 423', async () => {
    const { ws, mia, bob, slug, call, actor, url } = await setup();
    const pushed = await pushVersion(url, mia.token, slug);
    const r = await call('POST', '/projects/acme/sync', { ...pushed, message: 'check', dryRun: true });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().versions).toEqual([{ creative: slug, version: 1 }]);
    expect(host.locks.list(ws.id).find((l) => l.scope === slug)).toBeUndefined();
    host.locks.acquire(ws.id, 'acme', slug, actor(bob));
    const again = await pushVersion(url, mia.token, slug);
    const locked = await call('POST', '/projects/acme/sync', { ...again, message: 'check', dryRun: true });
    expect(locked.statusCode, locked.body).toBe(423);
    expect(locked.json().code).toBe('locked');
    expect(host.locks.list(ws.id).find((l) => l.scope === slug)?.holder.userId).toBe(bob.user.id);
  });
});
