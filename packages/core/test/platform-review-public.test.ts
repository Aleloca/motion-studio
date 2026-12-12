// @vitest-environment node
/**
 * Server phase 5, Task 3: the client's side of a review link, on the platform's root app with no session: the state
 * (`GET /api/review/:token`), the notes and the decision, the signed media (`/r-media/…`) and the page (`/r/:token`).
 * Review Focus 1 (one calm 404), 2 (Range, expiry), 3 (each client their own notes), 4 (a write to an old round) and
 * 5 (a link opened on an emptied disk hydrates from the bucket).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlatformActor, ReviewFile, ReviewPublicState, ServerMessage } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { Git } from '../src/git.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { ReviewMediaSigner } from '../src/platform/review-media.ts';
import { StorageService } from '../src/platform/storage/storage-service.ts';
import { WorkspaceHost, type WorkspaceBaseDeps } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { WorkspaceStore } from '../src/workspace-store.ts';
import { MemoryObjectStore } from './helpers/memory-object-store.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const brief = { goal: 'Lancio app', message: '', formats: ['instagram-post-1x1'], durationSec: 10, assets: [], notes: '' };
const by: PlatformActor = { userId: 'u-ann', label: 'ann@x.test', role: 'member' };
const CLIP = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251));
const file = (key: string): ReviewFile => ({ key, format: key, locale: null, kind: 'video', name: `${key}.mp4`, width: 1080, height: 1920, durationSec: 12, sha256: 'a'.repeat(64) });
const CARLA = 'c'.repeat(43);
const DARIO = 'd'.repeat(43);

const baseDeps = (): WorkspaceBaseDeps => ({
  git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
  sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
});

let dir: string;
let web: string;
let key: Buffer;
let app: FastifyInstance;
let host: WorkspaceHost;
let p: PlatformDb;
let wss: Workspaces;
let logged: unknown[];
let clock: number;
/** Final review A-I1: how many times a client write asked for a database backup soon (a stand-in for the mirror). */
let backups: number;
const fakeStorage = () => ({
  scheduleBackup: () => { backups += 1; }, markDirty: () => {}, status: () => ({ configured: false }), close: () => {},
}) as unknown as StorageService;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-review-public-'));
  web = mkdtempSync(join(tmpdir(), 'ms-review-web-'));
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>app</title>');
  writeFileSync(join(web, 'review.html'), '<!doctype html><title>review page</title>');
  key = randomBytes(32);
  p = openPlatformDb(dir);
  wss = new Workspaces(p, dir);
  logged = [];
  clock = Date.now();
  backups = 0;
  host = new WorkspaceHost({ dataDir: dir, store: p, secretKey: key, baseDeps: baseDeps() });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, webDir: web, now: () => clock, storage: fakeStorage(), logError: (e) => logged.push(e) });
});
afterEach(async () => {
  await app?.close();
  p.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(web, { recursive: true, force: true });
});

let seeded = 0;
/** A workspace with project «Acme», creative «Promo», a link and (unless `round: false`) one published round with its copy. */
async function seed(opts: { round?: boolean } = {}) {
  const acc = new Accounts(p, key);
  const { token: invite } = acc.createInvite({ email: `boss${++seeded}@x.test`, isAdmin: true, createdBy: null });
  const admin = (await acc.acceptInvite(invite, { name: 'Boss', password: 'correct horse battery' })).user;
  const ws = wss.create('A', admin.id);
  const projects = join(dir, 'workspaces', ws.id, 'projects');
  mkdirSync(projects, { recursive: true });
  const store = await WorkspaceStore.open(projects, new Git());
  const { slug: project } = await store.createProject({ name: 'Acme Spring' });
  const projectDir = join(projects, project);
  const { slug } = await new CreativeStore(projectDir).create({ title: 'Promo teaser', brief });
  const { link, token } = host.reviews.create(ws.id, project, slug, 'it', by);
  const sent: ServerMessage[] = [];
  host.subscribe(ws.id, (m) => { sent.push(m); });
  const publish = (version = 1) => {
    const id = randomUUID();
    const copyDir = join(projectDir, 'creatives', slug, 'outputs', 'review', id);
    mkdirSync(copyDir, { recursive: true });
    writeFileSync(join(copyDir, '9x16.mp4'), CLIP);
    return host.reviews.addRound(link.id, { id, creative: slug, version, files: [file('9x16')], changelog: `v${version}`, by });
  };
  const round = opts.round === false ? null : publish();
  return { ws, project, projectDir, slug, link, token, round, publish, sent };
}

