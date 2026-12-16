// @vitest-environment node
/**
 * Deleting a project on the server (the core's `DELETE /api/projects/:slug`, through the platform's `ProjectRemovalHook`)
 * and the server admin's Cestino: `GET /api/admin/trash`, `POST /api/admin/trash/:id/restore`, `DELETE /api/admin/trash/:id`.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMessage } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git } from '../src/git.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import type { TrashedProject } from '../src/platform/project-trash.ts';
import { StorageService } from '../src/platform/storage/storage-service.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { MemoryObjectStore } from './helpers/memory-object-store.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const git = new Git();

let dir: string;
let app: FastifyInstance;
let host: WorkspaceHost;
let p: PlatformDb;
let acc: Accounts;
let wss: Workspaces;

let key: Buffer;

/** A host and platform on `dir` (again, after a close: a restart); with `storage`, the workspaces are mirrored to its bucket. */
async function boot(storage?: StorageService) {
  host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key, ...(storage ? { storage } : {}),
    baseDeps: {
      git, runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
      sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
    },
  });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: () => {}, ...(storage ? { storage } : {}) });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-trash-routes-'));
  key = randomBytes(32);
  p = openPlatformDb(dir);
  acc = new Accounts(p, key);
  wss = new Workspaces(p, dir);
  await boot();
});
afterEach(async () => {
  await app?.close();
  try { p.close(); } catch { /* the app closed it */ }
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
async function makeUser(name: string, isAdmin = false) {
  const email = `t${++n}@x.test`;
  const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
  return (await acc.acceptInvite(token, { name, password: PW })).user;
}
async function as(email: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: `10.4.0.${n + 1}` });
  const cookie = String(res.headers['set-cookie']).split(';')[0]!;
  return (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, payload: payload as object, headers: { cookie } });
}

async function setup() {
  const boss = await makeUser('Boss', true);
  const ws = wss.create('A', boss.id);
  const wendy = await makeUser('Wendy');
  const mel = await makeUser('Mel');
  wss.setMember(ws.id, wendy.id, 'admin', { isServerAdmin: true });
  wss.setMember(ws.id, mel.id, 'member', { isServerAdmin: true });
  const w = `/api/w/${ws.id}`;
  const callWendy = await as(wendy.email);
  const created = await callWendy('POST', `${w}/projects`, { name: 'Acme' });
  expect(created.statusCode, created.body).toBeLessThan(300);
  return { ws, w, wendy, callBoss: await as(boss.email), callWendy, callMel: await as(mel.email) };
}

const slugs = async (call: Awaited<ReturnType<typeof as>>, w: string) =>
  ((await call('GET', `${w}/projects`)).json() as Array<{ slug: string }>).map((x) => x.slug);

const audits = () => p.db.prepare("SELECT action, target, actor_label, details_json FROM audit_log WHERE action LIKE 'project.%' ORDER BY id")
  .all() as Array<{ action: string; target: string | null; actor_label: string; details_json: string | null }>;

