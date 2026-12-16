// @vitest-environment node
/**
 * Server phase 1, Task 8: the role policy of every core route behind the platform (spec §9) and the audit of every
 * state-changing request a workspace core serves (spec §13). The decision is taken on the route pattern the core's own
 * router matched, so the policy and the handler that runs always agree.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { EMPTY_BRIEF_FORM, type WorkspaceRole } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git } from '../src/git.ts';
import { t } from '../src/i18n.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { allows, needFor, ROUTE_POLICY } from '../src/platform/route-policy.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { buildServer } from '../src/server/app.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';

let dir: string;
let key: Buffer;
let app: FastifyInstance;
let host: WorkspaceHost;
let p: PlatformDb;
let acc: Accounts;
let wss: Workspaces;

const baseDeps = () => ({
  git: new Git(),
  runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }),
  doctor: async () => [],
  sandbox: async () => ({ available: false, reason: 'test' }),
  chromeInstaller: null, uiOrigins: () => [],
});

async function boot(build?: typeof buildServer) {
  host = new WorkspaceHost({ dataDir: dir, store: p, secretKey: key, baseDeps: baseDeps(), ...(build ? { build } : {}) });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: () => {} });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-platform-policy-'));
  key = randomBytes(32);
  p = openPlatformDb(dir);
  acc = new Accounts(p, key);
  wss = new Workspaces(p, dir);
});
afterEach(async () => {
  await app?.close();
  p.close();
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
async function makeUser(isAdmin = false) {
  const email = `r${++n}@x.test`;
  const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
  return (await acc.acceptInvite(token, { name: `User ${n}`, password: PW })).user;
}

async function cookieOf(email: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: `10.2.0.${n + 1}` });
  return String(res.headers['set-cookie']).split(';')[0]!;
}

async function as(email: string) {
  const cookie = await cookieOf(email);
  return (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method, url, payload: payload as object, headers: { cookie, ...headers } });
}

/** A workspace with a server admin (not a member), and one user per workspace role. */
async function setup() {
  const serverAdmin = await makeUser(true);
  const ws = wss.create('A', serverAdmin.id);
  const users = {} as Record<WorkspaceRole, Awaited<ReturnType<typeof makeUser>>>;
  for (const role of ['admin', 'member', 'viewer'] as const) {
    users[role] = await makeUser();
    wss.setMember(ws.id, users[role].id, role, { isServerAdmin: true });
  }
  return { serverAdmin, ws, ...users };
}

