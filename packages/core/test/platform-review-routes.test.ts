// @vitest-environment node
/**
 * Server phase 5, Task 3: the team's review link routes (`/api/w/:id/review/:project/:scope…`): a member creates the link,
 * sets it read-only, disables it, regenerates its token and answers a client's note; a viewer reads; each change is
 * audited (by link id, never by token) and broadcast as `{ type: 'review', event: 'link' }`.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlatformActor, ReviewFile, ReviewLinkView, ReviewRoundView, ServerMessage } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git } from '../src/git.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import type { StorageService } from '../src/platform/storage/storage-service.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const ORIGIN = 'https://studio.example.test';
const brief = { goal: 'Lancio app', message: '', formats: ['instagram-post-1x1'], durationSec: 10, assets: [], notes: '' };
const file = (key: string): ReviewFile => ({ key, format: key, locale: null, kind: 'video', name: `${key}.mp4`, width: 1080, height: 1920, durationSec: 12, sha256: 'a'.repeat(64) });

let dir: string;
let app: FastifyInstance;
let host: WorkspaceHost;
let p: PlatformDb;
let acc: Accounts;
let wss: Workspaces;
let logged: unknown[];
/** Final review A-I1: how many times a review write asked for a database backup soon (a stand-in for the mirror). */
let backups: number;
const fakeStorage = () => ({
  scheduleBackup: () => { backups += 1; }, markDirty: () => {}, status: () => ({ configured: false }), close: () => {},
}) as unknown as StorageService;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-review-routes-'));
  const key = randomBytes(32);
  p = openPlatformDb(dir);
  acc = new Accounts(p, key);
  wss = new Workspaces(p, dir);
  logged = [];
  backups = 0;
  host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key,
    baseDeps: {
      git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
      sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
    },
  });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, origin: ORIGIN, workspaceHost: host, storage: fakeStorage(), logError: (e) => logged.push(e) });
});
afterEach(async () => {
  await app?.close();
  p.close();
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
async function makeUser(name: string, isAdmin = false) {
  const email = `r${++n}@x.test`;
  const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
  return (await acc.acceptInvite(token, { name, password: PW })).user;
}
async function as(email: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: `10.3.0.${n + 1}` });
  const cookie = String(res.headers['set-cookie']).split(';')[0]!;
  return (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, payload: payload as object, headers: { cookie } });
}

async function setup() {
  const admin = await makeUser('Boss', true);
  const ws = wss.create('A', admin.id);
  const ann = await makeUser('Ann');
  const vic = await makeUser('Vic');
  const stranger = await makeUser('Stranger');
  wss.setMember(ws.id, ann.id, 'member', { isServerAdmin: true });
  wss.setMember(ws.id, vic.id, 'viewer', { isServerAdmin: true });
  const w = `/api/w/${ws.id}`;
  const callAnn = await as(ann.email);
  expect((await callAnn('POST', `${w}/projects`, { name: 'Acme' })).statusCode).toBeLessThan(300);
  const created = await callAnn('POST', `${w}/projects/acme/creatives`, { title: 'Promo', brief, generate: false });
  expect(created.statusCode, created.body).toBeLessThan(300);
  const slug = (created.json() as { slug: string }).slug;
  const sent: ServerMessage[] = [];
  host.subscribe(ws.id, (m) => { sent.push(m); });
  return { ws, ann, w, slug, sent, base: `${w}/review/acme/${slug}`, callAnn, callVic: await as(vic.email), callStranger: await as(stranger.email) };
}

const audits = () => p.db.prepare(`SELECT action, actor_type, actor_label, target, details_json FROM audit_log WHERE action LIKE 'review.%' ORDER BY id`)
  .all() as Array<{ action: string; actor_type: string; actor_label: string; target: string; details_json: string | null }>;
const tokenOf = (url: string) => /\/r\/([A-Za-z0-9_-]{43})$/.exec(url)![1]!;

