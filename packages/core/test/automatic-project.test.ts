// @vitest-environment node
/**
 * Service API phase 1, Task 3: an automatic project is made only by a service client, never exists for a person's request,
 * and is never archived or trashed (Task 8 purges it).
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git } from '../src/git.ts';
import { NoMediaTools } from '../src/media/media-tools.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { ServiceClients } from '../src/platform/svc/clients.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { AUTOMATIC_MEDIA_IGNORE } from '../src/project-template.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
let dir: string;
let p: PlatformDb;
let app: FastifyInstance;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ms-automatic-')); });
afterEach(async () => {
  await app?.close();
  p?.close();
  app = undefined as never;
  p = undefined as never;
  rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  const key = randomBytes(32);
  p = openPlatformDb(dir);
  const host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key,
    baseDeps: {
      git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
      sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [], media: NoMediaTools,
    },
  });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: () => {} });
  const acc = new Accounts(p, key);
  const { token } = acc.createInvite({ email: 'u@x.test', isAdmin: true, createdBy: null });
  const user = (await acc.acceptInvite(token, { name: 'N', password: PW })).user;
  const ws = new Workspaces(p, dir).create('A', user.id).id;
  const clients = new ServiceClients(p.db, key);
  const a = clients.create(ws, 'Trion', user.id, null);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: user.email, password: PW } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const person = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url: `/api/w/${ws}${url}`, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const A = (method: 'GET' | 'POST', url: string, payload?: unknown) =>
    app.inject({ method, url: `/api/svc/v1${url}`, headers: { authorization: `Bearer ${a.key}` }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  return { ws, a, person, A };
}

describe('automatic projects', () => {
  it('a workspace project is never automatic: the core route with `automatic` from a person answers 400', async () => {
    const { a, person } = await setup();
    const res = await person('POST', '/projects', { name: 'Mine', automatic: { clientId: a.client.id } });
    expect(res.statusCode, res.body).toBe(400);
    const plain = await person('POST', '/projects', { name: 'Mine' });
    expect(plain.statusCode, plain.body).toBe(201);
    expect(plain.json().project.automatic).toBeUndefined();
  });

  it('a person cannot make an existing project automatic', async () => {
    const { person } = await setup();
    const made = (await person('POST', '/projects', { name: 'Mine' })).json();
    await person('PUT', `/projects/${made.slug}`, { name: 'Mine', automatic: { clientId: 'x' } });
    expect((await person('GET', `/projects/${made.slug}`)).json().project.automatic).toBeUndefined();
  });

  it('is marked with its client and the media ignore lines are case-insensitive brackets', async () => {
    const { a, A, person } = await setup();
    const made = await A('POST', '/projects', { externalRef: 'x', name: 'Auto' });
    const list = (await person('GET', '/projects')).json() as Array<{ project: { automatic?: { clientId: string }; name: string } }>;
    expect(list.find((x) => x.project.name === 'Auto')?.project.automatic).toEqual({ clientId: a.client.id });
    expect(made.statusCode).toBe(201);
    expect(AUTOMATIC_MEDIA_IGNORE).toContain('*.[pP][nN][gG]');
    expect(AUTOMATIC_MEDIA_IGNORE).toContain('*.[wW][oO][fF][fF]2');
    expect(AUTOMATIC_MEDIA_IGNORE).toContain('*.[mM]4[vV]');
  });

  it('is never archived or deleted, even by a person; an ordinary project still can be archived', async () => {
    const { A, person } = await setup();
    await A('POST', '/projects', { externalRef: 'x', name: 'Auto' });
    const auto = ((await person('GET', '/projects')).json() as Array<{ slug: string; project: { automatic?: unknown } }>).find((x) => x.project.automatic)!;
    const archive = await person('POST', `/projects/${auto.slug}/archive`);
    expect(archive.statusCode, archive.body).toBe(409);
    expect(archive.json().code).toBe('automatic-project');
    const del = await person('DELETE', `/projects/${auto.slug}`);
    expect(del.statusCode, del.body).toBe(409);
    expect(del.json().code).toBe('automatic-project');
    expect((await person('GET', `/projects/${auto.slug}`)).json().project.archivedAt).toBeUndefined();
    const plain = (await person('POST', '/projects', { name: 'Plain' })).json();
    expect((await person('POST', `/projects/${plain.slug}/archive`)).statusCode).toBe(200);
  });
});
