// @vitest-environment node
/**
 * Server phase 7, Task 9: the plugin's tools against a real platform (`@motion-studio/core`), real git over HTTP and a
 * member token issued through PluginTokens (TOTP on). The tool handlers are called directly.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeRunner } from '../../core/src/agent/claude-code-runner.ts';
import { CreativeStore } from '../../core/src/creatives/creative-store.ts';
import { Git } from '../../core/src/git.ts';
import { hardenedGitEnv } from '../../core/src/git-safety.ts';
import { setLocale } from '../../core/src/i18n.ts';
import { Accounts } from '../../core/src/platform/accounts.ts';
import { buildPlatformApp } from '../../core/src/platform/app.ts';
import { LOCK_EXPIRY_MS } from '../../core/src/platform/creative-locks.ts';
import { totpCode } from '../../core/src/platform/crypto.ts';
import { openPlatformDb, type PlatformDb } from '../../core/src/platform/db.ts';
import { PluginTokens } from '../../core/src/platform/plugin-tokens.ts';
import { WorkspaceHost } from '../../core/src/platform/workspace-host.ts';
import { Workspaces } from '../../core/src/platform/workspaces.ts';
import { SIGNED_OUT_MESSAGE } from '../src/client.ts';
import type { RegisterTool } from '../src/index.ts';
import { existingKeeper, stopAllKeepers } from '../src/lock-keeper.ts';
import { registerLockTools } from '../src/tools/locks.ts';
import { BEHIND_TEXT, PUSHED_TEXT, registerProjectTools } from '../src/tools/projects.ts';
import { READY_TEXT, registerWorkTools } from '../src/tools/work.ts';

const exec = promisify(execFile);
const FAKE = fileURLToPath(new URL('../../core/test/fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const REDIRECT = 'http://127.0.0.1:5123/callback';
const FORMAT = 'instagram-post-1x1';

type Handler = (args: Record<string, unknown>) => Promise<string>;
const tools = new Map<string, Handler>();
const register: RegisterTool = (name, _schema, handler) => void tools.set(name, handler as unknown as Handler);
registerProjectTools(register);
registerLockTools(register);
registerWorkTools(register);
const tool = (name: string, args: Record<string, unknown> = {}) => tools.get(name)!(args);

let dir: string;
let work: string;
let app: Awaited<ReturnType<typeof buildPlatformApp>>;
let host: WorkspaceHost;
let p: PlatformDb;
let acc: Accounts;
let wss: Workspaces;
let tokens: PluginTokens;
let base: string;
let skew = 0;
let requests = 0;
const now = () => Date.now() + skew;
const saved = { server: process.env.MOTION_STUDIO_SERVER, token: process.env.MOTION_STUDIO_TOKEN, askpass: process.env.GIT_ASKPASS };

beforeEach(async () => {
  setLocale('en');
  skew = 0;
  requests = 0;
  dir = mkdtempSync(join(tmpdir(), 'ms-e2e-sync-'));
  work = mkdtempSync(join(tmpdir(), 'ms-e2e-sync-local-'));
  const key = randomBytes(32);
  p = openPlatformDb(dir);
  acc = new Accounts(p, key);
  wss = new Workspaces(p, dir);
  tokens = new PluginTokens(p, now);
  host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key, now,
    baseDeps: {
      git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
      sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
    },
  });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, now, logError: () => {}, log: () => {} });
  app.addHook('onRequest', async () => { requests++; });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${addr.port}`;
});
afterEach(async () => {
  stopAllKeepers();
  for (const [k, v] of [['MOTION_STUDIO_SERVER', saved.server], ['MOTION_STUDIO_TOKEN', saved.token], ['GIT_ASKPASS', saved.askpass]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await app?.close();
  p.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

let n = 0;
async function pluginUser(name: string) {
  const email = `e${++n}@x.test`;
  const { token: invite } = acc.createInvite({ email, isAdmin: false, createdBy: null });
  const user = (await acc.acceptInvite(invite, { name, password: PW })).user;
  const { secret } = acc.beginTotp(user.id);
  acc.confirmTotp(user.id, totpCode(secret, Math.floor(Date.now() / 30_000)));
  const verifier = randomBytes(32).toString('base64url');
  const code = tokens.createCode({
    userId: user.id, codeChallenge: createHash('sha256').update(verifier).digest('base64url'), redirectUri: REDIRECT, clientName: 'Claude Code (laptop)',
  });
  const out = tokens.exchange({ code, codeVerifier: verifier, redirectUri: REDIRECT });
  if (!out) throw new Error('no token');
  return { user, token: out.token };
}

const composition = (fill: string) => JSON.stringify({
  $schema: 'motion-studio/composition@1', width: 1080, height: 1080, fps: 30, duration: 4, background: '#101010', fonts: [], scenes: [],
  tracks: [{ id: 'visual', kind: 'visual', clips: [{ id: 'bg', type: 'shape', start: 0, duration: 4, props: { x: 0, y: 0, width: 1080, height: 1080, fill } }] }],
}, null, 2);

function write(root: string, rel: string, text: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

/** Every file under `root` (the plugin's private `.motion-studio/` aside) with its bytes' hash. */
function snapshotFiles(root: string, rel = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const name = rel ? `${rel}/${e.name}` : e.name;
    if (name === '.motion-studio') continue;
    if (e.isDirectory()) Object.assign(out, snapshotFiles(root, name));
    else out[name] = createHash('sha256').update(readFileSync(join(root, name))).digest('hex');
  }
  return out;
}