describe('deleting a project and the Cestino', () => {
  it('a workspace admin deletes; the server admin sees it in the Cestino, restores it, and a member or workspace admin cannot', async () => {
    const { ws, w, wendy, callBoss, callWendy, callMel } = await setup();
    expect((await callMel('DELETE', `${w}/projects/acme`)).statusCode).toBe(403);

    const del = await callWendy('DELETE', `${w}/projects/acme`);
    expect(del.statusCode, del.body).toBe(200);
    const { recordId } = del.json() as { recordId: string };
    expect(await slugs(callWendy, w)).not.toContain('acme');

    expect((await callWendy('GET', '/api/admin/trash')).statusCode).toBe(403);
    expect((await callWendy('POST', `/api/admin/trash/${recordId}/restore`)).statusCode).toBe(403);
    expect((await callWendy('DELETE', `/api/admin/trash/${recordId}`, { name: 'Acme' })).statusCode).toBe(403);

    const list = await callBoss('GET', '/api/admin/trash');
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([expect.objectContaining({
      id: recordId, workspaceId: ws.id, workspaceName: 'A', slug: 'acme', name: 'Acme', deletedBy: wendy.email,
    } satisfies Partial<TrashedProject>)]);

    const heard: ServerMessage[] = [];
    host.subscribe(ws.id, (m) => heard.push(m));
    const restored = await callBoss('POST', `/api/admin/trash/${recordId}/restore`);
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json()).toEqual({ workspaceId: ws.id, slug: 'acme' });
    expect(heard).toContainEqual({ type: 'project', project: 'acme' });
    expect(await slugs(callWendy, w)).toContain('acme');
    expect((await callBoss('GET', '/api/admin/trash')).json()).toEqual([]);
    expect((await callBoss('POST', `/api/admin/trash/${recordId}/restore`)).statusCode).toBe(404);
  });

  it('a permanent delete needs the project name: 400 otherwise, 204 and an empty Cestino with it; the audit has the three actions', async () => {
    const { ws, w, wendy, callBoss, callWendy } = await setup();
    const first = (await callWendy('DELETE', `${w}/projects/acme`)).json() as { recordId: string };
    const restored = await callBoss('POST', `/api/admin/trash/${first.recordId}/restore`);
    expect(restored.statusCode, restored.body).toBe(200);
    const { recordId } = (await callWendy('DELETE', `${w}/projects/acme`)).json() as { recordId: string };

    const wrong = await callBoss('DELETE', `/api/admin/trash/${recordId}`, { name: 'acme' });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json()).toMatchObject({ code: 'name-mismatch' });
    expect((await callBoss('DELETE', `/api/admin/trash/${recordId}`, {})).statusCode).toBe(400);
    const purged = await callBoss('DELETE', `/api/admin/trash/${recordId}`, { name: 'Acme' });
    expect(purged.statusCode, purged.body).toBe(204);
    expect((await callBoss('GET', '/api/admin/trash')).json()).toEqual([]);

    const boss = acc.listUsers().find((u) => u.isAdmin)!;
    expect(audits().map((a) => ({ ...a, details: a.details_json && JSON.parse(a.details_json) }))).toEqual([
      expect.objectContaining({ action: 'project.deleted', target: 'acme', actor_label: wendy.email, details: { recordId: first.recordId, name: 'Acme' } }),
      expect.objectContaining({ action: 'project.restored', target: 'acme', actor_label: boss.email, details: { recordId: first.recordId, slug: 'acme' } }),
      expect.objectContaining({ action: 'project.deleted', target: 'acme', actor_label: wendy.email, details: { recordId, name: 'Acme' } }),
      expect.objectContaining({ action: 'project.purged', target: 'acme', actor_label: boss.email, details: { recordId, name: 'Acme' } }),
    ]);
    expect(p.db.prepare("SELECT DISTINCT workspace_id FROM audit_log WHERE action LIKE 'project.%'").all()).toEqual([{ workspace_id: ws.id }]);
  });

  it('a restore whose workspace cannot be built (its folders not hydrated) answers 503 and touches nothing', async () => {
    const { ws, w, callBoss, callWendy } = await setup();
    const { recordId } = (await callWendy('DELETE', `${w}/projects/acme`)).json() as { recordId: string };
    const folder = (p.db.prepare('SELECT folder FROM project_trash WHERE id = ?').get(recordId) as { folder: string }).folder;
    const get = vi.spyOn(host, 'get').mockRejectedValueOnce(new Error('bucket down'));
    const res = await callBoss('POST', `/api/admin/trash/${recordId}/restore`);
    expect(res.statusCode, res.body).toBe(503);
    expect(res.json()).toMatchObject({ code: 'workspaces-unavailable' });
    expect(get).toHaveBeenCalledWith(ws.id);
    expect((await callBoss('GET', '/api/admin/trash')).json()).toEqual([expect.objectContaining({ id: recordId })]);
    expect(existsSync(join(folder, 'acme'))).toBe(true);
    expect(existsSync(join(dir, 'workspaces', ws.id, 'projects', 'acme'))).toBe(false);
    expect(audits().map((a) => a.action)).toEqual(['project.deleted']);
  });

  it('a restore into a workspace that is only in the bucket brings the workspace back first, then the project', { timeout: 60_000 }, async () => {
    await app.close();
    const bucket = new MemoryObjectStore();
    const quiet = { log: () => {}, debounceMs: 3_600_000, scanIntervalMs: 3_600_000 };
    const storage = new StorageService({ store: bucket, dataDir: dir, git, ...quiet });
    await boot(storage);
    const { ws, w, callWendy } = await setup();
    expect((await callWendy('POST', `${w}/projects`, { name: 'Beta' })).statusCode).toBeLessThan(300);
    const { recordId } = (await callWendy('DELETE', `${w}/projects/acme`)).json() as { recordId: string };
    await storage.syncWorkspace(ws.id);
    await app.close();
    storage.close();

    // The disk loses the workspace: only the bucket has it (and Beta).
    rmSync(join(dir, 'workspaces', ws.id), { recursive: true, force: true });
    const storage2 = new StorageService({ store: bucket, dataDir: dir, git, ...quiet });
    await boot(storage2);
    const boss = acc.listUsers().find((u) => u.isAdmin)!;
    const callBoss = await as(boss.email);
    const restored = await callBoss('POST', `/api/admin/trash/${recordId}/restore`);
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json()).toEqual({ workspaceId: ws.id, slug: 'acme' });
    expect((await slugs(callBoss, w)).sort()).toEqual(['acme', 'beta']);
    await app.close();
    storage2.close();
  });
});
