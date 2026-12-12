// @vitest-environment node
/**
 * Server phase 1, Task 7: one core per workspace behind the platform. `/api/w/<id>/…` is forwarded (after the platform's
 * guards and the membership check) to that workspace's own `buildServer` instance, rewritten to `/api/…`; the events
 * WebSocket is authenticated by the platform on upgrade; the `studio` MCP bridge reaches an instance through a
 * loopback-only `/w/<id>/api/bridge/<tool>`.
 */
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlatformActor, ServerMessage } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git } from '../src/git.ts';
import { currentLocale, t } from '../src/i18n.ts';
import { activeIntegrityStore, snapshotProtected } from '../src/project-integrity.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { setTotpRequired } from '../src/platform/guards.ts';
import { StorageService } from '../src/platform/storage/storage-service.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { buildServer } from '../src/server/app.ts';
import { MemoryObjectStore } from './helpers/memory-object-store.ts';
import { multipart } from './helpers/multipart.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';

let dir: string;
let key: Buffer;
let app: FastifyInstance;
let host: WorkspaceHost;
let builds: string[];
let p: PlatformDb;
let acc: Accounts;
let wss: Workspaces;
let failNextBuild = false;
let closeLogs: string[] = [];

const baseDeps = (git = new Git()) => ({
  git,
  runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }),
  doctor: async () => [],
  // Task 6: the server runs agents only in the sandbox (the fake claude ignores its settings).
  sandbox: async () => ({ available: true, reason: 'test' }),
  chromeInstaller: null, uiOrigins: () => [],
});

async function boot(build?: typeof buildServer, extra: { storage?: StorageService; git?: Git } = {}) {
  builds = [];
  const counted: typeof buildServer = async (deps) => {
    builds.push(deps.trustedFront?.publicApiBase ?? '?');
    if (failNextBuild) { failNextBuild = false; throw new Error('build failed'); }
    return (build ?? buildServer)(deps);
  };
  host = new WorkspaceHost({ dataDir: dir, store: p, secretKey: key, baseDeps: baseDeps(extra.git), build: counted, ...(extra.storage ? { storage: extra.storage } : {}) });
  app = await buildPlatformApp({
    dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: () => {},
    ...(extra.storage ? { storage: extra.storage, log: (line: string) => closeLogs.push(line) } : {}),
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-platform-host-'));
  key = randomBytes(32);
  p = openPlatformDb(dir);
  acc = new Accounts(p, key);
  wss = new Workspaces(p, dir);
  failNextBuild = false;
});
afterEach(async () => {
  await app?.close();
  p.close();
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
async function makeUser(isAdmin = false) {
  const email = `h${++n}@x.test`;
  const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
  return (await acc.acceptInvite(token, { name: `User ${n}`, password: PW })).user;
}

async function cookieOf(email: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: `10.1.0.${n + 1}` });
  return String(res.headers['set-cookie']).split(';')[0]!;
}

async function as(email: string) {
  const cookie = await cookieOf(email);
  return (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method, url, payload: payload as object, headers: { cookie, ...headers } });
}

async function setup() {
  const admin = await makeUser(true);
  const wsA = wss.create('A', admin.id);
  const wsB = wss.create('B', admin.id);
  const member = await makeUser(); wss.setMember(wsA.id, member.id, 'member', { isServerAdmin: true });
  wss.setMember(wsB.id, member.id, 'member', { isServerAdmin: true });
  const stranger = await makeUser();
  return { admin, wsA, wsB, member, stranger };
}

const waitFor = async (cond: () => boolean, ms = 10_000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
};

async function listen(): Promise<string> {
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  host.setPlatformPort(Number(new URL(address).port));
  return address.replace('http', 'ws');
}

function openSocket(url: string, opts: WebSocket.ClientOptions = {}) {
  const ws = new WebSocket(url, opts);
  const messages: ServerMessage[] = [];
  ws.on('message', (d) => messages.push(JSON.parse(String(d))));
  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('unexpected-response', (_req, res) => reject(new Error(`status ${res.statusCode}`)));
    ws.once('error', reject);
  });
  const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
  return { ws, messages, opened, closed };
}