const state = (token: string, client?: string) =>
  app.inject({ method: 'GET', url: `/api/review/${token}`, headers: client ? { 'x-review-client': client } : {} });
const write = (method: 'POST' | 'PATCH' | 'DELETE', url: string, client: string | null, payload?: object, ip = '10.9.0.1') =>
  app.inject({ method, url, payload, headers: client ? { 'x-review-client': client } : {}, remoteAddress: ip });
const note = (token: string, round: string, client: string, text = 'Bigger logo', author = 'Carla') =>
  write('POST', `/api/review/${token}/notes`, client, { round, file: '9x16', t: 2.5, x: 0.25, y: 0.75, text, author });
const audits = () => p.db.prepare(`SELECT * FROM audit_log WHERE action LIKE 'review.%' ORDER BY id`).all() as Array<Record<string, unknown>>;

describe('public review state', () => {
  it('unknown token, disabled link, regenerated old token, deleted creative: identical 404 review-not-found', async () => {
    const s = await seed();
    const ok = await state(s.token);
    expect(ok.statusCode, ok.body).toBe(200);
    const bodies: string[] = [];
    const expect404 = async (token: string) => {
      const r = await state(token);
      expect(r.statusCode).toBe(404);
      bodies.push(r.body);
      // The writes too.
      const w = await note(token, s.round!.id, CARLA);
      expect(w.statusCode).toBe(404);
      bodies.push(w.body);
    };
    await expect404(randomBytes(32).toString('base64url'));
    await expect404('short');
    host.reviews.setStatus(s.link.id, 'disabled');
    await expect404(s.token);
    host.reviews.setStatus(s.link.id, 'open');
    const fresh = host.reviews.regenerate(s.link.id);
    await expect404(s.token);
    expect((await state(fresh)).statusCode).toBe(200);
    rmSync(join(s.projectDir, 'creatives', s.slug), { recursive: true, force: true });
    await expect404(fresh);
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0]!)).toEqual({ code: 'review-not-found', error: expect.any(String) });
    expect(logged).toEqual([]);
  });

  it('state lists the newest round and the previous one with replies; no token in any audit row or log line', async () => {
    const s = await seed({ round: false });
    // No round yet: the page says the team has not published.
    const empty = (await state(s.token)).json() as ReviewPublicState;
    expect(empty).toMatchObject({ link: { id: s.link.id, status: 'open', locale: 'it' }, project: { name: 'Acme Spring' }, creative: { title: 'Promo teaser' }, round: null, previous: null });

    const r1 = s.publish(1);
    const n1 = host.reviews.addNote(r1.id, { file: '9x16', t: 1, x: null, y: null, text: 'Slower', author: 'Carla', clientKey: CARLA });
    host.reviews.send(r1.id, { decision: 'changes', message: 'See notes', author: 'Carla' });
    host.reviews.reply(n1.id, { status: 'resolved', text: 'Slowed down', authorType: 'user', authorLabel: 'Ann' });
    const r2 = s.publish(2);

    const first = await state(s.token, CARLA);
    expect(first.statusCode, first.body).toBe(200);
    const st = first.json() as ReviewPublicState;
    expect(st.round).toMatchObject({ id: r2.id, number: 2, version: 2, status: 'open', changelog: 'v2', notes: [] });
    expect(st.previous).toMatchObject({ id: r1.id, number: 1, status: 'imported', decision: 'changes', message: 'See notes' });
    expect(st.previous!.notes[0]).toMatchObject({ id: n1.id, text: 'Slower', mine: true, replies: [{ status: 'resolved', text: 'Slowed down', author: 'Ann' }] });
    expect(st.round).not.toHaveProperty('sentBy');
    expect(st.round).not.toHaveProperty('viewedAt');
    expect(st.previous).not.toHaveProperty('sentBy');
    expect(st.round!.files[0]!.url).toMatch(new RegExp(`^/r-media/${s.link.id}/${r2.id}/9x16\\.mp4\\?s=\\d+\\.[A-Za-z0-9_-]+$`));
    // Another client: not their note.
    expect(((await state(s.token, DARIO)).json() as ReviewPublicState).previous!.notes[0]!.mine).toBe(false);

    // Opened: once per client and round; nothing without the header.
    await state(s.token, CARLA);
    await state(s.token);
    const opened = audits().filter((a) => a.action === 'review.opened');
    expect(opened).toHaveLength(2);
    expect(opened[0]).toMatchObject({ actor_type: 'client', target: `${s.project}/${s.slug}` });
    expect(JSON.parse(opened[0]!.details_json as string)).toEqual({ link: s.link.id, round: 2 });

    // Writes, a refused one and an error path; then nothing anywhere names the token.
    expect((await note(s.token, r2.id, CARLA)).statusCode).toBe(200);
    expect((await note(s.token, r1.id, CARLA)).statusCode).toBe(409);
    expect((await write('POST', `/api/review/${s.token}/send`, CARLA, { round: r2.id, decision: 'approved', message: '', author: 'Carla' })).statusCode).toBe(200);
    const all = JSON.stringify(p.db.prepare('SELECT * FROM audit_log').all()) + JSON.stringify(logged.map(String));
    expect(all).not.toContain(s.token);
    expect(st.round!.files[0]!.url).not.toContain(s.token);
  });

  it('notes: add, change, remove with the same client key; another key gets 403', async () => {
    const s = await seed();
    const t = s.token;
    const added = await note(t, s.round!.id, CARLA);
    expect(added.statusCode, added.body).toBe(200);
    const id = (added.json() as { id: string }).id;
    expect(added.json()).toMatchObject({ file: '9x16', t: 2.5, x: 0.25, y: 0.75, text: 'Bigger logo', author: 'Carla', mine: true });

    // Dario shares the link: he cannot change or remove Carla's note.
    for (const [method, payload] of [['PATCH', { text: 'Mine now' }], ['DELETE', undefined]] as const) {
      const r = await write(method, `/api/review/${t}/notes/${id}`, DARIO, payload);
      expect(r.statusCode).toBe(403);
      expect(r.json()).toMatchObject({ code: 'review-not-yours' });
    }
    // No client key, or a bad one: 400.
    expect((await write('PATCH', `/api/review/${t}/notes/${id}`, null, { text: 'x' })).json()).toMatchObject({ code: 'invalid-request' });
    expect((await write('PATCH', `/api/review/${t}/notes/${id}`, 'short', { text: 'x' })).json()).toMatchObject({ code: 'invalid-request' });
    expect((await note(t, s.round!.id, 'bad key!'.repeat(4))).statusCode).toBe(400);
    // Bad notes: 400.
    expect((await note(t, s.round!.id, CARLA, '')).json()).toMatchObject({ code: 'invalid-request' });
    expect((await note(t, s.round!.id, CARLA, 'x', 'n'.repeat(81))).json()).toMatchObject({ code: 'invalid-request' });
    expect((await write('POST', `/api/review/${t}/notes`, CARLA, { round: s.round!.id, file: 'nope', t: null, x: null, y: null, text: 'x', author: 'C' })).statusCode).toBe(400);

    const changed = await write('PATCH', `/api/review/${t}/notes/${id}`, CARLA, { text: 'Much bigger logo' });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(changed.json()).toMatchObject({ id, text: 'Much bigger logo' });
    const gone = await write('DELETE', `/api/review/${t}/notes/${id}`, CARLA);
    expect(gone.statusCode, gone.body).toBe(200);
    expect(host.reviews.currentRound(s.link.id)!.notes).toEqual([]);
    expect((await write('DELETE', `/api/review/${t}/notes/${id}`, CARLA)).json()).toMatchObject({ code: 'review-not-found' });

    // A note of another link, through this token: 404.
    const other = await seed();
    const foreign = host.reviews.addNote(other.round!.id, { file: '9x16', t: null, x: null, y: null, text: 'x', author: 'Z', clientKey: CARLA });
    expect((await write('PATCH', `/api/review/${t}/notes/${foreign.id}`, CARLA, { text: 'hijack' })).json()).toMatchObject({ code: 'review-not-found' });

    const actions = audits().filter((a) => String(a.action).startsWith('review.note.'));
    expect(actions.map((a) => a.action)).toEqual(['review.note.added', 'review.note.changed', 'review.note.removed']);
    for (const a of actions) {
      expect(a).toMatchObject({ actor_type: 'client', actor_label: 'Carla', workspace_id: s.ws.id, target: `${s.project}/${s.slug}`, ip: '10.9.0.1' });
      expect(JSON.parse(a.details_json as string)).toMatchObject({ link: s.link.id, round: 1, note: id });
    }
    expect(s.sent.filter((m) => m.type === 'review')).toEqual(Array(3).fill({ type: 'review', project: s.project, scope: s.slug, event: 'note' }));
  });

  it('read-only refuses writes 409; send closes the round; a note to the old round after a publication is review-round-closed', async () => {
    const s = await seed();
    const t = s.token;
    const id = (await note(t, s.round!.id, CARLA)).json().id as string;

    host.reviews.setStatus(s.link.id, 'read-only');
    const ro = (await state(t)).json() as ReviewPublicState;
    expect(ro.link.status).toBe('read-only');
    for (const r of [
      await note(t, s.round!.id, CARLA),
      await write('PATCH', `/api/review/${t}/notes/${id}`, CARLA, { text: 'x' }),
      await write('DELETE', `/api/review/${t}/notes/${id}`, CARLA),
      await write('POST', `/api/review/${t}/send`, CARLA, { round: s.round!.id, decision: 'approved', message: '', author: 'Carla' }),
    ]) {
      expect(r.statusCode).toBe(409);
      expect(r.json()).toMatchObject({ code: 'review-read-only' });
    }
    host.reviews.setStatus(s.link.id, 'open');

    // The team publishes v2 while Carla still writes on v1: her old note stays, her next write to v1 is refused.
    const r2 = s.publish(2);
    const late = await note(t, s.round!.id, CARLA);
    expect(late.statusCode).toBe(409);
    expect(late.json()).toMatchObject({ code: 'review-round-closed' });
    expect((await write('PATCH', `/api/review/${t}/notes/${id}`, CARLA, { text: 'x' })).json()).toMatchObject({ code: 'review-round-closed' });
    const st = (await state(t)).json() as ReviewPublicState;
    expect(st.round!.number).toBe(2);
    expect(st.previous!.notes.map((n) => n.id)).toEqual([id]);

    // Send closes the round to every write.
    expect((await write('POST', `/api/review/${t}/send`, CARLA, { round: r2.id, decision: 'nope', message: '', author: 'Carla' })).statusCode).toBe(400);
    const sent = await write('POST', `/api/review/${t}/send`, CARLA, { round: r2.id, decision: 'approved', message: 'Great', author: 'Carla' });
    expect(sent.statusCode, sent.body).toBe(200);
    expect((await state(t)).json().round).toMatchObject({ status: 'sent', decision: 'approved', message: 'Great' });
    expect((await note(t, r2.id, CARLA)).json()).toMatchObject({ code: 'review-round-closed' });
    expect((await write('POST', `/api/review/${t}/send`, CARLA, { round: r2.id, decision: 'changes', message: '', author: 'Carla' })).json()).toMatchObject({ code: 'review-round-closed' });
    // A round id of no round of this link: 404.
    expect((await note(t, randomUUID(), CARLA)).json()).toMatchObject({ code: 'review-not-found' });

    const sentAudit = audits().filter((a) => a.action === 'review.sent');
    expect(sentAudit).toHaveLength(1);
    expect(sentAudit[0]).toMatchObject({ actor_type: 'client', actor_label: 'Carla' });
    expect(JSON.parse(sentAudit[0]!.details_json as string)).toEqual({ link: s.link.id, round: 2, decision: 'approved' });
    expect(s.sent).toContainEqual({ type: 'review', project: s.project, scope: s.slug, event: 'sent' });
  });

  it('A-I1: a note added, changed, removed and a decision sent each ask for a database backup soon; a refused write does not', async () => {
    const s = await seed();
    const t = s.token;
    const id = (await note(t, s.round!.id, CARLA)).json().id as string;
    expect(backups).toBe(1);
    expect((await write('PATCH', `/api/review/${t}/notes/${id}`, CARLA, { text: 'Much bigger' })).statusCode).toBe(200);
    expect(backups).toBe(2);
    expect((await write('PATCH', `/api/review/${t}/notes/${id}`, DARIO, { text: 'Mine' })).statusCode).toBe(403);
    expect(backups).toBe(2);
    expect((await write('DELETE', `/api/review/${t}/notes/${id}`, CARLA)).statusCode).toBe(200);
    expect(backups).toBe(3);
    expect((await write('POST', `/api/review/${t}/send`, CARLA, { round: s.round!.id, decision: 'approved', message: '', author: 'Carla' })).statusCode).toBe(200);
    expect(backups).toBe(4);
    // Reading the state is not a change worth a backup.
    await state(t, CARLA);
    expect(backups).toBe(4);
  });

  it('the 31st write in a minute is 429 with Retry-After', async () => {
    const s = await seed();
    for (let i = 0; i < 30; i++) expect((await note(s.token, s.round!.id, CARLA, `n${i}`)).statusCode).toBe(200);
    const r = await note(s.token, s.round!.id, CARLA);
    expect(r.statusCode).toBe(429);
    expect(r.json()).toMatchObject({ code: 'rate-limited' });
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
    // Another address still writes; a minute later this one does too.
    expect((await write('POST', `/api/review/${s.token}/notes`, CARLA, { round: s.round!.id, file: '9x16', t: null, x: null, y: null, text: 'x', author: 'C' }, '10.9.0.2')).statusCode).toBe(200);
    clock += 61_000;
    expect((await note(s.token, s.round!.id, CARLA)).statusCode).toBe(200);
  });
});

