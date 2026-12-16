// @vitest-environment node
/**
 * Server phase 4, Task 8 (spec §11): the lock routes of `/api/w/:id/locks`, the 423 a workspace core answers for a change
 * to a creative (or the brand kit) locked by someone else, and the `lock` events on the workspace's sockets.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROJECT_LOCK_SCOPE, type FormatPreset, type JobSummary, type LockView, type ServerMessage } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git } from '../src/git.ts';
import { t } from '../src/i18n.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { FONT } from './helpers/render-env.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const UI_ORIGIN = 'http://127.0.0.1:5996';
const brief = { goal: 'Lancio app', message: '', formats: ['instagram-post-1x1'], durationSec: 10, assets: [], notes: '' };

let dir: string;
let app: FastifyInstance;
let host: WorkspaceHost;
let p: PlatformDb;
let acc: Accounts;
let wss: Workspaces;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-lock-routes-'));
  const key = randomBytes(32);
  p = openPlatformDb(dir);
  acc = new Accounts(p, key);
  wss = new Workspaces(p, dir);
  host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key,
    baseDeps: {
      git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
      sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null,
      // The live preview's sessions (ruling T8-D test) check the page's origin.
      uiOrigins: () => [UI_ORIGIN],
    },
  });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: () => {} });
});
afterEach(async () => {
  await app?.close();
  p.close();
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
async function makeUser(name: string, isAdmin = false) {
  const email = `l${++n}@x.test`;
  const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
  return (await acc.acceptInvite(token, { name, password: PW })).user;
}
async function cookieOf(email: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: `10.2.0.${n + 1}` });
  return String(res.headers['set-cookie']).split(';')[0]!;
}
async function as(email: string) {
  const cookie = await cookieOf(email);
  return (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, payload: payload as object, headers: { cookie } });
}

async function setup() {
  const admin = await makeUser('Boss', true);
  const ws = wss.create('A', admin.id);
  const ann = await makeUser('Ann');
  const bob = await makeUser('Bob');
  const vic = await makeUser('Vic');
  const stranger = await makeUser('Stranger');
  wss.setMember(ws.id, ann.id, 'member', { isServerAdmin: true });
  wss.setMember(ws.id, bob.id, 'member', { isServerAdmin: true });
  wss.setMember(ws.id, vic.id, 'viewer', { isServerAdmin: true });
  const w = `/api/w/${ws.id}`;
  const callAnn = await as(ann.email);
  expect((await callAnn('POST', `${w}/projects`, { name: 'Acme' })).statusCode).toBeLessThan(300);
  const created = await callAnn('POST', `${w}/projects/acme/creatives`, { title: 'Promo', brief, generate: false });
  expect(created.statusCode, created.body).toBeLessThan(300);
  const slug = (created.json() as { slug: string }).slug;
  return { admin, ws, ann, bob, vic, stranger, w, slug, callAnn, callBob: await as(bob.email), callVic: await as(vic.email), callStranger: await as(stranger.email) };
}

const audits = () => p.db.prepare('SELECT action, target, details_json FROM audit_log WHERE action LIKE ? ORDER BY id').all('lock.%') as Array<{ action: string; target: string; details_json: string | null }>;

const waitFor = async (cond: () => boolean, ms = 5_000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('locks behind the platform', () => {
  it('a POST to a creative route by a non-holder answers 423 locked; by the holder passes; a free creative is taken implicitly', async () => {
    const { w, slug, callAnn, callBob } = await setup();
    // Creating it was no change to the creative itself: it is free until someone writes to it.
    expect((await callAnn('GET', `${w}/locks`)).json()).toEqual([]);
    // Ann edits: the free creative is hers now.
    const edit = await callAnn('PUT', `${w}/projects/acme/creatives/${slug}`, { title: 'Promo 2' });
    expect(edit.statusCode, edit.body).toBeLessThan(300);
    const list = (await callAnn('GET', `${w}/locks`)).json() as LockView[];
    expect(list).toEqual([expect.objectContaining({ project: 'acme', scope: slug, holder: { userId: expect.any(String), name: 'Ann' } })]);
    // Bob is refused on every change, before the core runs anything.
    for (const [method, url, body] of [
      ['PUT', `${w}/projects/acme/creatives/${slug}`, { title: 'Bob' }],
      ['POST', `${w}/projects/acme/creatives/${slug}/turns`, { prompt: 'ciao' }],
      ['DELETE', `${w}/projects/acme/creatives/${slug}`, undefined],
    ] as const) {
      const res = await callBob(method, url, body);
      expect(res.statusCode, `${method} ${url}`).toBe(423);
      // Task 9: with the holder's view, so the page names who edits and since when.
      expect(res.json()).toEqual({ code: 'locked', error: t().platform.lockedBy({ name: 'Ann' }), lock: expect.objectContaining({ project: 'acme', scope: slug, holder: expect.objectContaining({ name: 'Ann' }) }) });
    }
    expect((await callBob('GET', `${w}/projects/acme/creatives/${slug}`)).json().creative.title).toBe('Promo 2');
    // Ann still passes.
    expect((await callAnn('PUT', `${w}/projects/acme/creatives/${slug}`, { title: 'Promo 3' })).statusCode).toBeLessThan(300);
    // Bob's own lock on the project (brand kit) never blocks Ann's creative, and Ann's creative lock never blocks the brand.
    const brand = await callBob('PUT', `${w}/projects/acme/brand/guidelines`, { markdown: '# Bob' });
    expect(brand.statusCode).not.toBe(423);
    const brandAnn = await callAnn('PUT', `${w}/projects/acme/brand/guidelines`, { markdown: '# Ann' });
    expect(brandAnn.statusCode).toBe(423);
    expect(brandAnn.json().error).toBe(t().platform.lockedBy({ name: 'Bob' }));
    expect((await callAnn('PUT', `${w}/projects/acme/creatives/${slug}`, { title: 'Promo 4' })).statusCode).toBeLessThan(300);
  });

  it('final review B1: "Use as brand logo" also needs the project lock (it writes the brand kit)', async () => {
    const { w, slug, callAnn, callBob } = await setup();
    const url = `${w}/projects/acme/creatives/${slug}/versions/1/formats/instagram-post-1x1/use-as-brand-logo`;
    // Bob holds the brand kit; Ann holds her creative.
    expect((await callBob('POST', `${w}/locks`, { project: 'acme', scope: PROJECT_LOCK_SCOPE })).statusCode).toBe(200);
    expect((await callAnn('POST', `${w}/locks`, { project: 'acme', scope: slug })).statusCode).toBe(200);
    const refused = await callAnn('POST', url, {});
    expect(refused.statusCode).toBe(423);
    expect(refused.json()).toMatchObject({ code: 'locked', error: t().platform.lockedBy({ name: 'Bob' }), lock: { scope: PROJECT_LOCK_SCOPE } });
    // Bob holds the brand kit but not the creative: refused by Ann's creative lock.
    expect((await callBob('POST', url, {})).json()).toMatchObject({ code: 'locked', lock: { scope: slug } });
    // Once the brand kit is free, Ann passes the policy (the core answers: there is no version 1 here) and takes it.
    expect((await callBob('DELETE', `${w}/locks`, { project: 'acme', scope: PROJECT_LOCK_SCOPE })).statusCode).toBeLessThan(300);
    expect((await callAnn('POST', url, {})).statusCode).not.toBe(423);
    const locks = (await callAnn('GET', `${w}/locks`)).json() as LockView[];
    expect(locks).toEqual(expect.arrayContaining([expect.objectContaining({ scope: PROJECT_LOCK_SCOPE, holder: expect.objectContaining({ name: 'Ann' }) })]));
  });

  it('GET routes are never blocked; viewers never take locks', async () => {
    const { w, slug, callAnn, callVic } = await setup();
    expect((await callAnn('POST', `${w}/locks`, { project: 'acme', scope: slug })).statusCode).toBe(200);
    expect((await callVic('GET', `${w}/projects/acme/creatives/${slug}`)).statusCode).toBe(200);
    expect((await callVic('GET', `${w}/projects/acme/creatives/${slug}/conversation`)).statusCode).toBe(200);
    // Task 9: a viewer reads who holds what (the same views every workspace socket already carries), never takes one.
    const seen = await callVic('GET', `${w}/locks`);
    expect(seen.statusCode).toBe(200);
    expect((seen.json() as LockView[]).map((l) => l.holder.name)).toEqual(['Ann']);
    // Every other lock route refuses a viewer, and a free creative stays free.
    const free = { project: 'acme', scope: 'other' };
    for (const [method, url, body] of [
      ['POST', `${w}/locks`, free],
      ['POST', `${w}/locks/heartbeat`, { ...free, active: true }],
      ['DELETE', `${w}/locks`, free],
      ['POST', `${w}/locks/takeover`, { project: 'acme', scope: slug }],
      ['POST', `${w}/locks/takeover/answer`, { project: 'acme', scope: slug, give: true }],
    ] as const) {
      const res = await callVic(method, url, body);
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(res.json().code).toBe('role');
    }
    // A viewer's change is refused by role, never by (nor taking) a lock.
    expect((await callVic('PUT', `${w}/projects/acme/creatives/other`, { title: 'x' })).statusCode).toBe(403);
    expect(((await callAnn('GET', `${w}/locks`)).json() as LockView[]).map((l) => l.scope)).toEqual([slug]);
  });

  it('the lock routes: take, 423 with the holder\'s view, heartbeat, takeover and answer, release; strangers 404', async () => {
    const { w, slug, ws, callAnn, callBob, callStranger } = await setup();
    const target = { project: 'acme', scope: slug };
    expect((await callStranger('GET', `${w}/locks`)).statusCode).toBe(404);
    expect((await callAnn('POST', `${w}/locks`, { project: '../x', scope: slug })).statusCode).toBe(400);
    expect((await callAnn('POST', `${w}/locks`, { project: 'acme', scope: 'a/b' })).statusCode).toBe(400);
    const taken = await callAnn('POST', `${w}/locks`, target);
    expect(taken.statusCode, taken.body).toBe(200);
    expect(taken.json()).toMatchObject({ ...target, holder: { name: 'Ann' }, takeover: null, agentRunning: false });
    const refused = await callBob('POST', `${w}/locks`, target);
    expect(refused.statusCode).toBe(423);
    expect(refused.json()).toMatchObject({ code: 'locked', error: t().platform.lockedBy({ name: 'Ann' }), lock: { holder: { name: 'Ann' } } });
    expect((await callAnn('POST', `${w}/locks/heartbeat`, { ...target, active: true })).statusCode).toBe(200);
    expect((await callBob('POST', `${w}/locks/heartbeat`, { ...target, active: true })).statusCode).toBe(423);
    const asked = await callBob('POST', `${w}/locks/takeover`, target);
    expect(asked.statusCode, asked.body).toBe(200);
    expect(asked.json().takeover).toMatchObject({ name: 'Bob' });
    expect((await callBob('POST', `${w}/locks/takeover/answer`, { ...target, give: true })).statusCode).toBe(409);
    const given = await callAnn('POST', `${w}/locks/takeover/answer`, { ...target, give: true });
    expect(given.statusCode, given.body).toBe(200);
    expect(given.json().holder.name).toBe('Bob');
    expect((await callAnn('PUT', `${w}/projects/acme/creatives/${slug}`, { title: 'x' })).statusCode).toBe(423);
    expect((await callBob('DELETE', `${w}/locks`, target)).statusCode).toBe(200);
    expect((await callAnn('GET', `${w}/locks`)).json()).toEqual([]);
    expect(host.locks.list(ws.id)).toEqual([]);
  });

  it('a take, heartbeat or takeover on a project that does not exist (deleted) answers 404 and creates no lock', async () => {
    const { w, slug, ws, callAnn } = await setup();
    const target = { project: 'acme', scope: slug };
    expect((await callAnn('POST', `${w}/locks`, target)).statusCode).toBe(200);
    // The project goes (as a delete moves its folder to the trash, which also drops its locks).
    rmSync(join(dir, 'workspaces', ws.id, 'projects', 'acme'), { recursive: true, force: true });
    p.db.prepare('DELETE FROM creative_locks WHERE workspace_id = ?').run(ws.id);
    for (const [url, body] of [
      [`${w}/locks/heartbeat`, { ...target, active: true }],
      [`${w}/locks`, target],
      [`${w}/locks/takeover`, target],
      [`${w}/locks`, { project: 'never', scope: slug }],
    ] as const) {
      const res = await callAnn('POST', url, body);
      expect(res.statusCode, url).toBe(404);
      expect(res.json().code, url).toBe('not-found');
    }
    expect(host.locks.list(ws.id)).toEqual([]);
  });

  it('every change broadcasts a lock message on the workspace sockets and writes its audit entry', async () => {
    const { w, slug, ws, ann, vic, callAnn, callBob } = await setup();
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    host.setPlatformPort(Number(new URL(address).port));
    const base = address.replace('http', 'ws');
    // A viewer sees the changes live too.
    const sock = new WebSocket(`${base}/api/w/${ws.id}/events`, { headers: { cookie: await cookieOf(vic.email) } });
    const messages: ServerMessage[] = [];
    sock.on('message', (d) => messages.push(JSON.parse(String(d))));
    await new Promise<void>((resolve, reject) => { sock.once('open', () => resolve()); sock.once('error', reject); });
    const lockMessages = () => messages.filter((m): m is Extract<ServerMessage, { type: 'lock' }> => m.type === 'lock');
    const target = { project: 'acme', scope: slug };

    await callAnn('POST', `${w}/locks`, target);
    await waitFor(() => lockMessages().length === 1);
    expect(lockMessages()[0]).toMatchObject({ type: 'lock', project: 'acme', scope: slug, lock: { holder: { userId: ann.id, name: 'Ann' } } });
    await callBob('POST', `${w}/locks/takeover`, target);
    await waitFor(() => lockMessages().length === 2);
    expect(lockMessages()[1]!.lock?.takeover?.name).toBe('Bob');
    await callAnn('POST', `${w}/locks/takeover/answer`, { ...target, give: false });
    await waitFor(() => lockMessages().length === 3);
    expect(lockMessages()[2]!.lock?.takeover).toBeNull();
    await callAnn('DELETE', `${w}/locks`, target);
    await waitFor(() => lockMessages().length === 4);
    expect(lockMessages()[3]!.lock).toBeNull();
    // An implicit take through a change is broadcast too.
    expect((await callBob('PUT', `${w}/projects/acme/creatives/${slug}`, { title: 'B' })).statusCode).toBeLessThan(300);
    await waitFor(() => lockMessages().length === 5);
    expect(lockMessages()[4]!.lock?.holder.name).toBe('Bob');
    // No email in any lock message.
    expect(JSON.stringify(lockMessages())).not.toContain('@x.test');

    expect(audits().map((a) => a.action)).toEqual(['lock.taken', 'lock.takeover.requested', 'lock.takeover.answered', 'lock.released', 'lock.taken']);
    expect(audits().every((a) => a.target === `acme/${slug}`)).toBe(true);
    sock.close();
  });

  it('removing a member releases their locks', async () => {
    const { w, slug, ann, callAnn, admin } = await setup();
    await callAnn('POST', `${w}/locks`, { project: 'acme', scope: slug });
    await callAnn('POST', `${w}/locks`, { project: 'acme', scope: '@project' });
    expect((await callAnn('GET', `${w}/locks`)).json()).toHaveLength(2);
    const callAdmin = await as(admin.email);
    expect((await callAdmin('DELETE', `${w}/members/${ann.id}`)).statusCode).toBe(200);
    expect((await callAdmin('GET', `${w}/locks`)).json()).toEqual([]);
    expect(audits().filter((a) => a.action === 'lock.released').map((a) => JSON.parse(a.details_json!).reason)).toEqual(['access-removed', 'access-removed']);
  });

  it('disabling a user, or making them a viewer, releases their locks', async () => {
    const { w, slug, ws, ann, bob, callAnn, callBob, admin } = await setup();
    await callAnn('POST', `${w}/locks`, { project: 'acme', scope: slug });
    await callBob('POST', `${w}/locks`, { project: 'acme', scope: '@project' });
    const callAdmin = await as(admin.email);
    expect((await callAdmin('PUT', `/api/admin/users/${ann.id}`, { disabled: true })).statusCode).toBe(200);
    expect(host.locks.list(ws.id).map((l) => l.scope)).toEqual(['@project']);
    expect((await callAdmin('PUT', `${w}/members/${bob.id}`, { role: 'viewer' })).statusCode).toBe(200);
    expect(host.locks.list(ws.id)).toEqual([]);
  });

  it('a variant shares its host creative\'s lock (ruling T8-A)', async () => {
    const { w, slug, callAnn, callBob } = await setup();
    expect((await callAnn('POST', `${w}/locks`, { project: 'acme', scope: slug })).statusCode).toBe(200);
    // Refused by the lock before the core looks for the variant.
    const res = await callBob('PUT', `${w}/projects/acme/creatives/${slug}~b`, { title: 'x' });
    expect(res.statusCode).toBe(423);
    expect(res.json().error).toBe(t().platform.lockedBy({ name: 'Ann' }));
    // Asking for the variant's lock is asking for the host's.
    expect((await callBob('POST', `${w}/locks`, { project: 'acme', scope: `${slug}~b` })).statusCode).toBe(423);
    const mine = await callAnn('POST', `${w}/locks`, { project: 'acme', scope: `${slug}~b` });
    expect(mine.json()).toMatchObject({ scope: slug, holder: { name: 'Ann' } });
  });
});

describe('the live preview is look-only (ruling T8-D)', { timeout: 120_000 }, () => {
  const PRESETS: FormatPreset[] = [{ id: 'test-wide', channel: 'Test', name: 'Wide', width: 320, height: 180, kind: 'video', extensions: ['mp4'] }];
  afterEach(() => { for (const k of ['FAKE_CLAUDE_SCENARIO', 'FAKE_CLAUDE_FONT']) delete process.env[k]; });

  it('a non-holder opens and closes a preview session; a preview never takes a lock; export/prepare stays locked', async () => {
    process.env.FAKE_CLAUDE_SCENARIO = 'composition';
    process.env.FAKE_CLAUDE_FONT = FONT;
    const { w, callAnn, callBob } = await setup();
    expect((await callAnn('PUT', `${w}/formats`, { presets: PRESETS })).statusCode).toBe(200);
    const created = await callAnn('POST', `${w}/projects/acme/creatives`, {
      title: 'Launch', generate: true, brief: { goal: 'g', message: '', formats: ['test-wide'], durationSec: 4, assets: [], notes: '' },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = (created.json().job as JobSummary).id;
    const v = created.json().slug as string;
    for (let i = 0; i < 3000; i++) {
      const j = ((await callAnn('GET', `${w}/jobs`)).json() as JobSummary[]).find((x) => x.id === id);
      if (j && j.state !== 'queued' && j.state !== 'running') { expect(j.state, j.error).toBe('succeeded'); break; }
      await new Promise((res) => setTimeout(res, 20));
    }
    const previewUrl = `${w}/projects/acme/creatives/${v}/versions/1/preview-session`;
    // Nobody holds it: Bob's preview takes no lock.
    const free = await callBob('POST', previewUrl, { format: 'test-wide', parentOrigin: UI_ORIGIN });
    expect(free.statusCode, free.body).toBe(200);
    expect((await callBob('GET', `${w}/locks`)).json()).toEqual([]);
    // Ann holds it: Bob still opens and closes a session.
    expect((await callAnn('POST', `${w}/locks`, { project: 'acme', scope: v })).statusCode).toBe(200);
    const opened = await callBob('POST', previewUrl, { format: 'test-wide', parentOrigin: UI_ORIGIN });
    expect(opened.statusCode, opened.body).toBe(200);
    const token = (opened.json() as { token: string }).token;
    const closed = await callBob('DELETE', `${previewUrl}/${token}`);
    expect(closed.statusCode, closed.body).toBe(200);
    // export/prepare starts renders (writes outputs): locked like every render.
    expect((await callBob('POST', `${w}/projects/acme/creatives/${v}/export/prepare`, { picks: [] })).statusCode).toBe(423);
    expect(((await callBob('GET', `${w}/locks`)).json() as LockView[]).map((l) => l.holder.name)).toEqual(['Ann']);
  });
});