describe('workspace host', () => {
  it('a project created in workspace A is not listed in workspace B', async () => {
    await boot();
    const { admin, wsA, wsB } = await setup();
    const call = await as(admin.email);
    const created = await call('POST', `/api/w/${wsA.id}/projects`, { name: 'Acme' });
    expect(created.statusCode, created.body).toBeLessThan(300);
    expect(existsSync(join(dir, 'workspaces', wsA.id, 'projects', 'acme'))).toBe(true);
    const listA = (await call('GET', `/api/w/${wsA.id}/projects`)).json() as Array<{ slug: string }>;
    expect(listA.map((x) => x.slug)).toEqual(['acme']);
    const listB = await call('GET', `/api/w/${wsB.id}/projects`);
    expect(listB.statusCode).toBe(200);
    expect(listB.json()).toEqual([]);
    // The platform's own routes still win over the forwarder.
    expect((await call('GET', `/api/w/${wsA.id}/members`)).json()).toEqual([expect.objectContaining({ role: 'member' })]);
  });

  it('a stranger gets 404 on /api/w/<A>/projects, and nothing is built for them', async () => {
    await boot();
    const { wsA, stranger, admin } = await setup();
    const call = await as(stranger.email);
    const res = await call('GET', `/api/w/${wsA.id}/projects`);
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('not-found');
    // A server admin naming a workspace that does not exist: 404 too, no instance built.
    const asAdmin = await as(admin.email);
    expect((await asAdmin('GET', `/api/w/${randomUUID()}/projects`)).statusCode).toBe(404);
    expect(builds).toEqual([]);
  });

  it('a non-UUID workspace id answers 404', async () => {
    await boot();
    const { admin } = await setup();
    const call = await as(admin.email);
    for (const url of ['/api/w/not-a-uuid/projects', '/api/w/not-a-uuid', `/api/w/${randomUUID()}%2Fx/projects`]) {
      const res = await call('GET', url);
      expect(res.statusCode, url).toBe(404);
    }
    expect(builds).toEqual([]);
  });

  it('every workspace core loads the user settings only (decision 2066, point 3)', async () => {
    const seen: Array<boolean | undefined> = [];
    await boot(async (deps) => { seen.push(deps.userSettingsOnly); return buildServer(deps); });
    const { admin, wsA } = await setup();
    expect((await (await as(admin.email))('GET', `/api/w/${wsA.id}/projects`)).statusCode).toBe(200);
    expect(seen).toEqual([true]);
  });

  it('two concurrent first requests build one instance; a failed build is retried by the next request', async () => {
    await boot();
    const { admin, wsA, wsB } = await setup();
    const call = await as(admin.email);
    const [r1, r2] = await Promise.all([call('GET', `/api/w/${wsA.id}/projects`), call('GET', `/api/w/${wsA.id}/projects`)]);
    expect([r1.statusCode, r2.statusCode]).toEqual([200, 200]);
    expect(builds).toEqual([`/api/w/${wsA.id}`]);

    failNextBuild = true;
    const failed = await call('GET', `/api/w/${wsB.id}/projects`);
    expect(failed.statusCode).toBe(500);
    expect(failed.json().code).toBe('internal');
    const retried = await call('GET', `/api/w/${wsB.id}/projects`);
    expect(retried.statusCode).toBe(200);
    expect(builds).toEqual([`/api/w/${wsA.id}`, `/api/w/${wsB.id}`, `/api/w/${wsB.id}`]);
  });

  it('forwards JSON and multipart bodies untouched to the instance', async () => {
    await boot();
    const { admin, wsA } = await setup();
    const call = await as(admin.email);
    expect((await call('POST', `/api/w/${wsA.id}/projects`, { name: 'Acme' })).statusCode).toBeLessThan(300);
    const form = multipart([{ name: 'mood.jpg', content: 'x' }]);
    const up = await call('POST', `/api/w/${wsA.id}/projects/acme/references`, form.payload, form.headers);
    expect(up.statusCode, up.body).toBeLessThan(300);
    expect(existsSync(join(dir, 'workspaces', wsA.id, 'projects', 'acme', 'references', 'mood.jpg'))).toBe(true);
    // A JSON body the instance parses itself: its own validation answers.
    const bad = await call('POST', `/api/w/${wsA.id}/projects`, '{not json', { 'content-type': 'application/json' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBeUndefined(); // the core's `{ error }` shape, not the platform's `{ code, error }`
  });

  it('rewrites /api/w/<id>/rest to /api/rest byte-exact and passes the actor out of band', async () => {
    const seen: Array<{ url: string; actor: PlatformActor | null; header: unknown }> = [];
    await boot((async (deps) => {
      const fake = Fastify();
      // The host refuses a core that reports no routes: the fake reports its own like buildServer does.
      fake.addHook('onRoute', (r) => { for (const method of [r.method].flat()) deps.onRoute?.({ method, url: r.url }); });
      fake.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => done(null, body));
      fake.all('/*', async (req) => {
        seen.push({ url: req.raw.url!, actor: deps.trustedFront!.actor(req), header: req.headers['x-platform-actor'] });
        return { ok: true, body: req.body ?? null };
      });
      return fake;
    }) as typeof buildServer);
    const { member, wsA } = await setup();
    const call = await as(member.email);
    const path = `/projects/a%20b/creatives/c/storyboard-files/1/f/h/x%2Fy.png?exp=1&sig=a%2Bb%3D`;
    const res = await call('GET', `/api/w/${wsA.id}${path}`, undefined, { 'x-platform-actor': 'forged' });
    expect(res.statusCode).toBe(200);
    expect(seen[0]!.url).toBe(`/api${path}`);
    expect(seen[0]!.actor).toEqual({ userId: member.id, label: member.email, role: 'member' });
    expect(seen[0]!.header).toBe('forged');
    // Every method, the bare workspace path, and a body of any type reach the instance as sent.
    expect((await call('HEAD' as 'GET', `/api/w/${wsA.id}/projects`)).statusCode).toBe(200);
    expect(seen[1]!.url).toBe('/api/projects');
    expect((await call('GET', `/api/w/${wsA.id}?x=1`)).statusCode).toBe(200);
    expect(seen[2]!.url).toBe('/api?x=1');
    const text = await call('PUT', `/api/w/${wsA.id}/x`, 'raw text ✓', { 'content-type': 'text/x-anything' });
    expect(text.json()).toEqual({ ok: true, body: 'raw text ✓' });
  });

  it('the events WebSocket of A receives A\'s job updates and not B\'s', async () => {
    await boot();
    const { admin, wsA, wsB } = await setup();
    const base = await listen();
    const call = await as(admin.email);
    const cookie = await cookieOf(admin.email);
    expect((await call('POST', `/api/w/${wsA.id}/projects`, { name: 'Acme' })).statusCode).toBeLessThan(300);
    const a = openSocket(`${base}/api/w/${wsA.id}/events`, { headers: { cookie } });
    const b = openSocket(`${base}/api/w/${wsB.id}/events`, { headers: { cookie } });
    await Promise.all([a.opened, b.opened]);
    await waitFor(() => a.messages.length > 0 && b.messages.length > 0);
    expect(a.messages[0]).toMatchObject({ type: 'snapshot' });
    const turn = await call('POST', `/api/w/${wsA.id}/projects/acme/turns`, { prompt: 'ciao' });
    expect(turn.statusCode, turn.body).toBe(202);
    const jobId = turn.json().id as string;
    await waitFor(() => a.messages.some((m) => m.type === 'job' && m.job.id === jobId && m.job.state === 'succeeded'));
    expect(b.messages.some((m) => m.type === 'job')).toBe(false);
    a.ws.close(); b.ws.close();
  });

  it('authenticates the events WebSocket upgrade: cookie, TOTP rules, Origin, membership, UUID', async () => {
    await boot();
    const { wsA, stranger, member } = await setup();
    const base = await listen();
    const url = `${base}/api/w/${wsA.id}/events`;
    await expect(openSocket(url).opened).rejects.toThrow('status 401');
    const strangerCookie = await cookieOf(stranger.email);
    await expect(openSocket(url, { headers: { cookie: strangerCookie } }).opened).rejects.toThrow('status 404');
    const cookie = await cookieOf(member.email);
    await expect(openSocket(url, { headers: { cookie }, origin: 'https://evil.test' }).opened).rejects.toThrow('status 403');
    await expect(openSocket(`${base}/api/w/not-a-uuid/events`, { headers: { cookie } }).opened).rejects.toThrow('status 404');
    await expect(openSocket(`${base}/api/w/${wsA.id}/projects`, { headers: { cookie } }).opened).rejects.toThrow('status 404');
    const ok = openSocket(url, { headers: { cookie }, origin: base.replace('ws', 'http') });
    await ok.opened;
    ok.ws.close();
    setTotpRequired(p, true);
    await expect(openSocket(url, { headers: { cookie } }).opened).rejects.toThrow('status 403');
  });

  it('removing a member closes their open events socket and their next request answers 404', async () => {
    await boot();
    const { admin, wsA, wsB, member } = await setup();
    const base = await listen();
    const memberCookie = await cookieOf(member.email);
    const onA = openSocket(`${base}/api/w/${wsA.id}/events`, { headers: { cookie: memberCookie } });
    const onB = openSocket(`${base}/api/w/${wsB.id}/events`, { headers: { cookie: memberCookie } });
    await Promise.all([onA.opened, onB.opened]);
    const asAdmin = await as(admin.email);
    expect((await asAdmin('DELETE', `/api/w/${wsA.id}/members/${member.id}`)).statusCode).toBe(200);
    await onA.closed;
    expect(onB.ws.readyState).toBe(WebSocket.OPEN);
    const next = await app.inject({ method: 'GET', url: `/api/w/${wsA.id}/projects`, headers: { cookie: memberCookie } });
    expect(next.statusCode).toBe(404);
    // Disabling the user closes the rest of their sockets.
    expect((await asAdmin('PUT', `/api/admin/users/${member.id}`, { disabled: true })).statusCode).toBe(200);
    await onB.closed;
  });

  it('a bridge call from loopback reaches the running instance\'s bridge route; from another address it answers 404', async () => {
    await boot();
    const { wsA } = await setup();
    const call = (remoteAddress: string, id = wsA.id) => app.inject({
      method: 'POST', url: `/w/${id}/api/bridge/approve`, payload: { x: 1 }, remoteAddress,
      headers: { 'x-motion-studio-bridge': 'ab'.repeat(32) },
    });
    // Only a running core has agents: nothing is built for a bridge call.
    expect((await call('127.0.0.1')).statusCode).toBe(404);
    expect(builds).toEqual([]);
    await host.get(wsA.id);
    const local = await call('127.0.0.1');
    // The instance's own answer: the token is unknown there.
    expect(local.statusCode).toBe(401);
    expect(local.json().error).toBe(t().errors.invalidBridgeAccess);
    expect((await call('::1')).statusCode).toBe(401);
    const remote = await call('10.0.0.9');
    expect(remote.statusCode).toBe(404);
    expect(remote.json().code).toBe('not-found');
    expect((await call('127.0.0.1', 'not-a-uuid')).statusCode).toBe(404);
    expect((await call('127.0.0.1', randomUUID())).statusCode).toBe(404);
  });

  it('the bridge origin of an instance is the platform\'s loopback port plus /w/<id>', async () => {
    await boot();
    const { wsA } = await setup();
    await listen();
    const port = (app.server.address() as { port: number }).port;
    await host.get(wsA.id);
    expect(host.bridgeOrigin(wsA.id)).toBe(`http://127.0.0.1:${port}/w/${wsA.id}`);
  });

  it('a workspace admin saves a provider key through the platform: the status shows it, the value is not echoed', async () => {
    await boot();
    const { admin, wsA, wsB } = await setup();
    const call = await as(admin.email);
    const res = await call('PUT', `/api/w/${wsA.id}/secrets/openai`, { value: 'sk-test-0123456789', check: false });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('sk-test-0123456789');
    const status = (await call('GET', `/api/w/${wsA.id}/secrets`)).json() as Array<{ provider: string; configured: boolean; source: string | null }>;
    expect(status.find((s) => s.provider === 'openai')).toMatchObject({ configured: true, source: 'workspace' });
    const other = (await call('GET', `/api/w/${wsB.id}/secrets`)).json() as Array<{ configured: boolean }>;
    expect(other.every((s) => !s.configured)).toBe(true);
  });

  it('every core shares one integrity store: a project quarantined in A stays quarantined after B is built', async () => {
    await boot();
    const { admin, wsA, wsB } = await setup();
    const call = await as(admin.email);
    expect((await call('POST', `/api/w/${wsA.id}/projects`, { name: 'Acme' })).statusCode).toBeLessThan(300);
    const projectDir = join(dir, 'workspaces', wsA.id, 'projects', 'acme');
    // Quarantined the way the launcher does after a run, in the store A's core uses.
    const before = await snapshotProtected(projectDir);
    writeFileSync(join(projectDir, 'CLAUDE.md'), '# tampered\n');
    await activeIntegrityStore().quarantine(projectDir, 'tampered', ['CLAUDE.md'], before);
    await host.get(wsB.id);
    expect((await call('GET', `/api/w/${wsA.id}/projects/acme/integrity`)).json()).toMatchObject({ quarantined: true });
    await expect(new Git().commitAll(projectDir, 'c')).rejects.toThrow();
  });

  it('one language for every core: building one does not change it, and A\'s change is what B reports', async () => {
    await boot();
    const { admin, wsA, wsB } = await setup();
    // A language saved in a core's own config folder is not applied when that core is built.
    mkdirSync(join(dir, 'workspaces', wsA.id, '.config'), { recursive: true });
    writeFileSync(join(dir, 'workspaces', wsA.id, '.config', 'config.json'), JSON.stringify({ schemaVersion: 1, workspacePath: null, language: 'en' }));
    const call = await as(admin.email);
    const locale = currentLocale();
    expect(locale).toBe('it');
    expect((await call('GET', `/api/w/${wsA.id}/projects`)).statusCode).toBe(200);
    expect(currentLocale()).toBe(locale);
    expect((await call('PUT', `/api/w/${wsA.id}/settings/language`, { language: 'en' })).statusCode).toBe(200);
    const a = (await call('GET', `/api/w/${wsA.id}/settings/language`)).json();
    const b = (await call('GET', `/api/w/${wsB.id}/settings/language`)).json();
    expect(a).toMatchObject({ locale: 'en', languageSetting: 'en' });
    expect(b).toEqual(a);
  });

  describe('storage (server phase 3)', () => {
    const run = promisify(execFile);

    it('a POST forwarded to a core marks its project (and the root unit) dirty; a GET marks nothing', async () => {
      const marked: string[] = [];
      const fake = {
        hydrateWorkspace: async () => {}, markDirty: (path: string) => { marked.push(path); },
        flush: async () => ({ pending: 0 }), close: () => {}, status: () => ({ configured: false }),
      } as unknown as StorageService;
      await boot(undefined, { storage: fake });
      const { admin, wsA } = await setup();
      const call = await as(admin.email);
      expect((await call('POST', `/api/w/${wsA.id}/projects`, { name: 'Acme' })).statusCode).toBeLessThan(300);
      await waitFor(() => marked.length > 0);
      expect(marked).toContain(join(dir, 'workspaces', wsA.id));
      marked.length = 0;
      const res = await call('PUT', `/api/w/${wsA.id}/projects/acme`, { name: 'Acme 2' });
      expect(res.statusCode, res.body).toBeLessThan(300);
      await waitFor(() => marked.length >= 2);
      expect(marked).toEqual(expect.arrayContaining([join(dir, 'workspaces', wsA.id, 'projects', 'acme'), join(dir, 'workspaces', wsA.id)]));
      marked.length = 0;
      await call('GET', `/api/w/${wsA.id}/projects/acme`);
      await new Promise((r) => setTimeout(r, 50));
      expect(marked).toEqual([]);
    });

    it('missing project folder is hydrated, manifest untouched', { timeout: 60_000 }, async () => {
      const bucket = new MemoryObjectStore();
      const git = new Git();
      const storage = new StorageService({ store: bucket, dataDir: dir, git, log: () => {}, debounceMs: 3_600_000, scanIntervalMs: 3_600_000 });
      await boot(undefined, { storage, git });
      const { admin, wsA } = await setup();
      let call = await as(admin.email);
      expect((await call('POST', `/api/w/${wsA.id}/projects`, { name: 'Acme' })).statusCode).toBeLessThan(300);
      const projectDir = join(dir, 'workspaces', wsA.id, 'projects', 'acme');
      const logBefore = (await run('git', ['log', '--format=%H %s'], { cwd: projectDir })).stdout;
      await storage.syncWorkspace(wsA.id);
      const key = `workspaces/${wsA.id}/projects/acme/manifest.json`;
      const manifest = await bucket.get(key);
      expect(manifest).not.toBeNull();
      await app.close();
      storage.close();

      rmSync(projectDir, { recursive: true, force: true });
      const storage2 = new StorageService({ store: bucket, dataDir: dir, git, log: () => {}, debounceMs: 3_600_000, scanIntervalMs: 3_600_000 });
      await boot(undefined, { storage: storage2, git });
      call = await as(admin.email);
      const list = await call('GET', `/api/w/${wsA.id}/projects`);
      expect((list.json() as Array<{ slug: string }>).map((x) => x.slug)).toEqual(['acme']);
      expect((await run('git', ['log', '--format=%H %s'], { cwd: projectDir })).stdout).toBe(logBefore);
      await storage2.syncWorkspace(wsA.id);
      // The restore empties `.git/hooks/` (decisions log 2067): git init's sample hooks are the only change uploaded.
      type M = { files: Array<{ path: string }>; dirs: string[] };
      const before = JSON.parse(manifest!.toString('utf8')) as M;
      const after = JSON.parse((await bucket.get(key))!.toString('utf8')) as M;
      expect(after.files).toEqual(before.files.filter((f) => !f.path.startsWith('.git/hooks/')));
      expect(after.files.length).toBeLessThan(before.files.length);
      await app.close();
      storage2.close();
    });

    it('bucket down at start, disk populated → the workspace still opens and works', { timeout: 60_000 }, async () => {
      const bucket = new MemoryObjectStore();
      const git = new Git();
      const storage = new StorageService({ store: bucket, dataDir: dir, git, log: () => {}, debounceMs: 3_600_000, scanIntervalMs: 3_600_000 });
      await boot(undefined, { storage, git });
      const { admin, wsA } = await setup();
      let call = await as(admin.email);
      expect((await call('POST', `/api/w/${wsA.id}/projects`, { name: 'Acme' })).statusCode).toBeLessThan(300);
      await app.close();
      bucket.failWith('unreachable');
      const storage2 = new StorageService({ store: bucket, dataDir: dir, git, log: () => {}, debounceMs: 3_600_000, scanIntervalMs: 3_600_000 });
      await boot(undefined, { storage: storage2, git });
      call = await as(admin.email);
      const list = await call('GET', `/api/w/${wsA.id}/projects`);
      expect(list.statusCode).toBe(200);
      expect((list.json() as Array<{ slug: string }>).map((x) => x.slug)).toEqual(['acme']);
      expect((await call('POST', `/api/w/${wsA.id}/projects`, { name: 'Beta' })).statusCode).toBeLessThan(300);
      expect(storage2.status().failing).toBeGreaterThanOrEqual(1);
    });

    it('closing the platform flushes a change made 1 ms before close, and logs what is left', { timeout: 60_000 }, async () => {
      const bucket = new MemoryObjectStore();
      const git = new Git();
      const storage = new StorageService({ store: bucket, dataDir: dir, git, log: () => {}, debounceMs: 3_600_000, scanIntervalMs: 3_600_000 });
      await boot(undefined, { storage, git });
      const { admin, wsA } = await setup();
      const call = await as(admin.email);
      expect((await call('POST', `/api/w/${wsA.id}/projects`, { name: 'Acme' })).statusCode).toBeLessThan(300);
      writeFileSync(join(dir, 'workspaces', wsA.id, 'projects', 'acme', 'late.txt'), 'late');
      await app.close();
      const m = JSON.parse((await bucket.get(`workspaces/${wsA.id}/projects/acme/manifest.json`))!.toString('utf8')) as { files: { path: string }[] };
      expect(m.files.map((f) => f.path)).toContain('late.txt');
      expect(closeLogs.some((l) => /storage/.test(l) && /0 units? (still )?pending/.test(l))).toBe(true);
    });
  });
});
