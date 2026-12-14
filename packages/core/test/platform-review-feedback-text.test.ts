// @vitest-environment node
/**
 * Server phase 7, Task 6: `GET /api/w/:id/review/:project/:scope/feedback` answers `{ text }`, the very text the server
 * agent's `check_feedback` returns for the same link and round (the plugin's `check_feedback` reads it). Every role reads it.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlatformActor, ReviewFile, ReviewLinkView } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { ApprovalBroker } from '../src/approvals/broker.ts';
import type { BridgeContext } from '../src/bridge/bridge.ts';
import { reviewTools } from '../src/creatives/review-tools.ts';
import { Git } from '../src/git.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { reviewHooksFor } from '../src/platform/review-hooks.ts';
import type { StorageService } from '../src/platform/storage/storage-service.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { testConfigDir } from './helpers/core-app.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const brief = { goal: 'Lancio app', message: '', formats: ['instagram-post-1x1'], durationSec: 10, assets: [], notes: '' };
const file = (key: string): ReviewFile => ({ key, format: key, locale: null, kind: 'video', name: `${key}.mp4`, width: 1080, height: 1920, durationSec: 12, sha256: 'a'.repeat(64) });
const by: PlatformActor = { userId: 'u', label: 'Ann', role: 'member' };

let dir: string;
let app: FastifyInstance;
let host: WorkspaceHost;
let p: PlatformDb;
let acc: Accounts;
let wss: Workspaces;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-review-feedback-'));
  const key = randomBytes(32);
  p = openPlatformDb(dir);
  acc = new Accounts(p, key);
  wss = new Workspaces(p, dir);
  host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key,
    baseDeps: {
      git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
      sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
    },
  });
  const storage = { scheduleBackup: () => {}, markDirty: () => {}, status: () => ({ configured: false }), close: () => {} } as unknown as StorageService;
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, origin: 'https://studio.example.test', workspaceHost: host, storage, logError: () => {} });
});
afterEach(async () => {
  await app?.close();
  p.close();
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
async function makeUser(name: string, isAdmin = false) {
  const email = `f${++n}@x.test`;
  const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
  return (await acc.acceptInvite(token, { name, password: PW })).user;
}
async function as(email: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: `10.4.0.${n + 1}` });
  const cookie = String(res.headers['set-cookie']).split(';')[0]!;
  return (method: 'GET' | 'POST', url: string, payload?: unknown) => app.inject({ method, url, payload: payload as object, headers: { cookie } });
}

/** What the server agent's `check_feedback` answers for `creative` of workspace `ws` (the platform's review seam). */
async function agentText(ws: string, creative: string): Promise<string> {
  const review = reviewHooksFor(ws, { reviews: host.reviews, storage: null, audit: new AuditLog(p), broadcast: () => {} });
  const tools = reviewTools({
    review, approvals: new ApprovalBroker({ configDir: testConfigDir(), broadcast: () => {} }), presets: async () => [], actorOf: () => by,
    turns: { onTurnSettled: () => {}, noteFromTurn: async () => {} }, publish: { start: async () => { throw new Error('unused'); }, wait: async () => { throw new Error('unused'); } },
  });
  const c = {
    jobId: 'turn-1', kind: 'creative', projectSlug: 'acme', projectDir: dir, creativeSlug: creative, sandboxed: true, autoApproveAtStart: false,
    emit: () => {}, signal: new AbortController().signal, appScope: { root: dir, projectSlug: 'acme', projectDir: dir, creativeSlug: creative, version: 2 },
  } as BridgeContext;
  return ((await tools.check_feedback(c, {})) as { text: string }).text;
}

describe('the review feedback text route', () => {
  it('answers the text check_feedback gives, at each stage of the link; a viewer reads it; a stranger gets 404', async () => {
    const admin = await makeUser('Boss', true);
    const ws = wss.create('A', admin.id);
    const ann = await makeUser('Ann');
    const vic = await makeUser('Vic');
    const stranger = await makeUser('Stranger');
    wss.setMember(ws.id, ann.id, 'member', { isServerAdmin: true });
    wss.setMember(ws.id, vic.id, 'viewer', { isServerAdmin: true });
    const w = `/api/w/${ws.id}`;
    const callAnn = await as(ann.email);
    const callVic = await as(vic.email);
    const callStranger = await as(stranger.email);
    expect((await callAnn('POST', `${w}/projects`, { name: 'Acme' })).statusCode).toBeLessThan(300);
    const slug = ((await callAnn('POST', `${w}/projects/acme/creatives`, { title: 'Promo', brief, generate: false })).json() as { slug: string }).slug;
    const url = `${w}/review/acme/${slug}/feedback`;
    const textOf = async (call: typeof callAnn) => {
      const r = await call('GET', url);
      expect(r.statusCode, r.body).toBe(200);
      return (r.json() as { text: string }).text;
    };

    // No link yet.
    expect(await textOf(callVic)).toBe(await agentText(ws.id, slug));
    // A link, nothing shared.
    const link = (await callAnn('POST', `${w}/review/acme/${slug}/link`, { locale: 'en' })).json() as ReviewLinkView;
    expect(await textOf(callVic)).toBe(await agentText(ws.id, slug));
    // A round the client answered, then a newer one with a point note.
    const first = host.reviews.addRound(link.id, { id: randomUUID(), creative: slug, version: 1, files: [file('9x16')], changelog: 'First cut', by });
    host.reviews.addNote(first.id, { file: '9x16', t: null, x: null, y: null, text: 'Too long', author: 'Carla', clientKey: 'k'.repeat(32) });
    host.reviews.send(first.id, { decision: 'changes', message: 'Almost', author: 'Carla' });
    const second = host.reviews.addRound(link.id, { id: randomUUID(), creative: slug, version: 2, files: [file('9x16')], changelog: 'Shorter', by });
    host.reviews.addNote(second.id, { file: '9x16', t: 1.5, x: 0.25, y: 0.75, text: 'Bigger logo', author: 'Carla', clientKey: 'k'.repeat(32) });
    host.reviews.send(second.id, { decision: 'changes', message: '', author: 'Carla' });
    const text = await textOf(callVic);
    expect(text).toBe(await agentText(ws.id, slug));
    expect(text).toContain('Bigger logo');
    expect(text).toContain('Round 1 (v1) before it');
    expect(await textOf(callAnn)).toBe(text);

    // A stranger does not learn the workspace exists; a malformed scope is 404 too.
    expect((await callStranger('GET', url)).statusCode).toBe(404);
    expect((await callVic('GET', `${w}/review/acme/Not_A_Slug/feedback`)).statusCode).toBe(404);
  });
});