describe('signed media', () => {
  it('a signed URL streams with Range 206 and the security headers; expired or wrong-generation signature 403; a path outside the round 404', async () => {
    const s = await seed();
    const url = ((await state(s.token)).json() as ReviewPublicState).round!.files[0]!.url;

    const whole = await app.inject({ method: 'GET', url });
    expect(whole.statusCode).toBe(200);
    expect(whole.rawPayload.equals(CLIP)).toBe(true);
    const part = await app.inject({ method: 'GET', url, headers: { range: 'bytes=100-199' } });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 100-199/${CLIP.length}`);
    expect(part.rawPayload.equals(CLIP.subarray(100, 200))).toBe(true);
    expect(part.headers).toMatchObject({
      'content-security-policy': 'sandbox', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer', 'cache-control': 'private, max-age=3600',
    });
    expect(part.headers['content-type']).toMatch(/^video\/mp4/);

    // Outside the round: another name, a path, another round's id, another link's id: 404.
    const [path, query] = url.split('?') as [string, string];
    const base = path.slice(0, path.lastIndexOf('/'));
    for (const bad of [`${base}/other.mp4?${query}`, `${base}/..%2F..%2F..%2F..%2Fproject.json?${query}`,
      `/r-media/${s.link.id}/${randomUUID()}/9x16.mp4?${query}`, `/r-media/${randomUUID()}/${s.round!.id}/9x16.mp4?${query}`, `/r-media/x/y/z?${query}`]) {
      const r = await app.inject({ method: 'GET', url: bad });
      expect(r.statusCode, bad).toBe(404);
      expect(r.json().code, bad).toBe('review-not-found');
    }
    // An encoded `..` is resolved before any route: the app's own 404.
    expect((await app.inject({ method: 'GET', url: `${base}/%2E%2E?${query}` })).statusCode).toBe(404);
    // A bad or missing signature: 403, which the page renews.
    for (const bad of [path, `${path}?s=`, `${path}?s=${query.slice(2, -2)}xx`, `${path}?s=1.${'A'.repeat(43)}`]) {
      const r = await app.inject({ method: 'GET', url: bad });
      expect(r.statusCode, bad).toBe(403);
      expect(r.json()).toMatchObject({ code: 'review-media-expired' });
    }
    // Expired after 6 h.
    clock += 6 * 3600_000 + 1000;
    expect((await app.inject({ method: 'GET', url })).json()).toMatchObject({ code: 'review-media-expired' });
    clock -= 6 * 3600_000 + 1000;
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(200);
    // A disabled link: 404; a regenerated one: the old generation's URLs are 403.
    host.reviews.setStatus(s.link.id, 'disabled');
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(404);
    host.reviews.setStatus(s.link.id, 'open');
    const fresh = host.reviews.regenerate(s.link.id);
    expect((await app.inject({ method: 'GET', url })).json()).toMatchObject({ code: 'review-media-expired' });
    const renewed = ((await state(fresh)).json() as ReviewPublicState).round!.files[0]!.url;
    expect((await app.inject({ method: 'GET', url: renewed })).statusCode).toBe(200);
    // The copy replaced by a link to another file: 404.
    const copy = join(s.projectDir, 'creatives', s.slug, 'outputs', 'review', s.round!.id, '9x16.mp4');
    unlinkSync(copy);
    symlinkSync(join(s.projectDir, 'project.json'), copy);
    expect((await app.inject({ method: 'GET', url: renewed })).statusCode).toBe(404);
  });

  it('the signer: constant-time check over link, generation, round, file and expiry; a restart with the same key keeps the URLs', () => {
    let now = 1_000_000;
    const a = new ReviewMediaSigner(key, () => now);
    const link = { id: randomUUID(), generation: 1 };
    const s = a.sign(link, 'r1', 'a.mp4');
    expect(s).toMatch(/^\d+\.[A-Za-z0-9_-]{43}$/);
    expect(new ReviewMediaSigner(key, () => now).verify(link, 'r1', 'a.mp4', s)).toBe(true);
    expect(new ReviewMediaSigner(randomBytes(32), () => now).verify(link, 'r1', 'a.mp4', s)).toBe(false);
    expect(a.verify({ ...link, generation: 2 }, 'r1', 'a.mp4', s)).toBe(false);
    expect(a.verify(link, 'r2', 'a.mp4', s)).toBe(false);
    expect(a.verify(link, 'r1', 'b.mp4', s)).toBe(false);
    expect(a.verify(link, 'r1', 'a.mp4', s.replace(/^\d+/, String(now + 10 * 3600_000)))).toBe(false);
    expect(a.verify(link, 'r1', 'a.mp4', 'garbage')).toBe(false);
    now += 6 * 3600_000 - 1;
    expect(a.verify(link, 'r1', 'a.mp4', s)).toBe(true);
    now += 2;
    expect(a.verify(link, 'r1', 'a.mp4', s)).toBe(false);
  });
});

describe('the review page', () => {
  it('GET /r/<token> serves review.html', async () => {
    const r = await app.inject({ method: 'GET', url: `/r/${randomBytes(32).toString('base64url')}` });
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('review page');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    // The SPA's own paths are unchanged.
    expect((await app.inject({ method: 'GET', url: '/account' })).body).toContain('app');
    expect((await app.inject({ method: 'GET', url: '/r/a/b' })).statusCode).toBe(404);
  });
});

describe('a link on an emptied disk', () => {
  it('after emptying the workspace folder, opening the link hydrates from MemoryObjectStore and the media play', { timeout: 120_000 }, async () => {
    const bucket = new MemoryObjectStore();
    const dbDir = mkdtempSync(join(tmpdir(), 'ms-review-db-'));
    const dataA = mkdtempSync(join(tmpdir(), 'ms-review-a-'));
    const dataB = mkdtempSync(join(tmpdir(), 'ms-review-b-'));
    const db = openPlatformDb(dbDir);
    const git = new Git();
    const services: StorageService[] = [];
    try {
      // ---- disk A: the project, its creative and a published round's copy, mirrored to the bucket ----
      const acc = new Accounts(db, key);
      const { token: invite } = acc.createInvite({ email: 'boss@x.test', isAdmin: true, createdBy: null });
      const admin = (await acc.acceptInvite(invite, { name: 'Boss', password: 'correct horse battery' })).user;
      const ws = new Workspaces(db, dataA).create('A', admin.id);
      const projects = join(dataA, 'workspaces', ws.id, 'projects');
      mkdirSync(projects, { recursive: true });
      const { slug: project } = await (await WorkspaceStore.open(projects, git)).createProject({ name: 'Acme Spring' });
      const projectDir = join(projects, project);
      const { slug } = await new CreativeStore(projectDir).create({ title: 'Promo teaser', brief });
      const id = randomUUID();
      mkdirSync(join(projectDir, 'creatives', slug, 'outputs', 'review', id), { recursive: true });
      writeFileSync(join(projectDir, 'creatives', slug, 'outputs', 'review', id, '9x16.mp4'), CLIP);
      const a = new StorageService({ store: bucket, dataDir: dataA, git, log: () => {}, scanIntervalMs: 3_600_000 });
      services.push(a);
      expect(await a.syncUnitNow(join(dataA, 'workspaces', ws.id))).toBe(true);
      expect(await a.syncUnitNow(projectDir)).toBe(true);
      const hostA = new WorkspaceHost({ dataDir: dataA, store: db, secretKey: key, baseDeps: baseDeps() });
      const { link, token } = hostA.reviews.create(ws.id, project, slug, 'it', by);
      hostA.reviews.addRound(link.id, { id, creative: slug, version: 1, files: [file('9x16')], changelog: '', by });
      await hostA.close();

      // ---- disk B: empty, same database, same bucket, same key ----
      const b = new StorageService({ store: bucket, dataDir: dataB, git, log: () => {}, scanIntervalMs: 3_600_000 });
      services.push(b);
      const hostB = new WorkspaceHost({ dataDir: dataB, store: db, secretKey: key, baseDeps: baseDeps(), storage: b });
      const appB = await buildPlatformApp({ dataDir: dataB, store: db, secretKey: key, insecureCookies: true, workspaceHost: hostB, logError: (e) => logged.push(e) });
      try {
        const res = await appB.inject({ method: 'GET', url: `/api/review/${token}` });
        expect(res.statusCode, res.body).toBe(200);
        const st = res.json() as ReviewPublicState;
        expect(st).toMatchObject({ project: { name: 'Acme Spring' }, creative: { title: 'Promo teaser' }, round: { id } });
        const media = await appB.inject({ method: 'GET', url: st.round!.files[0]!.url, headers: { range: 'bytes=0-9' } });
        expect(media.statusCode).toBe(206);
        expect(media.rawPayload.equals(CLIP.subarray(0, 10))).toBe(true);
      } finally {
        // The app does not own the shared database here: closing it would close `db` (closed below).
        await appB.close().catch(() => {});
      }
    } finally {
      for (const s of services) { s.close(); await s.idle(); }
      try { db.close(); } catch { /* closed with the app */ }
      for (const d of [dbDir, dataA, dataB]) rmSync(d, { recursive: true, force: true });
    }
  });
});