/**
 * A workspace with Mia (pushes, from Claude Code) and Bob (a colleague), a project `acme` and a creative whose v1 Mia pushed
 * from a first clone.
 */
async function setup() {
  const mia = await pluginUser('Mia');
  const bob = await pluginUser('Bob');
  const ws = wss.create('Studio', mia.user.id);
  wss.setMember(ws.id, mia.user.id, 'member', { isServerAdmin: true });
  wss.setMember(ws.id, bob.user.id, 'member', { isServerAdmin: true });
  const as = (token: string) => (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url: `/api/w/${ws.id}${url}`, ...(payload ? { payload } : {}), headers: { authorization: `Bearer ${token}` } });
  const call = as(mia.token);
  expect((await call('POST', '/projects', { name: 'Acme' })).statusCode).toBeLessThan(300);
  const created = await call('POST', '/projects/acme/creatives', {
    title: 'Promo', generate: false, brief: { goal: 'g', message: '', formats: [FORMAT], durationSec: 4, assets: [], notes: '' },
  });
  expect(created.statusCode, created.body).toBeLessThan(300);
  const slug = (created.json() as { slug: string }).slug;
  const projectDir = join(dir, 'workspaces', ws.id, 'projects', 'acme');
  process.env.MOTION_STUDIO_SERVER = base;
  process.env.MOTION_STUDIO_TOKEN = mia.token;

  const seed = join(work, 'seed');
  // The new creative is not in the server's git yet (nothing committed it): the seed writes its v1 all the same.
  await tool('clone_project', { workspace: 'Studio', project: 'acme', dir: seed });
  write(seed, `creatives/${slug}/outputs/v1/compositions/${FORMAT}/composition.json`, composition('#2060c0'));
  expect(await tool('push', { message: 'first cut', project_dir: seed })).toContain(`- ${slug}: v1`);
  const store = new CreativeStore(projectDir);
  return { ws, mia, bob, slug, projectDir, store, bobCall: as(bob.token) };
}

const compPath = (slug: string, v: number) => `creatives/${slug}/outputs/v${v}/compositions/${FORMAT}/composition.json`;
const serverTracked = async (projectDir: string) =>
  (await exec('git', ['ls-files', '-z'], { cwd: projectDir, env: hardenedGitEnv(projectDir) })).stdout.split('\0').filter(Boolean);

