// @vitest-environment node
/**
 * Service API phase 1, Task 2 (spec §1–§2): the `/api/svc/v1` façade. Only a live client key opens it (no cookie, and the
 * key opens nothing else); a client sees only its own objects; `Idempotency-Key` answers retries from the store; each
 * client has its own rate limit; every route is in `openapi.json`; the inner calls act as the client's actor.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git } from '../src/git.ts';
import { NoMediaTools } from '../src/media/media-tools.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { McpToolError } from '../src/platform/mcp/tools/registry.ts';
import { SVC_INTERNAL_HEADER } from '../src/platform/svc/caller.ts';
import { ServiceClients } from '../src/platform/svc/clients.ts';
import { toSvcError } from '../src/platform/svc/errors.ts';
import { svcLogError } from '../src/platform/svc/log.ts';
import { ProviderError } from '../src/providers/http.ts';
import { openApiPath, registerSvcRoute, SvcError, svcRoutes } from '../src/platform/svc/facade.ts';
import { SvcIdempotency } from '../src/platform/svc/idempotency.ts';
import { ServiceObjects } from '../src/platform/svc/objects.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// ---- test-only routes (registered before any app is built) ----
let runs = 0;
let gate: Promise<void> = Promise.resolve();
let flaky = 0;
registerSvcRoute({
  method: 'POST', path: '/_test/projects', schema: z.object({ externalRef: z.string(), name: z.string() }),
  openapi: { summary: 'test: make a project' },
  handler: async (ctx, req) => {
    const body = req.body as { externalRef: string; name: string };
    runs++;
    if (body.name === 'slow') await gate;
    if (body.name === 'refused') throw new SvcError(400, 'invalid-request', 'refused on purpose');
    const o = ctx.objects.add({ clientId: ctx.client.id, kind: 'project', externalRef: body.externalRef, workspaceId: ctx.client.workspaceId, projectSlug: body.externalRef, internalId: body.externalRef });
    return { status: 201, body: { projectId: o.publicId, run: runs } };
  },
});
registerSvcRoute({
  method: 'GET', path: '/_test/projects/:p', openapi: { summary: 'test: read a project' },
  handler: async (ctx, req) => {
    const o = ctx.objects.get(ctx.client.id, 'project', (req.params as { p: string }).p);
    if (!o) throw new SvcError(404, 'not-found', 'No such project.');
    return { status: 200, body: { projectId: o.publicId, externalRef: o.externalRef } };
  },
});
let taken = 0;
registerSvcRoute({
  method: 'POST', path: '/_test/taken', openapi: { summary: 'test: a permanent refusal' },
  handler: async () => {
    taken++;
    throw new SvcError(409, 'external-ref-taken', 'taken');
  },
});
let busy = 0;
registerSvcRoute({
  method: 'POST', path: '/_test/busy', openapi: { summary: 'test: busy, then free' },
  handler: async () => {
    busy++;
    if (busy === 1) throw new SvcError(409, 'conflict', 'busy');
    if (busy === 2) throw new SvcError(409, 'budget-exceeded', 'over');
    return { status: 200, body: { busy } };
  },
});
registerSvcRoute({
  method: 'POST', path: '/_test/flaky', openapi: { summary: 'test: fails once' },
  handler: async () => {
    flaky++;
    if (flaky === 1) throw new Error('boom');
    return { status: 200, body: { flaky } };
  },
});
registerSvcRoute({
  method: 'GET', path: '/_test/core/projects', openapi: { summary: 'test: the core projects as the client' },
  handler: async (ctx) => ({ status: 200, body: await ctx.call('GET', `/api/w/${ctx.client.workspaceId}/projects`) }),
});
registerSvcRoute({
  method: 'POST', path: '/_test/core/projects', openapi: { summary: 'test: a core project made as the client' },
  handler: async (ctx) => ({ status: 201, body: await ctx.call('POST', `/api/w/${ctx.client.workspaceId}/projects`, { name: 'By client' }) }),
});
registerSvcRoute({
  method: 'GET', path: '/_test/core/raw', openapi: { summary: 'test: an inner call to any path' },
  handler: async (ctx, req) => ({ status: 200, body: await ctx.call('GET', String((req.query as { path: string }).path)) }),
});

registerSvcRoute({
  method: 'GET', path: '/_test/leak', openapi: { summary: 'test: throws an error with a message and a cause' },
  handler: async () => { throw Object.assign(new Error('MARKER-SECRET-1'), { cause: { body: 'MARKER-SECRET-2' } }); },
});

let big = 0;
registerSvcRoute({
  method: 'POST', path: '/_test/big', bodyLimit: 2 * 1024 * 1024, idempotency: false, ownRateLimit: true, openapi: { summary: 'test: a big body, no idempotency, own rate limit' },
  handler: async () => { big++; return { status: 200, body: { big } }; },
});

let dir: string;
let key: Buffer;
let p: PlatformDb;
let app: FastifyInstance;
let clock: number;
const now = () => clock;
let n = 0;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-svc-facade-'));
  key = randomBytes(32);
  clock = Date.UTC(2026, 11, 23, 12);
  runs = 0;
  big = 0;
  flaky = 0;
  busy = 0;
  gate = Promise.resolve();
});
afterEach(async () => {
  await app?.close();
  p?.close();
  app = undefined as never;
  p = undefined as never;
  rmSync(dir, { recursive: true, force: true });
});

async function setup(opts: { host?: boolean; svcLog?: (line: string) => void } = {}) {
  p = openPlatformDb(dir);
  let host: WorkspaceHost | undefined;
  if (opts.host) {
    host = new WorkspaceHost({
      dataDir: dir, store: p, secretKey: key,
      baseDeps: {
        git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
        sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [], media: NoMediaTools,
      },
    });
  }
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, now, ...(host ? { workspaceHost: host } : {}), logError: () => {}, ...(opts.svcLog ? { svcLog: opts.svcLog } : {}) });
  const acc = new Accounts(p, key);
  const wss = new Workspaces(p, dir);
  const { token } = acc.createInvite({ email: `u${++n}@x.test`, isAdmin: true, createdBy: null });
  const user = (await acc.acceptInvite(token, { name: 'N', password: PW })).user;
  const ws = wss.create('A', user.id).id;
  const other = wss.create('B', user.id).id;
  const clients = new ServiceClients(p.db, key, now);
  const a = clients.create(ws, 'Trion', user.id, null);
  const b = clients.create(ws, 'Other', user.id, null);
  const svc = (k: string) => (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method, url: `/api/svc/v1${url}`, headers: { authorization: `Bearer ${k}`, ...headers }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  return { user, ws, other, clients, a, b, A: svc(a.key), B: svc(b.key) };
}

describe('authentication', () => {
  it('rejects a request without a valid mss_ key', async () => {
    const { clients, a } = await setup();
    const none = await app.inject({ method: 'GET', url: '/api/svc/v1/ping' });
    expect(none.statusCode).toBe(401);
    expect(none.json()).toEqual({ error: { code: 'unauthorized', message: expect.any(String) } });
    for (const authorization of ['Bearer mss_nope', 'Bearer ms_old', 'Basic abc', `Bearer ${a.key}x`]) {
      const res = await app.inject({ method: 'GET', url: '/api/svc/v1/ping', headers: { authorization } });
      expect(res.statusCode, authorization).toBe(401);
      expect(res.json().error.code).toBe('unauthorized');
    }
    const ok = await app.inject({ method: 'GET', url: '/api/svc/v1/ping', headers: { authorization: `Bearer ${a.key}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ name: 'Trion' });
    clients.revoke(a.client.id);
    expect((await app.inject({ method: 'GET', url: '/api/svc/v1/ping', headers: { authorization: `Bearer ${a.key}` } })).statusCode).toBe(401);
    // An unknown path under the façade is still behind the key, and answers the façade's shape.
    const lost = await app.inject({ method: 'GET', url: '/api/svc/v1/nowhere' });
    expect(lost.statusCode).toBe(401);
    expect(lost.json().error.code).toBe('unauthorized');
  });

  it('refuses a client whose workspace is gone', async () => {
    const { ws, a, A } = await setup();
    expect((await A('GET', '/ping')).statusCode).toBe(200);
    p.db.exec('PRAGMA foreign_keys = OFF');
    p.db.prepare('DELETE FROM workspaces WHERE id = ?').run(ws);
    expect(p.db.prepare('SELECT 1 FROM service_clients WHERE id = ?').get(a.client.id)).toBeTruthy();
    const res = await A('GET', '/ping');
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('unauthorized');
  });

  it('a cookie session does not open the façade', async () => {
    const { user } = await setup();
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: user.email, password: PW } });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode).toBe(200);
    const res = await app.inject({ method: 'GET', url: '/api/svc/v1/ping', headers: { cookie } });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('unauthorized');
  });

  it('a client key opens nothing outside /api/svc/v1', async () => {
    const { ws, a } = await setup();
    for (const url of [`/api/w/${ws}/projects`, `/api/w/${ws}/service-clients`, '/api/auth/me', '/api/admin/users']) {
      const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${a.key}` } });
      expect(res.statusCode, url).toBe(401);
    }
  });

  it('JSON only: another content type is refused', async () => {
    const { A } = await setup();
    const res = await A('POST', '/_test/projects', 'externalRef=x', { 'content-type': 'text/plain' });
    expect(res.statusCode).toBe(415);
    expect(res.json().error.code).toBe('invalid-request');
    const bad = await A('POST', '/_test/projects', { externalRef: 1 });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('invalid-request');
  });
});

describe('ownership', () => {
  it('a client never sees another client\'s objects', async () => {
    const { ws, a, A, B } = await setup();
    const made = await A('POST', '/_test/projects', { externalRef: 'post-1', name: 'One' });
    expect(made.statusCode).toBe(201);
    const id = made.json().projectId as string;
    expect(id).toMatch(/^p_[A-Za-z0-9_-]{22}$/);
    expect((await A('GET', `/_test/projects/${id}`)).json()).toEqual({ projectId: id, externalRef: 'post-1' });
    const stranger = await B('GET', `/_test/projects/${id}`);
    expect(stranger.statusCode).toBe(404);
    expect(stranger.json()).toEqual({ error: { code: 'not-found', message: expect.any(String) } });
    // A workspace project's slug or the workspace id never resolve either.
    p.db.prepare(`INSERT INTO service_objects (public_id, client_id, kind, external_ref, workspace_id, project_slug, internal_id, created_at)
      VALUES ('p_direct', ?, 'project', 'x', ?, 'brand-site', 'brand-site', 1)`).run(a.client.id, ws);
    for (const guess of ['brand-site', ws, 'p_direct']) expect((await B('GET', `/_test/projects/${guess}`)).statusCode, guess).toBe(404);
    expect((await A('GET', '/_test/projects/p_direct')).statusCode).toBe(200);
  });

  it('ServiceObjects: lookups by client, ref, internal id and project; purged objects are gone', async () => {
    p = openPlatformDb(dir);
    const user = 'u1';
    p.db.prepare(`INSERT INTO users (id, email, name, password_hash, is_admin, disabled, created_at) VALUES (?, 'u1@x.test','N','h',0,0,1)`).run(user);
    const ws = new Workspaces(p, dir, now).create('A', user).id;
    const clients = new ServiceClients(p.db, key, now);
    const a = clients.create(ws, 'A', user, null).client.id;
    const b = clients.create(ws, 'B', user, null).client.id;
    const objects = new ServiceObjects(p.db, now);
    const proj = objects.add({ clientId: a, kind: 'project', externalRef: 'r1', workspaceId: ws, projectSlug: 'p1', internalId: 'p1' });
    const asset = objects.add({ clientId: a, kind: 'asset', externalRef: null, workspaceId: ws, projectSlug: 'p1', internalId: 'logo.png' });
    const job = objects.add({ clientId: a, kind: 'job', externalRef: null, workspaceId: ws, projectSlug: 'p1', internalId: 'job-1' });
    expect(asset.publicId).toMatch(/^a_/);
    expect(job.publicId).toMatch(/^j_/);
    expect(objects.get(a, 'project', proj.publicId)).toEqual(proj);
    expect(objects.get(a, 'asset', proj.publicId)).toBeNull();
    expect(objects.get(b, 'project', proj.publicId)).toBeNull();
    expect(objects.byRef(a, 'project', 'r1')?.publicId).toBe(proj.publicId);
    expect(objects.byRef(b, 'project', 'r1')).toBeNull();
    expect(objects.byInternal('asset', ws, 'p1', 'logo.png')?.publicId).toBe(asset.publicId);
    expect(objects.listForProject(a, 'p1').map((o) => o.publicId).sort()).toEqual([proj.publicId, asset.publicId, job.publicId].sort());
    expect(objects.listForProject(b, 'p1')).toEqual([]);
    expect(() => objects.add({ clientId: a, kind: 'project', externalRef: 'r1', workspaceId: ws, projectSlug: 'p2', internalId: 'p2' })).toThrow();
    objects.markPurged(asset.publicId);
    expect(objects.get(a, 'asset', asset.publicId)).toBeNull();
    expect(objects.byInternal('asset', ws, 'p1', 'logo.png')).toBeNull();
    expect(objects.listForProject(a, 'p1')).toHaveLength(2);
  });
});

describe('idempotency', () => {
  it('the same key and body answer the stored answer; another body is a conflict', async () => {
    const { A, B } = await setup();
    const h = { 'idempotency-key': 'k-1' };
    const first = await A('POST', '/_test/projects', { externalRef: 'post-1', name: 'One' }, h);
    expect(first.statusCode).toBe(201);
    const again = await A('POST', '/_test/projects', { externalRef: 'post-1', name: 'One' }, h);
    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual(first.json());
    expect(runs).toBe(1);
    expect((p.db.prepare(`SELECT COUNT(*) AS n FROM service_objects WHERE kind = 'project'`).get() as { n: number }).n).toBe(1);
    const other = await A('POST', '/_test/projects', { externalRef: 'post-1', name: 'Two' }, h);
    expect(other.statusCode).toBe(409);
    expect(other.json().error.code).toBe('idempotency-conflict');
    // Per client: another client's same key is its own.
    expect((await B('POST', '/_test/projects', { externalRef: 'post-1', name: 'One' }, h)).statusCode).toBe(201);
    expect(runs).toBe(2);
    // 4xx answers are stored too.
    const refused = await A('POST', '/_test/projects', { externalRef: 'r', name: 'refused' }, { 'idempotency-key': 'k-2' });
    expect(refused.statusCode).toBe(400);
    expect((await A('POST', '/_test/projects', { externalRef: 'r', name: 'refused' }, { 'idempotency-key': 'k-2' })).json()).toEqual(refused.json());
    expect(runs).toBe(3);
    // Kept 24 h: after that the key runs again.
    clock += 24 * HOUR + 1000;
    expect((await A('POST', '/_test/projects', { externalRef: 'post-9', name: 'One' }, h)).statusCode).toBe(201);
    expect(runs).toBe(4);
  });

  it('two concurrent requests with one key: one is in progress', async () => {
    const { A } = await setup();
    let open!: () => void;
    gate = new Promise<void>((r) => { open = r; });
    const h = { 'idempotency-key': 'k-slow' };
    const first = A('POST', '/_test/projects', { externalRef: 's', name: 'slow' }, h);
    await new Promise((r) => setTimeout(r, 20));
    const second = await A('POST', '/_test/projects', { externalRef: 's', name: 'slow' }, h);
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe('idempotency-in-progress');
    open();
    expect((await first).statusCode).toBe(201);
    expect(runs).toBe(1);
  });

  it('a 500 answer is not stored: the retry runs again', async () => {
    const { A } = await setup();
    const h = { 'idempotency-key': 'k-flaky' };
    const failed = await A('POST', '/_test/flaky', {}, h);
    expect(failed.statusCode).toBe(500);
    expect(failed.json().error.code).toBe('internal');
    expect(failed.body).not.toContain('boom');
    const retried = await A('POST', '/_test/flaky', {}, h);
    expect(retried.statusCode).toBe(200);
    expect(retried.json()).toEqual({ flaky: 2 });
  });

  it('a conflict and a budget-exceeded answer are not stored: the retry runs again', async () => {
    const { A } = await setup();
    const h = { 'idempotency-key': 'k-busy' };
    expect((await A('POST', '/_test/busy', {}, h)).json().error.code).toBe('conflict');
    expect((await A('POST', '/_test/busy', {}, h)).json().error.code).toBe('budget-exceeded');
    const third = await A('POST', '/_test/busy', {}, h);
    expect(third.statusCode).toBe(200);
    expect((await A('POST', '/_test/busy', {}, h)).json()).toEqual({ busy: 3 });
    expect(busy).toBe(3);
  });

  it('a permanent 409 (external-ref-taken) is stored: the retry answers it without running again', async () => {
    const { A } = await setup();
    const h = { 'idempotency-key': 'k-taken' };
    const first = await A('POST', '/_test/taken', {}, h);
    expect(first.statusCode).toBe(409);
    expect(first.json().error.code).toBe('external-ref-taken');
    const before = taken;
    const second = await A('POST', '/_test/taken', {}, h);
    expect(second.json().error.code).toBe('external-ref-taken');
    expect(taken).toBe(before);
  });

  it('a malformed key is refused; the sweep removes keys older than 24 h', async () => {
    const { A, a } = await setup();
    expect((await A('POST', '/_test/projects', { externalRef: 'x', name: 'x' }, { 'idempotency-key': 'x'.repeat(256) })).statusCode).toBe(400);
    await A('POST', '/_test/projects', { externalRef: 'y', name: 'y' }, { 'idempotency-key': 'old' });
    clock += 23 * HOUR;
    await A('POST', '/_test/projects', { externalRef: 'z', name: 'z' }, { 'idempotency-key': 'new' });
    clock += 2 * HOUR;
    expect(new SvcIdempotency(p.db, now).sweep()).toBe(1);
    expect((p.db.prepare('SELECT key FROM svc_idempotency WHERE client_id = ?').all(a.client.id) as Array<{ key: string }>).map((r) => r.key)).toEqual(['new']);
  });
});

describe('limits and errors', () => {
  it('rate limit: the 61st request in a minute is refused', async () => {
    const { A, B } = await setup();
    for (let i = 0; i < 60; i++) expect((await A('GET', '/ping')).statusCode).toBe(200);
    const over = await A('GET', '/ping');
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe('rate-limited');
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    expect((await B('GET', '/ping')).statusCode).toBe(200);
    clock += MINUTE;
    expect((await A('GET', '/ping')).statusCode).toBe(200);
  });

  it('a route\'s own body limit: 1.5 MB passes, 3 MB is 413 invalid-request', async () => {
    const { A } = await setup();
    const ok = await A('POST', '/_test/big', { pad: 'x'.repeat(1.5 * 1024 * 1024) });
    expect(ok.statusCode).toBe(200);
    const over = await A('POST', '/_test/big', { pad: 'x'.repeat(3 * 1024 * 1024) });
    expect(over.statusCode).toBe(413);
    expect(over.json().error.code).toBe('invalid-request');
    // the other routes keep the default limit
    expect((await A('POST', '/_test/projects', { externalRef: 'x', name: 'x'.repeat(1.5 * 1024 * 1024) })).statusCode).toBe(413);
  });

  it('idempotency: false refuses an Idempotency-Key and does not run the handler', async () => {
    const { A } = await setup();
    const res = await A('POST', '/_test/big', {}, { 'idempotency-key': 'k1' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toEqual({ code: 'invalid-request', message: 'Idempotency-Key is not accepted on this route: a retry is a new call.' });
    expect(big).toBe(0);
    expect((await A('POST', '/_test/big', {})).statusCode).toBe(200);
    expect((await A('POST', '/_test/big', {})).json()).toEqual({ big: 2 });
  });

  it('ownRateLimit: the route skips the 60-a-minute limiter, a normal route does not', async () => {
    const { A } = await setup();
    for (let i = 0; i < 70; i++) expect((await A('POST', '/_test/big', {})).statusCode).toBe(200);
    for (let i = 0; i < 60; i++) expect((await A('GET', '/ping')).statusCode).toBe(200);
    expect((await A('GET', '/ping')).statusCode).toBe(429);
  });

  it('maps the inner calls\' refusals to the service codes', () => {
    const code = (e: unknown) => { const s = toSvcError(e); return [s.status, s.code]; };
    expect(code(new McpToolError(404, 'not-found', 'gone'))).toEqual([404, 'not-found']);
    expect(code(new McpToolError(400, 'error', 'bad'))).toEqual([400, 'invalid-request']);
    expect(code(new McpToolError(422, 'error', 'bad'))).toEqual([422, 'invalid-request']);
    expect(code(new McpToolError(403, 'role', 'no'))).toEqual([403, 'forbidden']);
    expect(code(new McpToolError(409, 'budget-exceeded', 'cap'))).toEqual([409, 'budget-exceeded']);
    expect(code(new McpToolError(409, 'error', 'busy'))).toEqual([409, 'conflict']);
    expect(code(new McpToolError(423, 'locked', 'held'))).toEqual([423, 'conflict']);
    expect(code(new McpToolError(429, 'rate-limited', 'slow'))).toEqual([429, 'rate-limited']);
    expect(code(new McpToolError(503, 'error', 'OpenAI said no'))).toEqual([502, 'provider-error']);
    expect(code(new McpToolError(500, 'internal', 'x'))).toEqual([500, 'internal']);
    expect(code(new Error('x'))).toEqual([500, 'internal']);
    expect(code(new SvcError(404, 'purged', 'gone for good'))).toEqual([404, 'purged']);
    expect(toSvcError(new McpToolError(404, 'not-found', 'projects/brand-site is missing')).message).not.toContain('brand-site');
  });

  it('maps a ProviderError to provider-error, timeout or rate-limited', () => {
    const m = (e: unknown) => { const s = toSvcError(e); return [s.status, s.code, s.extra, s.retryAfterSec]; };
    expect(m(new ProviderError(504, 'slow', 504))).toEqual([504, 'timeout', undefined, undefined]);
    expect(m(new ProviderError(429, 'busy', 429, undefined, undefined, 7))).toEqual([429, 'rate-limited', { retryAfter: 7 }, 7]);
    expect(m(new ProviderError(429, 'busy', 429))).toEqual([429, 'rate-limited', undefined, undefined]);
    expect(m(new ProviderError(401, 'key', 401))).toEqual([502, 'provider-error', { providerStatus: 401 }, undefined]);
    expect(m(new ProviderError(413, 'big', 413))).toEqual([400, 'invalid-request', undefined, undefined]);
    expect(m(new ProviderError(500, 'oops', 500))).toEqual([502, 'provider-error', { providerStatus: 500 }, undefined]);
  });

  it('logs an internal error with its stack but never its message or cause', async () => {
    const lines: string[] = [];
    const setup2 = setup({ svcLog: (l) => { lines.push(l); } });
    const { A } = await setup2;
    const res = await A('GET', '/_test/leak');
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('internal');
    expect(lines.join()).toContain('Error');
    expect(lines.join()).not.toContain('MARKER');
    // The logger itself: the class and a short code, the frames, nothing else.
    const direct: string[] = [];
    svcLogError((l) => direct.push(l))(Object.assign(new Error('MARKER-SECRET-3\nsecond line'), { code: 'ECONNRESET', name: 'TypeError' }));
    expect(direct.join()).toContain('svc error: TypeError ECONNRESET');
    expect(direct.join()).not.toContain('MARKER');
    expect(direct.join()).not.toContain('second line');
  });

  it('svcLogError cuts the message off by position, not by pattern', () => {
    const out = (e: unknown) => { const l: string[] = []; svcLogError((x) => l.push(x))(e); return l.join('\n'); };
    const multi = out(new Error('a\n    at LEAK-1 (x)'));
    expect(multi).not.toContain('LEAK');
    expect(multi).toContain('    at ');
    expect(out(new Error(''))).toContain('    at ');
    const renamed = new Error('MARKER-4\n    at MARKER-5 (y)');
    renamed.name = 'Renamed';
    expect(out(renamed)).not.toContain('MARKER');
    const custom = new Error('MARKER-6');
    custom.stack = 'something else MARKER-X\n    at MARKER-7 (z)';
    expect(out(custom)).not.toContain('MARKER');
  });

  it('openapi.json lists every route', async () => {
    await setup();
    const res = await app.inject({ method: 'GET', url: '/api/svc/v1/openapi.json' });
    expect(res.statusCode).toBe(200);
    const doc = res.json() as { openapi: string; paths: Record<string, Record<string, unknown>> };
    expect(doc.openapi).toMatch(/^3\./);
    const listed = Object.entries(doc.paths).flatMap(([path, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${path}`)).sort();
    expect(listed).toEqual(svcRoutes().map((r) => `${r.method} ${openApiPath(r.path)}`).sort());
    expect(listed).toContain('GET /ping');
    expect(listed).toContain('GET /_test/projects/{p}');
    const post = doc.paths['/_test/projects']!.post as { requestBody?: unknown; parameters?: Array<{ name: string }> };
    expect(JSON.stringify(post.requestBody)).toContain('externalRef');
    expect(post.parameters?.map((x) => x.name)).toContain('Idempotency-Key');
    const big = doc.paths['/_test/big']!.post as { parameters?: Array<{ name: string }> };
    expect((big.parameters ?? []).map((x) => x.name)).not.toContain('Idempotency-Key');
  });
});

describe('the inner calls act as the client', () => {
  it('reach the client\'s own workspace core as the client\'s actor, audited as the client', async () => {
    const { ws, a, A } = await setup({ host: true });
    const made = await A('POST', '/_test/core/projects');
    expect(made.statusCode).toBe(201);
    const listed = await A('GET', '/_test/core/projects');
    expect(listed.statusCode).toBe(200);
    expect((listed.json() as Array<{ slug: string }>).map((x) => x.slug)).toContain(made.json().slug);
    const row = new AuditLog(p).query({ workspaceId: ws, action: 'core.request' }).entries[0]!;
    expect(row).toMatchObject({ actorType: 'client', actorId: `client:${a.client.id}`, actorLabel: 'Trion', client: 'service' });
  });

  it('reach nothing else: other workspaces, the platform\'s own routes, other prefixes', async () => {
    const { ws, other, A } = await setup({ host: true });
    for (const path of [`/api/w/${other}/projects`, `/api/w/${ws}/service-clients`, `/api/w/${ws}/budget`]) {
      const res = await A('GET', `/_test/core/raw?path=${encodeURIComponent(path)}`);
      expect(res.statusCode, path).toBe(404);
    }
    for (const path of ['/api/auth/me', '/api/admin/users']) {
      const res = await A('GET', `/_test/core/raw?path=${encodeURIComponent(path)}`);
      expect(res.statusCode, path).toBe(401);
    }
  });

  it('the internal header is refused without the boot secret', async () => {
    const { ws, a } = await setup();
    const res = await app.inject({ method: 'GET', url: `/api/w/${ws}/projects`, headers: { [SVC_INTERNAL_HEADER]: `guess.${a.client.id}` } });
    expect(res.statusCode).toBe(401);
  });
});