describe('route policy', () => {
  it('every route registered by a workspace instance is classified', async () => {
    await boot();
    const { ws } = await setup();
    await host.get(ws.id);
    const routes = host.routesOf(ws.id);
    // The real core's whole route set (well over a hundred routes), HEAD routes included.
    expect(routes.length).toBeGreaterThan(150);
    expect(routes).toContainEqual({ method: 'HEAD', url: '/api/projects' });
    const unclassified = routes.filter((r) => needFor(r.method, r.url) === undefined);
    expect(unclassified).toEqual([]);
    // No stale entry: each one names a route the core registers.
    const registered = new Set(routes.map((r) => `${r.method} ${r.url}`));
    expect(Object.keys(ROUTE_POLICY).filter((k) => !registered.has(k))).toEqual([]);
  });

  it('roles nest: server-admin ⊃ workspace admin ⊃ member ⊃ viewer, and blocked allows nobody', () => {
    expect(allows('viewer', 'viewer')).toBe(true);
    expect(allows('viewer', 'member')).toBe(false);
    expect(allows('member', 'member')).toBe(true);
    expect(allows('member', 'workspace-admin')).toBe(false);
    expect(allows('admin', 'workspace-admin')).toBe(true);
    expect(allows('admin', 'server-admin')).toBe(false);
    expect(allows('server-admin', 'server-admin')).toBe(true);
    for (const role of ['viewer', 'member', 'admin', 'server-admin'] as const) expect(allows(role, 'blocked')).toBe(false);
    // HEAD follows GET; the table is keyed on the pattern as registered, never on a concrete URL.
    expect(needFor('HEAD', '/api/projects/:slug')).toBe('viewer');
    expect(needFor('POST', '/api/projects/:slug/archive')).toBe('workspace-admin');
    expect(needFor('POST', '/api/projects/:slug/unarchive')).toBe('workspace-admin');
    expect(needFor('DELETE', '/api/projects/:slug')).toBe('workspace-admin');
    expect(needFor('GET', '/api/projects/acme')).toBeUndefined();
  });

  it('a viewer can list projects but POST creating a project answers 403 role', async () => {
    await boot();
    const { ws, viewer } = await setup();
    const call = await as(viewer.email);
    const list = await call('GET', `/api/w/${ws.id}/projects`);
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([]);
    const created = await call('POST', `/api/w/${ws.id}/projects`, { name: 'Acme' });
    expect(created.statusCode).toBe(403);
    expect(created.json()).toEqual({ code: 'role', error: t().platform.roleTooLow });
    expect((await call('GET', `/api/w/${ws.id}/projects`)).json()).toEqual([]);
  });

  it('a viewer can open the events WebSocket', async () => {
    await boot();
    const { ws, viewer } = await setup();
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const cookie = await cookieOf(viewer.email);
    const socket = new WebSocket(`${address.replace('http', 'ws')}/api/w/${ws.id}/events`, { headers: { cookie } });
    const first = await new Promise<unknown>((resolve, reject) => {
      socket.once('message', (d) => resolve(JSON.parse(String(d))));
      socket.once('unexpected-response', (_req, res) => reject(new Error(`status ${res.statusCode}`)));
      socket.once('error', reject);
    });
    expect(first).toMatchObject({ type: 'snapshot' });
    socket.close();
  });

  it('a member cannot change provider settings (403 role)', async () => {
    await boot();
    const { ws, member, admin } = await setup();
    const call = await as(member.email);
    for (const [method, url, body] of [
      ['PUT', '/secrets/openai', { value: 'sk-test-0123456789' }],
      ['DELETE', '/secrets/openai', undefined],
      ['PUT', '/settings', { maxConcurrentJobs: 1 }],
      ['PUT', '/settings/language', { language: 'en' }],
    ] as const) {
      const res = await call(method, `/api/w/${ws.id}${url}`, body);
      expect(res.statusCode, url).toBe(403);
      expect(res.json().code, url).toBe('role');
    }
    // A workspace admin passes the policy and the core saves the key in the workspace vault.
    const asAdmin = await as(admin.email);
    const key = await asAdmin('PUT', `/api/w/${ws.id}/secrets/openai`, { value: 'sk-test-0123456789', check: false });
    expect(key.statusCode).toBe(200);
    // The language is one process-wide setting: a server admin's alone.
    expect((await asAdmin('PUT', `/api/w/${ws.id}/settings/language`, { language: 'en' })).json().code).toBe('role');
  });

  it('the agent-security settings (sandbox, auto-approve, extra domains) are a server admin\'s alone; the rest stays a workspace admin\'s', async () => {
    await boot();
    const { ws, admin, serverAdmin } = await setup();
    const asAdmin = await as(admin.email);
    for (const patch of [{ sandboxMode: 'off' }, { autoApproveSandboxed: false }, { extraAllowedDomains: ['example.com'] }, { theme: 'dark', sandboxMode: 'off' }]) {
      const res = await asAdmin('PUT', `/api/w/${ws.id}/settings`, patch);
      expect(res.statusCode, JSON.stringify(patch)).toBe(403);
      expect(res.json(), JSON.stringify(patch)).toEqual({ code: 'role', error: t().platform.roleTooLow });
    }
    // Nothing of a refused patch was saved; other fields, and an agent-security value sent unchanged, pass.
    const ok = await asAdmin('PUT', `/api/w/${ws.id}/settings`, { theme: 'dark', maxConcurrentJobs: 3, sandboxMode: 'auto', extraAllowedDomains: [] });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ theme: 'dark', maxConcurrentJobs: 3, sandboxMode: 'auto', autoApproveSandboxed: true, extraAllowedDomains: [] });
    // A server admin may change them, whether a member of the workspace or not.
    const asServerAdmin = await as(serverAdmin.email);
    const changed = await asServerAdmin('PUT', `/api/w/${ws.id}/settings`, { autoApproveSandboxed: false, extraAllowedDomains: ['example.com'] });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(changed.json()).toMatchObject({ sandboxMode: 'auto', autoApproveSandboxed: false, extraAllowedDomains: ['example.com'] });
    // Task 6: but never turn the sandbox off (the server runs agents only isolated). Server phase 6: `off` is no longer a
    // sandbox mode at all, so the settings refuse it as invalid.
    const off = await asServerAdmin('PUT', `/api/w/${ws.id}/settings`, { sandboxMode: 'off' });
    expect(off.statusCode, off.body).toBe(400);
    expect(off.json()).toMatchObject({ error: t().errors.invalidSettings({ fields: 'sandboxMode' }) });
    wss.setMember(ws.id, serverAdmin.id, 'member', { isServerAdmin: true });
    const asMemberToo = await as(serverAdmin.email);
    expect((await asMemberToo('PUT', `/api/w/${ws.id}/settings`, { autoApproveSandboxed: false })).statusCode).toBe(200);
  });

  it('extraAllowedDomains: the same set in another order, case or spacing is no change; a different set is a server admin\'s', async () => {
    await boot();
    const { ws, admin, serverAdmin } = await setup();
    const asServerAdmin = await as(serverAdmin.email);
    expect((await asServerAdmin('PUT', `/api/w/${ws.id}/settings`, { extraAllowedDomains: ['example.com', 'cdn.example.org'] })).statusCode).toBe(200);
    const asAdmin = await as(admin.email);
    for (const same of [['cdn.example.org', 'example.com'], ['EXAMPLE.com', ' cdn.example.org '], ['example.com', 'cdn.example.org', 'Example.com']]) {
      const res = await asAdmin('PUT', `/api/w/${ws.id}/settings`, { theme: 'dark', extraAllowedDomains: same });
      expect(res.statusCode, JSON.stringify(same)).toBe(200);
    }
    for (const changed of [['example.com'], ['example.com', 'cdn.example.org', 'evil.test'], []]) {
      const res = await asAdmin('PUT', `/api/w/${ws.id}/settings`, { extraAllowedDomains: changed });
      expect(res.statusCode, JSON.stringify(changed)).toBe(403);
      expect(res.json().code).toBe('role');
    }
  });

  it('a viewer sees no server path: /workspace without path, /doctor refused, a project\'s codebases by name only', async () => {
    await boot();
    const { ws, viewer, member } = await setup();
    const w = `/api/w/${ws.id}`;
    const asMember = await as(member.email);
    expect((await asMember('POST', `${w}/projects`, { name: 'Acme' })).statusCode).toBeLessThan(300);
    const folder = join(dir, 'workspaces', ws.id, 'codebases', 'site-repo');
    mkdirSync(folder, { recursive: true });
    const linked = await asMember('PUT', `${w}/projects/acme`, { linkedCodebases: [{ path: folder, note: 'the site' }] });
    expect(linked.statusCode, linked.body).toBeLessThan(300);

    const asViewer = await as(viewer.email);
    const info = await asViewer('GET', `${w}/workspace`);
    expect(info.statusCode).toBe(200);
    expect(info.json().settings).toBeTruthy();
    expect(info.json().path ?? null).toBeNull();
    expect(info.json()).not.toHaveProperty('suggestedPath');
    expect(info.body).not.toContain(dir);
    // The same for every role behind the platform: the folder is the server's business.
    expect((await asMember('GET', `${w}/workspace`)).body).not.toContain(dir);

    const doctor = await asViewer('GET', `${w}/doctor`);
    expect(doctor.statusCode).toBe(403);
    expect(doctor.json().code).toBe('role');
    expect((await asMember('GET', `${w}/doctor`)).statusCode).toBe(200);

    const seen = await asViewer('GET', `${w}/projects/acme/codebases`);
    expect(seen.statusCode).toBe(200);
    expect(seen.json()).toEqual([{ path: 'site-repo', note: 'the site', exists: true }]);
    expect(seen.body).not.toContain(dir);
    // Members (and above) keep the paths: they link and unlink by them.
    expect((await asMember('GET', `${w}/projects/acme/codebases`)).json()).toEqual([{ path: folder, note: 'the site', exists: true }]);
  });

  it('an OPTIONS request is not written to the audit', async () => {
    await boot();
    const { ws, member } = await setup();
    const cookie = await cookieOf(member.email);
    await app.inject({ method: 'OPTIONS', url: `/api/w/${ws.id}/projects`, headers: { cookie } });
    expect(new AuditLog(p).query({ action: 'core.request' }).entries).toEqual([]);
  });

  it('the single-user routes are gone: updates, PUT workspace, reveal and setup answer 404 on the platform', async () => {
    await boot();
    const { ws, serverAdmin } = await setup();
    const call = await as(serverAdmin.email);
    for (const [method, url] of [
      ['GET', '/updates'], ['PUT', '/workspace'], ['POST', '/projects/x/creatives/y/versions/1/reveal'],
      ['GET', '/setup'], ['POST', '/setup/claude/install'], ['POST', '/setup/claude/login'], ['POST', '/setup/ffmpeg/install'], ['POST', '/setup/claude-install/cancel'],
    ] as const) {
      const r = await call(method, `/api/w/${ws.id}${url}`, method === 'GET' ? undefined : { path: tmpdir(), consent: true });
      expect(r.statusCode, `${method} ${url}`).toBe(404);
      expect(r.json().code, url).toBe('not-found');
    }
    // The bridge stays blocked (the agent reaches it through the loopback-only route).
    expect((await call('POST', `/api/w/${ws.id}/bridge/approve`, {})).statusCode).toBe(403);
    // Reading still works.
    expect((await call('GET', `/api/w/${ws.id}/projects`)).statusCode).toBe(200);
  });

  it('job keys sent to clients name no server folder (R-T4a)', async () => {
    await boot();
    const { ws, member } = await setup();
    const call = await as(member.email);
    const w = `/api/w/${ws.id}`;
    expect((await call('POST', `${w}/projects`, { name: 'Acme' })).statusCode).toBeLessThan(300);
    const project = (await call('GET', `${w}/projects/acme`)).json() as { jobKey: string };
    expect(project.jobKey).toMatch(/^project:[^:/\\]+:acme$/);
    const brief = { goal: 'Lancio app', message: '', formats: ['instagram-post-1x1'], durationSec: 10, assets: [], notes: '' };
    const created = await call('POST', `${w}/projects/acme/creatives`, { title: 'Lancio', brief, generate: false });
    expect(created.statusCode, created.body).toBeLessThan(300);
    const slug = (created.json() as { slug: string }).slug;
    const creative = (await call('GET', `${w}/projects/acme/creatives/${slug}`)).json() as { jobKey: string };
    expect(creative.jobKey).toMatch(new RegExp(`^creative:[^:/\\\\]+:acme:${slug}$`));
    const turn = await call('POST', `${w}/projects/acme/turns`, { prompt: 'ciao' });
    expect(turn.statusCode, turn.body).toBeLessThan(300);
    const jobs = (await call('GET', `${w}/jobs`)).json() as Array<{ key: string }>;
    expect(jobs.map((j) => j.key)).toContainEqual(expect.stringMatching(/^project:[^:/\\]+:acme$/));
    for (const text of [JSON.stringify(project), JSON.stringify(creative), turn.body, JSON.stringify(jobs)]) {
      expect(text).not.toContain(dir);
      expect(text).not.toContain(join('workspaces', ws.id));
    }
  });

  it('an unclassified route answers 403 route-unclassified; a path no route matches answers 404', async () => {
    let reached = 0;
    await boot((async (deps) => {
      const core = await buildServer(deps);
      core.post('/api/zz-new-feature', async () => { reached++; return { ok: true }; });
      return core;
    }) as typeof buildServer);
    const { ws, serverAdmin } = await setup();
    const call = await as(serverAdmin.email);
    const res = await call('POST', `/api/w/${ws.id}/zz-new-feature`, {});
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ code: 'route-unclassified', error: t().platform.routeUnclassified });
    expect(reached).toBe(0);
    const missing = await call('GET', `/api/w/${ws.id}/no-such-route`);
    expect(missing.statusCode).toBe(404);
    expect(missing.json().code).toBe('not-found');
  });

  it('a POST that succeeds writes one core.request audit entry with the route pattern and status, without the body', async () => {
    await boot();
    const { ws, member } = await setup();
    const call = await as(member.email);
    const audit = new AuditLog(p);
    const requests = () => audit.query({ action: 'core.request' }).entries;
    expect((await call('GET', `/api/w/${ws.id}/projects`)).statusCode).toBe(200);
    expect(requests()).toEqual([]);
    const created = await call('POST', `/api/w/${ws.id}/projects?sig=secret-token`, { name: 'Acme Secret Name' }, { 'user-agent': 'Mozilla/5.0 Firefox/130.0' });
    expect(created.statusCode).toBeLessThan(300);
    const [entry, ...rest] = requests();
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      actorType: 'user', actorId: member.id, actorLabel: member.email, workspaceId: ws.id, action: 'core.request',
      target: '/api/projects', details: { method: 'POST', status: created.statusCode, params: {} }, client: 'browser',
    });
    expect(entry!.ip).toBeTruthy();
    expect(JSON.stringify(entry)).not.toContain('Acme Secret Name');
    expect(JSON.stringify(entry)).not.toContain('secret-token');
    // A refused request is recorded too, with the matched params; a desktop client is named so.
    await call('DELETE', `/api/w/${ws.id}/secrets/openai`, undefined, { 'user-agent': 'MotionStudio/1.0 Electron/33.0.0' });
    expect(requests()[0]).toMatchObject({
      target: '/api/secrets/:provider', details: { method: 'DELETE', status: 403, params: { provider: 'openai' } }, client: 'desktop',
    });
  });

  it('a route param that is a credential (a preview session :token) is redacted in the audit', async () => {
    await boot();
    const { ws, member } = await setup();
    const call = await as(member.email);
    const token = 'tok-ABCDEF0123456789';
    await call('DELETE', `/api/w/${ws.id}/projects/acme/creatives/c/versions/1/preview-session/${token}`);
    const [entry] = new AuditLog(p).query({ action: 'core.request' }).entries;
    expect(entry).toMatchObject({
      target: '/api/projects/:slug/creatives/:c/versions/:n/preview-session/:token',
      details: { params: { slug: 'acme', c: 'c', n: '1', token: '[redacted]' } },
    });
    expect(JSON.stringify(entry)).not.toContain(token);
  });

  it('the host refuses a core that reports no routes (the policy could not apply)', async () => {
    await boot((async () => Fastify()) as unknown as typeof buildServer);
    const { ws, serverAdmin } = await setup();
    const call = await as(serverAdmin.email);
    const res = await call('GET', `/api/w/${ws.id}/projects`);
    expect(res.statusCode).toBe(500);
    expect(res.json().code).toBe('internal');
  });
});