describe('the plugin against a real server', { timeout: 120_000 }, () => {
  it('clone, push a v2: a local version on the server, and the folder equals the server\'s HEAD', async () => {
    const { slug, projectDir, store } = await setup();
    const local = join(work, 'mine');
    const cloned = await tool('clone_project', { workspace: 'Studio', project: 'acme', dir: local });
    expect(cloned).toContain(`- ${slug}: v1`);
    // outputs/ is gitignored: the latest compositions came from compositions.zip.
    expect(existsSync(join(local, compPath(slug, 1)))).toBe(true);
    expect(JSON.parse(readFileSync(join(local, '.motion-studio.json'), 'utf8'))).toMatchObject({ server: base, project: 'acme' });

    write(local, compPath(slug, 2), composition('#c02060'));
    const pushed = await tool('push', { message: 'warmer colour', project_dir: local });
    expect(pushed).toContain(`- ${slug}: v2`);
    expect(pushed).toContain(PUSHED_TEXT);
    expect((await store.readVersions(slug)).at(-1)).toMatchObject({ n: 2, origin: 'local', author: 'Mia', request: 'warmer colour' });

    // Every file of the server's HEAD is byte-identical locally, the compositions are the server's, and v1 is gone locally.
    for (const f of await serverTracked(projectDir)) expect(readFileSync(join(local, f)), f).toEqual(readFileSync(join(projectDir, f)));
    expect(readFileSync(join(local, compPath(slug, 2)))).toEqual(readFileSync(join(projectDir, compPath(slug, 2))));
    expect(existsSync(join(local, `creatives/${slug}/outputs/v1`))).toBe(false);
    expect(await tool('status', { project_dir: local })).toContain('No changes since the last sync.');
    expect(await tool('push', { message: 'again', project_dir: local })).toContain('Nothing to send');
  });

  it('the server moved on: push says so and leaves the folder as it was; pull, then push again, succeeds', async () => {
    const { slug, projectDir, store } = await setup();
    const local = join(work, 'mine');
    await tool('clone_project', { workspace: 'Studio', project: 'acme', dir: local });
    write(local, compPath(slug, 2), composition('#c02060'));
    writeFileSync(join(projectDir, 'other.md'), 'a colleague\n');
    await new Git().commitAll(projectDir, 'a colleague');

    const before = snapshotFiles(local);
    await expect(tool('push', { message: 'warmer', project_dir: local })).rejects.toThrow(BEHIND_TEXT);
    expect(snapshotFiles(local)).toEqual(before);
    expect(await store.readVersions(slug)).toHaveLength(1);

    const pulled = await tool('pull', { project_dir: local });
    expect(pulled).toContain('- other.md');
    expect(readFileSync(join(local, 'other.md'), 'utf8')).toBe('a colleague\n');
    // The draft is still there, as written.
    expect(readFileSync(join(local, compPath(slug, 2)), 'utf8')).toBe(composition('#c02060'));
    expect(await tool('push', { message: 'warmer', project_dir: local })).toContain(`- ${slug}: v2`);
    expect(await store.readVersions(slug)).toHaveLength(2);
  });

  it('an invalid composition: push lists the problems, and the server has no new version', async () => {
    const { slug, store } = await setup();
    const local = join(work, 'mine');
    await tool('clone_project', { workspace: 'Studio', project: 'acme', dir: local });
    write(local, compPath(slug, 2), JSON.stringify({ $schema: 'motion-studio/composition@1', width: 'wide' }));
    write(local, '.studio/notes.md', 'mine');
    const before = snapshotFiles(local);
    const err = await tool('push', { message: 'broken', project_dir: local }).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/^The server refused the push \(\d+ problem\(s\)\)/);
    const problems = err!.message.split('\n').slice(1);
    expect(problems.length).toBeGreaterThanOrEqual(2);
    for (const line of problems) expect(line).toMatch(/^- /);
    expect(problems.some((l) => l.includes('.studio/notes.md'))).toBe(true);
    expect(await store.readVersions(slug)).toHaveLength(1);
    expect(snapshotFiles(local)).toEqual(before);
  });

  it('validate: the server\'s dry run makes no version and leaves no pushed ref; its problems are listed; a clean draft is ready', async () => {
    const { ws, slug, store } = await setup();
    const local = join(work, 'mine');
    await tool('clone_project', { workspace: 'Studio', project: 'acme', dir: local });
    const incoming = async () => (await exec('git', ['--git-dir', join(dir, 'plugin-git', ws.id, 'acme.git'), 'for-each-ref', 'refs/incoming/'], { env: hardenedGitEnv() })).stdout.trim();

    write(local, compPath(slug, 2), composition('#c02060'));
    write(local, '.studio/notes.md', 'mine');
    const refused = await tool('validate', { project_dir: local });
    expect(refused).toContain('Not ready: the server found');
    expect(refused).toMatch(/^- .*\.studio\/notes\.md/m);
    expect(await incoming()).toBe('');

    rmSync(join(local, '.studio/notes.md'));
    const ready = await tool('validate', { project_dir: local });
    expect(ready).toContain(`it would make ${slug} v2`);
    expect(ready).toContain(READY_TEXT);
    expect(await incoming()).toBe('');
    expect(await store.readVersions(slug)).toHaveLength(1);
    expect(await tool('push', { message: 'after the check', project_dir: local })).toContain(`- ${slug}: v2`);
  });

  it('a pull that conflicts: push is refused locally, with no network call, until the markers are gone', async () => {
    const { slug, projectDir } = await setup();
    const local = join(work, 'mine');
    await tool('clone_project', { workspace: 'Studio', project: 'acme', dir: local });
    const notes = `creatives/${slug}/work/notes.md`;
    write(projectDir, notes, 'from the server\n');
    await new Git().commitAll(projectDir, 'server notes');
    write(local, notes, 'from my computer\n');

    const pulled = await tool('pull', { project_dir: local });
    expect(pulled).toContain(`resolve the conflict markers in: ${notes}, then push.`);
    expect(readFileSync(join(local, notes), 'utf8')).toMatch(/^<<<<<<< /m);
    expect(await tool('status', { project_dir: local })).toContain(`Unresolved conflicts: resolve the conflict markers in: ${notes}`);

    const seen = requests;
    await expect(tool('push', { message: 'both', project_dir: local })).rejects.toThrow(`resolve the conflict markers (<<<<<<< / >>>>>>> lines) in: ${notes}`);
    expect(requests).toBe(seen);

    writeFileSync(join(local, notes), 'from both\n');
    expect(await tool('push', { message: 'both', project_dir: local })).toContain('Pushed');
    expect(readFileSync(join(projectDir, notes), 'utf8')).toBe('from both\n');
  });

  it('a clean pull after a conflicting one keeps the conflict: push is still refused until the markers are gone', async () => {
    const { slug, projectDir } = await setup();
    const local = join(work, 'mine');
    await tool('clone_project', { workspace: 'Studio', project: 'acme', dir: local });
    const notes = `creatives/${slug}/work/notes.md`;
    write(projectDir, notes, 'from the server\n');
    await new Git().commitAll(projectDir, 'server notes');
    write(local, notes, 'from my computer\n');
    expect(await tool('pull', { project_dir: local })).toContain(`resolve the conflict markers in: ${notes}`);

    writeFileSync(join(projectDir, 'other.md'), 'a colleague\n');
    await new Git().commitAll(projectDir, 'a colleague');
    expect(await tool('pull', { project_dir: local })).toContain('- other.md');
    const seen = requests;
    await expect(tool('push', { message: 'both', project_dir: local })).rejects.toThrow(`resolve the conflict markers (<<<<<<< / >>>>>>> lines) in: ${notes}`);
    expect(requests).toBe(seen);
  });

  it('a push refused by someone else\'s lock names the holder and the creative', async () => {
    const { slug, bobCall } = await setup();
    const local = join(work, 'mine');
    await tool('clone_project', { workspace: 'Studio', project: 'acme', dir: local });
    expect((await bobCall('POST', '/locks', { project: 'acme', scope: slug })).statusCode).toBe(200);
    write(local, compPath(slug, 2), composition('#c02060'));
    await expect(tool('push', { message: 'warmer', project_dir: local })).rejects.toThrow(`Bob holds the lock on ${slug}: ask them in the app, or wait. Nothing was changed`);
  });

  it('a member made a viewer: git\'s 403 is said in words, never as git\'s raw error', async () => {
    const { ws, mia } = await setup();
    const local = join(work, 'mine');
    await tool('clone_project', { workspace: 'Studio', project: 'acme', dir: local });
    wss.setMember(ws.id, mia.user.id, 'viewer', { isServerAdmin: true });
    await expect(tool('pull', { project_dir: local })).rejects.toThrow('read-only members (viewers) cannot work on this workspace from Claude Code');
  });

  it('a binary conflict: push is refused until resolve keeps the file as it is, then push sends it', async () => {
    const { slug, projectDir } = await setup();
    const bin = `creatives/${slug}/work/frame.bin`;
    writeFileSync(join(projectDir, bin), Buffer.from([0, 1, 2]));
    await new Git().commitAll(projectDir, 'a frame');
    const local = join(work, 'mine');
    await tool('clone_project', { workspace: 'Studio', project: 'acme', dir: local });
    writeFileSync(join(projectDir, bin), Buffer.from([0, 9, 9]));
    await new Git().commitAll(projectDir, 'their frame');
    writeFileSync(join(local, bin), Buffer.from([0, 7, 7, 7]));

    const pulled = await tool('pull', { project_dir: local });
    expect(pulled).toContain(`Conflicts git could not mark (a binary file, or changed on one side and deleted on the other): ${bin}.`);
    expect(pulled).toContain('resolve tool');
    const kept = readFileSync(join(local, bin));
    await expect(tool('push', { message: 'my frame', project_dir: local })).rejects.toThrow(`Push refused: resolve the conflict markers (<<<<<<< / >>>>>>> lines) in: ${bin}`);
    expect(await tool('resolve', { files: [bin], project_dir: local })).toContain('No conflicts left: you can push.');
    expect(await tool('push', { message: 'my frame', project_dir: local })).toContain('Pushed');
    expect(readFileSync(join(projectDir, bin))).toEqual(kept);
  });

  it('a revoked token: pull says to sign in again, never a git prompt', async () => {
    const { mia } = await setup();
    const local = join(work, 'mine');
    await tool('clone_project', { workspace: 'Studio', project: 'acme', dir: local });
    // An askpass helper in the environment (as an editor sets one) must never run.
    const marker = join(work, 'askpass-ran');
    const askpass = join(work, 'askpass.sh');
    writeFileSync(askpass, `#!/bin/sh\ntouch '${marker}'\necho x\n`);
    chmodSync(askpass, 0o755);
    process.env.GIT_ASKPASS = askpass;
    expect(tokens.revokeAllOf(mia.user.id)).toBeGreaterThan(0);
    await expect(tool('pull', { project_dir: local })).rejects.toThrow(SIGNED_OUT_MESSAGE);
    await expect(tool('push', { message: 'x', project_dir: local })).resolves.toContain('Nothing to send');
    write(local, 'creatives/x/work/a.md', 'x');
    await expect(tool('push', { message: 'x', project_dir: local })).rejects.toThrow(SIGNED_OUT_MESSAGE);
    expect(existsSync(marker)).toBe(false);
  });

  it('locks: someone else\'s is named; a closed session\'s lock expires after 2 min and a colleague takes it', async () => {
    const { slug, bobCall } = await setup();
    const local = join(work, 'mine');
    await tool('clone_project', { workspace: 'Studio', project: 'acme', dir: local });

    expect((await bobCall('POST', '/locks', { project: 'acme', scope: slug })).statusCode).toBe(200);
    expect(await tool('lock', { creative: slug, project_dir: local })).toBe(`Bob is editing ${slug} and holds its lock: ask them in the app, or wait.`);
    expect((await bobCall('DELETE', '/locks', { project: 'acme', scope: slug })).statusCode).toBe(200);

    expect(await tool('lock', { creative: slug, project_dir: local })).toContain(`You hold the lock on ${slug}`);
    expect(await tool('status', { project_dir: local })).toContain(`Locks held by this session: ${slug}.`);
    expect((await bobCall('POST', '/locks', { project: 'acme', scope: slug })).statusCode).toBe(423);

    // The session closes: no more heartbeats, nothing released.
    existingKeeper(local)!.stop();
    skew += LOCK_EXPIRY_MS + 1_000;
    const taken = await bobCall('POST', '/locks', { project: 'acme', scope: slug });
    expect(taken.statusCode, taken.body).toBe(200);
    expect(taken.json().holder.name).toBe('Bob');
  });

  it('a new sign-in after a revoked token: the folder\'s locks use it at once (no restart)', async () => {
    const { mia, slug, bobCall } = await setup();
    const local = join(work, 'mine');
    await tool('clone_project', { workspace: 'Studio', project: 'acme', dir: local });
    expect(await tool('lock', { creative: slug, project_dir: local })).toContain(`You hold the lock on ${slug}`);
    tokens.revokeAllOf(mia.user.id);
    await expect(tool('unlock', { creative: slug, project_dir: local })).rejects.toThrow(SIGNED_OUT_MESSAGE);
    // login again: a new token for Mia.
    const verifier = randomBytes(32).toString('base64url');
    const code = tokens.createCode({
      userId: mia.user.id, codeChallenge: createHash('sha256').update(verifier).digest('base64url'), redirectUri: REDIRECT, clientName: 'Claude Code (laptop)',
    });
    process.env.MOTION_STUDIO_TOKEN = tokens.exchange({ code, codeVerifier: verifier, redirectUri: REDIRECT })!.token;
    expect(await tool('lock', { creative: `${slug}`, project_dir: local })).toContain(`You hold the lock on ${slug}`);
    expect(await tool('unlock', { creative: slug, project_dir: local })).toContain('Released');
    expect((await bobCall('POST', '/locks', { project: 'acme', scope: slug })).statusCode).toBe(200);
  });

  it('import_project uploads a local-app folder (secrets and .motion-studio/ left out) as a new project, a copy when the name is taken', async () => {
    const { projectDir } = await setup();
    const local = join(work, 'desktop-project');
    mkdirSync(local, { recursive: true });
    write(local, 'project.json', readFileSync(join(projectDir, 'project.json'), 'utf8'));
    write(local, 'brand/guidelines.md', 'ours\n');
    write(local, '.env', 'SECRET=1\n');
    write(local, 'node_modules/x/index.js', 'x');
    write(local, '.motion-studio/private.txt', 'p');
    await exec('git', ['init', '-q', '--initial-branch=main', local]);
    await exec('git', ['add', 'project.json', 'brand'], { cwd: local });
    await exec('git', ['-c', 'user.name=Mia', '-c', 'user.email=m@x.test', 'commit', '-q', '-m', 'local'], { cwd: local });
    const out = await tool('import_project', { workspace: 'Studio', dir: local });
    expect(out).toMatch(/as project acme-2\./);
    expect(out).toContain('came in as a copy');
    const imported = join(dirname(projectDir), 'acme-2');
    expect(readFileSync(join(imported, 'brand/guidelines.md'), 'utf8')).toBe('ours\n');
    expect(existsSync(join(imported, '.env'))).toBe(false);
    expect(existsSync(join(imported, 'node_modules'))).toBe(false);
    expect(existsSync(join(imported, '.motion-studio'))).toBe(false);
    expect(statSync(join(imported, '.git')).isDirectory()).toBe(true);
  });
});