describe('team review routes', () => {
  it('a member creates, sets read-only, disables, regenerates; a viewer reads but gets 403 on writes; each writes its audit entry and broadcasts link', async () => {
    const { ws, base, slug, sent, callAnn, callVic, callStranger } = await setup();

    expect((await callAnn('GET', base)).json()).toBeNull();
    const created = await callAnn('POST', `${base}/link`, { locale: 'it' });
    expect(created.statusCode, created.body).toBe(200);
    const link = created.json() as ReviewLinkView;
    expect(link).toMatchObject({ status: 'open', locale: 'it', rounds: [] });
    expect(link.url).toMatch(new RegExp(`^${ORIGIN}/r/[A-Za-z0-9_-]{43}$`));
    const first = tokenOf(link.url);
    // A second link for the same group: 409.
    expect((await callAnn('POST', `${base}/link`, { locale: 'en' })).json()).toMatchObject({ code: 'review-link-exists' });

    // The viewer reads the same view, and is refused every change.
    const read = await callVic('GET', base);
    expect(read.statusCode).toBe(200);
    expect((read.json() as ReviewLinkView).url).toBe(link.url);
    for (const [method, url, body] of [
      ['POST', `${base}/link`, { locale: 'it' }], ['PATCH', `${base}/link`, { status: 'read-only' }],
      ['POST', `${base}/link/regenerate`, {}], ['POST', `${base}/notes/${randomUUID()}/replies`, { status: 'resolved', text: 'ok' }],
    ] as const) {
      const r = await callVic(method, url, body);
      expect(r.statusCode, `${method} ${url}`).toBe(403);
      expect(r.json()).toMatchObject({ code: 'role' });
    }
    // A stranger does not learn the workspace exists.
    expect((await callStranger('GET', base)).statusCode).toBe(404);

    const ro = await callAnn('PATCH', `${base}/link`, { status: 'read-only' });
    expect(ro.statusCode, ro.body).toBe(200);
    expect((ro.json() as ReviewLinkView).status).toBe('read-only');
    expect((await callAnn('PATCH', `${base}/link`, { status: 'nope' })).json()).toMatchObject({ code: 'invalid-request' });
    const off = await callAnn('PATCH', `${base}/link`, { status: 'disabled' });
    expect((off.json() as ReviewLinkView).status).toBe('disabled');
    const regen = await callAnn('POST', `${base}/link/regenerate`);
    expect(regen.statusCode, regen.body).toBe(200);
    const second = tokenOf((regen.json() as ReviewLinkView).url);
    expect(second).not.toBe(first);

    // Another creative group without a link: 404 on its changes; a bad scope (a variant, not a group): 404.
    expect((await callAnn('PATCH', `/api/w/${ws.id}/review/acme/other/link`, { status: 'open' })).statusCode).toBe(404);
    expect((await callAnn('GET', `/api/w/${ws.id}/review/acme/${slug}~b`)).statusCode).toBe(404);
    // A creative that does not exist gets no link.
    expect((await callAnn('POST', `/api/w/${ws.id}/review/acme/missing/link`, { locale: 'it' })).statusCode).toBe(404);

    const rows = audits();
    expect(rows.map((r) => r.action)).toEqual(['review.link.created', 'review.link.status', 'review.link.status', 'review.link.regenerated']);
    for (const r of rows) {
      expect(r.actor_type).toBe('user');
      expect(r.target).toBe(`acme/${slug}`);
      expect(JSON.parse(r.details_json!)).toMatchObject({ link: link.id });
      expect(JSON.stringify(r)).not.toContain(first);
      expect(JSON.stringify(r)).not.toContain(second);
    }
    expect(JSON.parse(rows[1]!.details_json!)).toMatchObject({ status: 'read-only' });
    expect(JSON.parse(rows[3]!.details_json!)).toMatchObject({ generation: 2 });
    expect(sent.filter((m) => m.type === 'review')).toEqual(Array(4).fill({ type: 'review', project: 'acme', scope: slug, event: 'link' }));
    expect(logged).toEqual([]);
  });

  it('a member answers a note of a sent round through the review seam; a note of another link is 404 (T1-M1)', async () => {
    const { ws, base, slug, sent, callAnn, callVic } = await setup();
    const link = (await callAnn('POST', `${base}/link`, { locale: 'en' })).json() as ReviewLinkView;
    const by: PlatformActor = { userId: 'u', label: 'Ann', role: 'member' };
    const round = host.reviews.addRound(link.id, { creative: slug, version: 1, files: [file('9x16')], changelog: '', by });
    const note = host.reviews.addNote(round.id, { file: '9x16', t: 1.5, x: 0.5, y: 0.5, text: 'Bigger logo', author: 'Carla', clientKey: 'k'.repeat(32) });
    // Still open: the client is writing.
    expect((await callAnn('POST', `${base}/notes/${note.id}/replies`, { status: 'resolved', text: 'Done' })).json()).toMatchObject({ code: 'review-round-closed' });
    host.reviews.send(round.id, { decision: 'changes', message: '', author: 'Carla' });

    // A note of another workspace's link, through this group's route: 404, nothing written.
    const other = wss.create('B', (await makeUser('Other', true)).id);
    const { link: otherLink } = host.reviews.create(other.id, 'acme', slug, 'it', by);
    const otherRound = host.reviews.addRound(otherLink.id, { creative: slug, version: 1, files: [file('9x16')], changelog: '', by });
    const otherNote = host.reviews.addNote(otherRound.id, { file: '9x16', t: null, x: null, y: null, text: 'x', author: 'Z', clientKey: 'z'.repeat(32) });
    host.reviews.send(otherRound.id, { decision: 'changes', message: '', author: 'Z' });
    const cross = await callAnn('POST', `${base}/notes/${otherNote.id}/replies`, { status: 'resolved', text: 'Done' });
    expect(cross.statusCode).toBe(404);
    expect(host.reviews.currentRound(otherLink.id)!.notes[0]!.replies).toEqual([]);
    expect((await callAnn('POST', `${base}/notes/not-a-note/replies`, { status: 'resolved', text: 'Done' })).statusCode).toBe(404);
    expect((await callAnn('POST', `${base}/notes/${note.id}/replies`, { status: 'resolved', text: '' })).json()).toMatchObject({ code: 'invalid-request' });

    const res = await callAnn('POST', `${base}/notes/${note.id}/replies`, { status: 'resolved', text: 'Done' });
    expect(res.statusCode, res.body).toBe(200);
    const after = res.json() as ReviewRoundView;
    expect(after.status).toBe('imported');
    expect(after.notes[0]).toMatchObject({ status: 'resolved', replies: [{ status: 'resolved', text: 'Done', author: 'Ann' }] });
    const replied = audits().filter((r) => r.action === 'review.replied');
    expect(replied).toHaveLength(1);
    expect(replied[0]).toMatchObject({ actor_type: 'user', actor_label: 'Ann', target: `acme/${slug}` });
    expect(sent).toContainEqual({ type: 'review', project: 'acme', scope: slug, event: 'replied' });

    // The viewer sees the answer.
    const seen = (await callVic('GET', base)).json() as ReviewLinkView;
    expect(seen.rounds[0]!.notes[0]!.replies).toHaveLength(1);
    expect(logged).toEqual([]);
    void ws;
  });

  it('A-I1: create, status, regenerate and a team reply each ask for a database backup soon; a refused one does not', async () => {
    const { base, slug, callAnn, callVic } = await setup();
    expect(backups).toBe(0);
    const link = (await callAnn('POST', `${base}/link`, { locale: 'it' })).json() as ReviewLinkView;
    expect(backups).toBe(1);
    expect((await callAnn('PATCH', `${base}/link`, { status: 'read-only' })).statusCode).toBe(200);
    expect(backups).toBe(2);
    expect((await callAnn('POST', `${base}/link/regenerate`)).statusCode).toBe(200);
    expect(backups).toBe(3);
    expect((await callVic('PATCH', `${base}/link`, { status: 'open' })).statusCode).toBe(403);
    expect(backups).toBe(3);
    expect((await callAnn('PATCH', `${base}/link`, { status: 'open' })).statusCode).toBe(200);
    expect(backups).toBe(4);
    const by: PlatformActor = { userId: 'u', label: 'Ann', role: 'member' };
    const round = host.reviews.addRound(link.id, { creative: slug, version: 1, files: [file('9x16')], changelog: '', by });
    const note = host.reviews.addNote(round.id, { file: '9x16', t: null, x: null, y: null, text: 'x', author: 'Carla', clientKey: 'k'.repeat(32) });
    host.reviews.send(round.id, { decision: 'changes', message: '', author: 'Carla' });
    expect((await callAnn('POST', `${base}/notes/${note.id}/replies`, { status: 'resolved', text: 'Done' })).statusCode).toBe(200);
    expect(backups).toBe(5);
  });

  it('A-M3: a team member with a name over 80 characters can reply; the label is cut to 80', async () => {
    const admin = await makeUser('Boss', true);
    const ws = wss.create('A', admin.id);
    const long = await makeUser('L'.repeat(120));
    wss.setMember(ws.id, long.id, 'member', { isServerAdmin: true });
    const call = await as(long.email);
    const w = `/api/w/${ws.id}`;
    expect((await call('POST', `${w}/projects`, { name: 'Acme' })).statusCode).toBeLessThan(300);
    const slug = ((await call('POST', `${w}/projects/acme/creatives`, { title: 'Promo', brief, generate: false })).json() as { slug: string }).slug;
    const base = `${w}/review/acme/${slug}`;
    const link = (await call('POST', `${base}/link`, { locale: 'it' })).json() as ReviewLinkView;
    const by: PlatformActor = { userId: 'u', label: 'Ann', role: 'member' };
    const round = host.reviews.addRound(link.id, { creative: slug, version: 1, files: [file('9x16')], changelog: '', by });
    const note = host.reviews.addNote(round.id, { file: '9x16', t: null, x: null, y: null, text: 'x', author: 'Carla', clientKey: 'k'.repeat(32) });
    host.reviews.send(round.id, { decision: 'changes', message: '', author: 'Carla' });
    const res = await call('POST', `${base}/notes/${note.id}/replies`, { status: 'resolved', text: 'Done' });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as ReviewRoundView).notes[0]!.replies[0]!.author).toBe('L'.repeat(80));
  });
});