describe('local codebases behind the platform (only the workspace store, Task 6 of phase 2)', () => {
  const brief = { goal: 'Lancio app', message: '', formats: ['instagram-post-1x1'], durationSec: 10, assets: [], notes: '' };
  const refused = (res: { statusCode: number; json(): { code?: string; error?: string } }, what: string) => {
    expect(res.statusCode, what).toBe(400);
    expect(res.json().code, `${what}: ${JSON.stringify(res.json())}`).toBe('codebase-not-allowed');
    expect(res.json().error, what).toBe(t().errors.codebaseNotAllowed);
  };

  it('a member can create and edit creatives and use the brief without folders, and every way to link one answers 400', async () => {
    await boot();
    const { ws, member } = await setup();
    const call = await as(member.email);
    const w = `/api/w/${ws.id}`;
    expect((await call('POST', `${w}/projects`, { name: 'Acme' })).statusCode).toBeLessThan(300);
    for (const path of ['/', dir]) {
      const folders = [{ path }];
      refused(await call('POST', `${w}/projects/acme/creatives`, { title: 'L', brief, generate: false, linkedCodebases: folders }), `create ${path}`);
    }
    // Without folders: created and edited as usual.
    const created = await call('POST', `${w}/projects/acme/creatives`, { title: 'Lancio', brief, generate: false });
    expect(created.statusCode, created.body).toBeLessThan(300);
    const slug = (created.json() as { slug: string }).slug;
    expect(slug).toBeTruthy();
    const edited = await call('PUT', `${w}/projects/acme/creatives/${slug}`, { title: 'Lancio 2', linkedCodebases: [] });
    expect(edited.statusCode, edited.body).toBeLessThan(300);
    refused(await call('PUT', `${w}/projects/acme/creatives/${slug}`, { linkedCodebases: [{ path: '/' }] }), 'edit');

    // The brief: starting, the context, a message and the form.
    refused(await call('POST', `${w}/projects/acme/brief-session`, { form: { ...EMPTY_BRIEF_FORM, linkedCodebases: [{ path: '/' }] }, userEdited: [] }), 'start');
    const started = await call('POST', `${w}/projects/acme/brief-session`, { form: EMPTY_BRIEF_FORM, userEdited: [] });
    expect(started.statusCode, started.body).toBeLessThan(300);
    const id = (started.json() as { id: string }).id;
    refused(await call('PUT', `${w}/projects/acme/brief-session/${id}/context`, { codebases: [{ path: '/' }], assets: [] }), 'context');
    refused(await call('POST', `${w}/projects/acme/brief-session/${id}/messages`, {
      clientId: 'c-1', text: 'ciao', context: { codebases: [{ path: dir }], assets: [] }, form: EMPTY_BRIEF_FORM, userEdited: [], baseRevision: 0,
    }), 'message');
    refused(await call('PUT', `${w}/projects/acme/brief-session/${id}/form`, {
      form: { ...EMPTY_BRIEF_FORM, linkedCodebases: [{ path: '/' }] }, userEdited: [], baseRevision: 0,
    }), 'form');
    const ctx = await call('PUT', `${w}/projects/acme/brief-session/${id}/context`, { codebases: [], assets: [] });
    expect(ctx.statusCode, ctx.body).toBeLessThan(300);

    // The project and the brand sources (now member routes): renaming works, a folder does not.
    expect((await call('PUT', `${w}/projects/acme`, { name: 'Acme 2' })).statusCode).toBeLessThan(300);
    refused(await call('PUT', `${w}/projects/acme`, { linkedCodebases: [{ path: '/' }] }), 'project');
    refused(await call('POST', `${w}/projects/acme/brand/sources`, { kind: 'codebase', path: dir }), 'brand source');
  });
});

