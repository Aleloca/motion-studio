// @vitest-environment node
/**
 * Server phase 5, Task 2: the platform's side of the review seam (`reviewHooksFor`): publish records a round on the group's
 * link (audit `review.published`, socket `published`), persist waits for the bucket, feedback reads the newest rounds, reply
 * answers the notes of a round the client sent. Then the publish route behind the platform: the creative lock and the policy.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlatformActor, ReviewFile, ServerMessage } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { ReviewPublishService } from '../src/creatives/review-publish.ts';
import { Git } from '../src/git.ts';
import { JobQueue } from '../src/jobs/job-queue.ts';
import { t } from '../src/i18n.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { PlatformError } from '../src/platform/guards.ts';
import { reviewHooksFor } from '../src/platform/review-hooks.ts';
import { ReviewStore } from '../src/platform/review-store.ts';
import { needFor } from '../src/platform/route-policy.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

const WS = '00000000-0000-4000-8000-000000000001';
const ann: PlatformActor = { userId: 'u-ann', label: 'Ann', role: 'member' };
const file = (key: string): ReviewFile => ({ key, format: key, locale: null, kind: 'video', name: `${key}.mp4`, width: 1080, height: 1920, durationSec: 12, sha256: 'a'.repeat(64) });

let dir: string;
let p: PlatformDb;
let reviews: ReviewStore;
let audit: AuditLog;
let sent: Array<{ ws: string; m: ServerMessage }>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-review-hooks-'));
  p = openPlatformDb(dir);
  p.db.prepare('INSERT INTO workspaces (id, name, created_at, created_by) VALUES (?, ?, ?, ?)').run(WS, 'W', 1, 'u-ann');
  reviews = new ReviewStore(p, randomBytes(32));
  audit = new AuditLog(p);
  sent = [];
  backups = 0;
});
afterEach(() => { try { p.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); });

let backups: number;
const hooks = (storage: { syncUnitNow(d: string): Promise<boolean> } | null = null) =>
  reviewHooksFor(WS, { reviews, storage, audit, broadcast: (ws, m) => { sent.push({ ws, m }); }, onChanged: () => { backups += 1; } });
const fails = (fn: () => unknown, status: number, code: string) => {
  try { fn(); } catch (err) {
    expect(err).toBeInstanceOf(PlatformError);
    expect((err as PlatformError).status).toBe(status);
    expect((err as PlatformError).platformCode).toBe(code);
    return;
  }
  throw new Error('did not throw');
};
const audits = (action: string) => p.db.prepare('SELECT target, details_json FROM audit_log WHERE action = ? ORDER BY id').all(action) as Array<{ target: string; details_json: string }>;
const publishInput = (creative = 'promo~b', files = [file('9x16')]) => ({ id: randomUUID(), project: 'acme', creative, version: 3, files, changelog: 'Shorter intro', actor: ann });

describe('reviewHooksFor', () => {
  it('publish records the round on the group link (a variant shares its host scope), audits and broadcasts; without a link 409 review-no-link', async () => {
    const h = hooks();
    expect(h.hasLink('acme', 'promo~b')).toBe(false);
    await expect(h.publish(publishInput())).rejects.toMatchObject({ status: 409, platformCode: 'review-no-link' });
    const { link } = reviews.create(WS, 'acme', 'promo', 'it', ann);
    expect(h.hasLink('acme', 'promo~b')).toBe(true);
    const input = publishInput();
    const round = await h.publish(input);
    expect(round).toMatchObject({ id: input.id, number: 1, creative: 'promo~b', version: 3, changelog: 'Shorter intro', status: 'open', files: input.files });
    expect(reviews.currentRound(link.id)?.id).toBe(input.id);
    const a = audits('review.published');
    expect(a).toHaveLength(1);
    expect(a[0]!.target).toBe('acme/promo');
    expect(JSON.parse(a[0]!.details_json)).toMatchObject({ link: link.id, round: 1, creative: 'promo~b', version: 3 });
    expect(sent).toEqual([{ ws: WS, m: { type: 'review', project: 'acme', scope: 'promo', event: 'published' } }]);
  });

  it('a round published by a plugin actor is audited as the plugin (its token named)', async () => {
    reviews.create(WS, 'acme', 'promo', 'it', ann);
    await hooks().publish({ ...publishInput(), actor: { ...ann, via: 'plugin', tokenName: 'Laptop' } });
    const row = p.db.prepare("SELECT actor_type, actor_id, actor_label, client FROM audit_log WHERE action = 'review.published'").get() as Record<string, unknown>;
    expect(row).toEqual({ actor_type: 'plugin', actor_id: ann.userId, actor_label: `${ann.label} · Laptop`, client: 'plugin' });
  });

  it('a round refuses duplicate or malformed file keys', async () => {
    reviews.create(WS, 'acme', 'promo', 'it', ann);
    const h = hooks();
    await expect(h.publish(publishInput('promo', [file('9x16'), file('9x16')]))).rejects.toMatchObject({ status: 400, platformCode: 'invalid-request' });
    await expect(h.publish(publishInput('promo', [{ ...file('9x16'), key: '9x16.de' }]))).rejects.toMatchObject({ status: 400 });
    await expect(h.publish(publishInput('promo', [{ ...file('9x16'), name: '../x.mp4' }]))).rejects.toMatchObject({ status: 400 });
    await expect(h.publish(publishInput('promo', [{ ...file('9x16'), key: '9x16.de', locale: 'de' }]))).resolves.toMatchObject({ number: 1 });
    await expect(h.publish({ ...publishInput('promo'), id: 'not-an-id' })).rejects.toMatchObject({ status: 400 });
  });

  it('persist: true without storage; the storage answer otherwise', async () => {
    expect(await hooks(null).persist('/x')).toBe(true);
    const asked: string[] = [];
    expect(await hooks({ syncUnitNow: async (d) => { asked.push(d); return false; } }).persist('/p')).toBe(false);
    expect(await hooks({ syncUnitNow: async () => true }).persist('/p')).toBe(true);
    expect(await hooks({ syncUnitNow: async () => { throw new Error('down'); } }).persist('/p')).toBe(false);
    expect(asked).toEqual(['/p']);
  });

  it('feedback: null without a link or a round; else the link, the newest round and the one before', async () => {
    const h = hooks();
    expect(h.feedback('acme', 'promo')).toBeNull();
    const { link } = reviews.create(WS, 'acme', 'promo', 'en', ann);
    expect(h.feedback('acme', 'promo')).toBeNull();
    const r1 = await h.publish(publishInput('promo'));
    expect(h.feedback('acme', 'promo~c')).toMatchObject({ link: { status: 'open', locale: 'en' }, round: { id: r1.id }, previous: null });
    reviews.setStatus(link.id, 'read-only');
    const r2 = await h.publish(publishInput('promo'));
    expect(h.feedback('acme', 'promo')).toMatchObject({ link: { status: 'read-only', locale: 'en' }, round: { id: r2.id, number: 2 }, previous: { id: r1.id } });
  });

  it('reply: on a round the client sent (409 review-round-closed otherwise); audits and broadcasts', async () => {
    const h = hooks();
    const agent = { type: 'agent' as const, label: 'Agent' };
    fails(() => h.reply('acme', 'promo', agent, [{ note: 'x', status: 'resolved', text: 'ok' }]), 409, 'review-no-link');
    reviews.create(WS, 'acme', 'promo', 'it', ann);
    const r1 = await h.publish(publishInput('promo'));
    const n1 = reviews.addNote(r1.id, { file: '9x16', t: 1, x: null, y: null, text: 'Logo bigger', author: 'Cleo', clientKey: 'k' });
    // Still open: the client is writing.
    fails(() => h.reply('acme', 'promo', agent, [{ note: n1.id, status: 'resolved', text: 'Done' }]), 409, 'review-round-closed');
    reviews.send(r1.id, { decision: 'changes', message: '', author: 'Cleo' });
    fails(() => h.reply('acme', 'promo', agent, []), 400, 'invalid-request');
    fails(() => h.reply('acme', 'promo', agent, [{ note: 'other', status: 'resolved', text: 'Done' }]), 409, 'review-round-closed');
    // One bad reply writes none of them.
    fails(() => h.reply('acme', 'promo', agent, [{ note: n1.id, status: 'resolved', text: 'Done' }, { note: n1.id, status: 'answered', text: '' }]), 400, 'invalid-request');
    expect(reviews.currentRound(reviews.linkOf(WS, 'acme', 'promo')!.id)!.notes[0]!.replies).toEqual([]);
    const view = h.reply('acme', 'promo~b', agent, [{ note: n1.id, status: 'resolved', text: 'Done: logo at 120%' }]);
    expect(view).toMatchObject({ id: r1.id, status: 'imported', notes: [{ id: n1.id, status: 'resolved', replies: [{ text: 'Done: logo at 120%', author: 'Agent' }] }] });
    // Imported: further answers are fine.
    expect(h.reply('acme', 'promo', { type: 'user', label: 'Ann' }, [{ note: n1.id, status: 'answered', text: 'And the colour too' }]).notes[0]!.replies).toHaveLength(2);
    const a = audits('review.replied');
    expect(a).toHaveLength(2);
    expect(JSON.parse(a[0]!.details_json)).toMatchObject({ round: 1, replies: 1 });
    expect(sent.filter((s) => s.m.type === 'review' && s.m.event === 'replied')).toHaveLength(2);
    // A newer round, still open: its notes are closed to replies; notes of two rounds in one call too.
    const r2 = await h.publish(publishInput('promo'));
    const n2 = reviews.addNote(r2.id, { file: '9x16', t: 2, x: null, y: null, text: 'Ok', author: 'Cleo', clientKey: 'k' });
    fails(() => h.reply('acme', 'promo', agent, [{ note: n2.id, status: 'resolved', text: 'early' }]), 409, 'review-round-closed');
    fails(() => h.reply('acme', 'promo', agent, [{ note: n1.id, status: 'resolved', text: 'a' }, { note: n2.id, status: 'resolved', text: 'b' }]), 409, 'review-round-closed');
  });

  it('reply: the sent round still takes replies after a newer round was published (Task 4 ruling); another link\'s note does not', async () => {
    const h = hooks();
    const agent = { type: 'agent' as const, label: 'Ann (agente)' };
    reviews.create(WS, 'acme', 'promo', 'it', ann);
    const r1 = await h.publish(publishInput('promo'));
    const n1 = reviews.addNote(r1.id, { file: '9x16', t: 1, x: null, y: null, text: 'Logo bigger', author: 'Cleo', clientKey: 'k' });
    reviews.send(r1.id, { decision: 'changes', message: '', author: 'Cleo' });
    const r2 = await h.publish(publishInput('promo'));
    const view = h.reply('acme', 'promo', agent, [{ note: n1.id, status: 'resolved', text: 'Done in v2' }]);
    expect(view).toMatchObject({ id: r1.id, status: 'imported', notes: [{ id: n1.id, status: 'resolved', replies: [{ text: 'Done in v2' }] }] });
    // The newer round is untouched and still the current one.
    expect(reviews.currentRound(reviews.linkOf(WS, 'acme', 'promo')!.id)).toMatchObject({ id: r2.id, status: 'open' });
    expect(JSON.parse(audits('review.replied')[0]!.details_json)).toMatchObject({ round: 1, replies: 1 });
    // A note of another group's link, sent: refused through this group.
    reviews.create(WS, 'acme', 'other', 'it', ann);
    const o1 = await h.publish(publishInput('other'));
    const on = reviews.addNote(o1.id, { file: '9x16', t: 1, x: null, y: null, text: 'x', author: 'Z', clientKey: 'z' });
    reviews.send(o1.id, { decision: 'changes', message: '', author: 'Z' });
    fails(() => h.reply('acme', 'promo', agent, [{ note: on.id, status: 'resolved', text: 'no' }]), 409, 'review-round-closed');
  });
});

describe('the fix wave (final review)', () => {
  it('A-I1: a publication and a reply each ask for a database backup soon; a refused write asks for none', async () => {
    const h = hooks();
    const agent = { type: 'agent' as const, label: 'Agent' };
    await expect(h.publish(publishInput('promo'))).rejects.toMatchObject({ platformCode: 'review-no-link' });
    expect(backups).toBe(0);
    reviews.create(WS, 'acme', 'promo', 'it', ann);
    const r1 = await h.publish(publishInput('promo'));
    expect(backups).toBe(1);
    const n1 = reviews.addNote(r1.id, { file: '9x16', t: 1, x: null, y: null, text: 'Logo bigger', author: 'Cleo', clientKey: 'k' });
    fails(() => h.reply('acme', 'promo', agent, [{ note: n1.id, status: 'resolved', text: 'Done' }]), 409, 'review-round-closed');
    expect(backups).toBe(1);
    reviews.send(r1.id, { decision: 'changes', message: '', author: 'Cleo' });
    h.reply('acme', 'promo', agent, [{ note: n1.id, status: 'resolved', text: 'Done' }]);
    expect(backups).toBe(2);
  });

  it('B-I2 / A-M2: notes of an open round that is no longer the newest (never sent) can be answered; the newest open round still cannot', async () => {
    const h = hooks();
    const agent = { type: 'agent' as const, label: 'Agent' };
    reviews.create(WS, 'acme', 'promo', 'it', ann);
    const r1 = await h.publish(publishInput('promo'));
    const n1 = reviews.addNote(r1.id, { file: '9x16', t: 1, x: null, y: null, text: 'Logo bigger', author: 'Cleo', clientKey: 'k' });
    // The team published again without the client pressing anything (they said it by e-mail).
    const r2 = await h.publish(publishInput('promo'));
    const n2 = reviews.addNote(r2.id, { file: '9x16', t: 2, x: null, y: null, text: 'Ok', author: 'Cleo', clientKey: 'k' });
    const view = h.reply('acme', 'promo', agent, [{ note: n1.id, status: 'resolved', text: 'Done in v2' }]);
    // The superseded round stays as it was (never sent), its note is answered.
    expect(view).toMatchObject({ id: r1.id, status: 'open', notes: [{ id: n1.id, status: 'resolved', replies: [{ text: 'Done in v2' }] }] });
    fails(() => h.reply('acme', 'promo', agent, [{ note: n2.id, status: 'resolved', text: 'early' }]), 409, 'review-round-closed');
  });
});

describe('a failure after the round is recorded (fix round 1, I2)', () => {
  it('the audit throws after addRound: the round stands and its files stay on disk', async () => {
    reviews.create(WS, 'acme', 'promo', 'it', ann);
    const logged: unknown[] = [];
    const broken = { append: () => { throw new Error('audit down'); } } as unknown as AuditLog;
    const h = reviewHooksFor(WS, { reviews, storage: null, audit: broken, broadcast: () => {}, logError: (e) => logged.push(e) });
    // The seam alone: publish resolves.
    const direct = await h.publish(publishInput('promo'));
    expect(reviews.currentRound(reviews.linkOf(WS, 'acme', 'promo')!.id)?.id).toBe(direct.id);
    // Through the core job: the copies are kept under the recorded round.
    const projectDir = join(dir, 'p');
    const real = new CreativeStore(projectDir);
    mkdirSync(join(real.dir('promo'), 'outputs', 'v1'), { recursive: true });
    writeFileSync(join(real.dir('promo'), 'outputs', 'v1', 'wide.mp4'), 'video');
    const version = { n: 1, outputs: [{ format: 'wide', file: 'wide.mp4', width: 320, height: 180, durationSec: 2, verified: true, preview: null, problems: [] }], problems: [] };
    const store = { dir: (s: string) => real.dir(s), get: async () => ({ title: 'Promo', brief: { formats: ['wide'], links: {} } }), readVersions: async () => [version] } as unknown as CreativeStore;
    const service = new ReviewPublishService({ queue: new JobQueue({ concurrency: 1, lanes: { export: 1 } }), hooks: h, prepare: async () => ({ renders: [] }), presets: async () => [] });
    const job = await service.start({ root: dir, projectSlug: 'acme', projectDir, creativeSlug: 'promo', store }, { version: 1, formats: ['wide'] }, ann);
    const round = await service.wait(job.id);
    expect(reviews.currentRound(reviews.linkOf(WS, 'acme', 'promo')!.id)?.id).toBe(round.id);
    expect(existsSync(join(real.dir('promo'), 'outputs', 'review', round.id, 'wide.mp4'))).toBe(true);
    expect(logged).toHaveLength(2);
  });
});

describe('the publish route behind the platform', () => {
  const PW = 'correct horse battery';
  const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
  let app: FastifyInstance;
  afterEach(async () => { await app?.close(); });

  it('ROUTE_POLICY classifies it as member; a non-holder of the creative lock gets 423; the holder reaches the core (409 without a link)', async () => {
    const key = randomBytes(32);
    const acc = new Accounts(p, key);
    const wss = new Workspaces(p, dir);
    const host = new WorkspaceHost({
      dataDir: dir, store: p, secretKey: key,
      baseDeps: { git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [], sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [] },
    });
    app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: () => {} });
    expect(needFor('POST', '/api/projects/:slug/creatives/:c/review/publish')).toBe('member');
    let n = 0;
    const user = async (name: string, isAdmin = false) => {
      const { token } = acc.createInvite({ email: `${name}@x.test`, isAdmin, createdBy: null });
      return (await acc.acceptInvite(token, { name, password: PW })).user;
    };
    const as = async (email: string) => {
      const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: `10.3.0.${++n}` });
      const cookie = String(res.headers['set-cookie']).split(';')[0]!;
      return (method: 'POST' | 'PUT', url: string, payload?: unknown) => app.inject({ method, url, payload: payload as object, headers: { cookie } });
    };
    const admin = await user('boss', true);
    const ws = wss.create('A', admin.id);
    const a = await user('ann');
    const b = await user('bob');
    wss.setMember(ws.id, a.id, 'member', { isServerAdmin: true });
    wss.setMember(ws.id, b.id, 'member', { isServerAdmin: true });
    const callAnn = await as(a.email);
    const callBob = await as(b.email);
    const w = `/api/w/${ws.id}`;
    expect((await callAnn('POST', `${w}/projects`, { name: 'Acme' })).statusCode).toBeLessThan(300);
    const created = await callAnn('POST', `${w}/projects/acme/creatives`, { title: 'Promo', generate: false,
      brief: { goal: 'Lancio', message: '', formats: ['instagram-post-1x1'], durationSec: 10, assets: [], notes: '' } });
    const slug = (created.json() as { slug: string }).slug;
    // Ann takes the creative by editing it.
    expect((await callAnn('PUT', `${w}/projects/acme/creatives/${slug}`, { title: 'Promo 2' })).statusCode).toBeLessThan(300);
    const url = `${w}/projects/acme/creatives/${slug}/review/publish`;
    const body = { version: 1, formats: ['instagram-post-1x1'] };
    const bob = await callBob('POST', url, body);
    expect(bob.statusCode).toBe(423);
    const annRes = await callAnn('POST', url, body);
    expect(annRes.statusCode, annRes.body).toBe(409);
    expect(annRes.json()).toMatchObject({ code: 'review-no-link', error: t().platform.reviewNoLink });
  });
});
