// @vitest-environment node
/**
 * Server phase 7, Task 2: the plugin token (`Authorization: Bearer ms_…`) signs in on the workspace routes, `GET
 * /api/auth/me` and the git routes only; never as a viewer, never with a server admin's reach.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git } from '../src/git.ts';
import { t } from '../src/i18n.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { totpCode } from '../src/platform/crypto.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { PluginTokens } from '../src/platform/plugin-tokens.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const REDIRECT = 'http://127.0.0.1:5123/callback';
const TOKEN_NAME = 'Claude Code (laptop)';
const brief = { goal: 'Lancio app', message: '', formats: ['instagram-post-1x1'], durationSec: 10, assets: [], notes: '' };

let dir: string;
let app: FastifyInstance;
let p: PlatformDb;
let acc: Accounts;
let wss: Workspaces;
let tokens: PluginTokens;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-plugin-auth-'));
  const key = randomBytes(32);
  p = openPlatformDb(dir);
  acc = new Accounts(p, key);
  wss = new Workspaces(p, dir);
  tokens = new PluginTokens(p, Date.now);
  const host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key,
    baseDeps: {
      git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
      sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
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
/** A user with TOTP on and a plugin token issued through the OAuth code exchange. */
async function pluginUser(name: string, isAdmin = false) {
  const email = `p${++n}@x.test`;
  const { token: invite } = acc.createInvite({ email, isAdmin, createdBy: null });
  const user = (await acc.acceptInvite(invite, { name, password: PW })).user;
  const { secret } = acc.beginTotp(user.id);
  acc.confirmTotp(user.id, totpCode(secret, Math.floor(Date.now() / 30_000)));
  const verifier = randomBytes(32).toString('base64url');
  const code = tokens.createCode({
    userId: user.id, codeChallenge: createHash('sha256').update(verifier).digest('base64url'), redirectUri: REDIRECT, clientName: TOKEN_NAME,
  });
  const out = tokens.exchange({ code, codeVerifier: verifier, redirectUri: REDIRECT });
  if (!out) throw new Error('no token');
  return { user, token: out.token, secret };
}

type AuditRow = { id: number; actor_type: string; actor_id: string; actor_label: string; client: string | null };
/** The newest audit row of the workspace whose action is like `action`, polled until it is written (`core.request` is written once the reply ends). */
async function auditRow(action: string, workspaceId: string, ms = 5_000): Promise<AuditRow> {
  const start = Date.now();
  for (;;) {
    const row = p.db.prepare('SELECT * FROM audit_log WHERE action LIKE ? AND workspace_id = ? ORDER BY id DESC LIMIT 1').get(action, workspaceId) as AuditRow | undefined;
    if (row) return row;
    if (Date.now() - start > ms) throw new Error(`no ${action} audit row`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const call = (token: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as object, headers: bearer(token) });

async function setup() {
  const owner = await pluginUser('Owner');
  const ws = wss.create('A', owner.user.id);
  const member = await pluginUser('Mia');
  const viewer = await pluginUser('Vic');
  const serverAdmin = await pluginUser('Boss', true);
  wss.setMember(ws.id, owner.user.id, 'admin', { isServerAdmin: true });
  wss.setMember(ws.id, member.user.id, 'member', { isServerAdmin: true });
  wss.setMember(ws.id, viewer.user.id, 'viewer', { isServerAdmin: true });
  return { ws, w: `/api/w/${ws.id}`, owner, member, viewer, serverAdmin };
}

describe('the plugin token on workspace routes', () => {
  it('a member works with the token; a change is audited as the plugin', async () => {
    const { ws, w, member } = await setup();
    const list = await call(member.token, 'GET', `${w}/projects`);
    expect(list.statusCode, list.body).toBe(200);
    // A request the core serves: `core.request`, once answered.
    const created = await call(member.token, 'POST', `${w}/projects`, { name: 'Acme' });
    expect(created.statusCode, created.body).toBeLessThan(300);
    const core = await auditRow('core.request', ws.id);
    expect(core).toMatchObject({ actor_type: 'plugin', actor_id: member.user.id, client: 'plugin' });
    expect(core.actor_label).toBe(`${member.user.email} · ${TOKEN_NAME}`);
    // A platform route of the workspace: taking a lock.
    const creative = await call(member.token, 'POST', `${w}/projects/acme/creatives`, { title: 'Promo', brief, generate: false });
    expect(creative.statusCode, creative.body).toBeLessThan(300);
    const slug = (creative.json() as { slug: string }).slug;
    const lock = await call(member.token, 'POST', `${w}/locks`, { project: 'acme', scope: slug });
    expect(lock.statusCode, lock.body).toBe(200);
    const taken = await auditRow('lock.%', ws.id);
    expect(taken).toMatchObject({ actor_type: 'plugin', actor_id: member.user.id, client: 'plugin' });
    expect(taken.actor_label.endsWith(` · ${TOKEN_NAME}`)).toBe(true);
  });

  it('a workspace admin\'s budget change from the plugin is audited as the plugin; from the browser as before', async () => {
    const { ws, w, owner } = await setup();
    const caps = { totalUsd: 50, openaiUsd: null, elevenlabsUsd: null };
    const res = await call(owner.token, 'PUT', `${w}/budget`, caps);
    expect(res.statusCode, res.body).toBe(200);
    const row = await auditRow('budget.changed', ws.id);
    expect(row).toMatchObject({ actor_type: 'plugin', actor_label: `${owner.user.email} · ${TOKEN_NAME}`, client: 'plugin' });
    // A workspace admin signed in with a cookie (no 2FA): the row it always was, without a client.
    const { token: invite } = acc.createInvite({ email: 'web@x.test', createdBy: null });
    const web = (await acc.acceptInvite(invite, { name: 'Web', password: PW })).user;
    wss.setMember(ws.id, web.id, 'admin', { isServerAdmin: true });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: web.email, password: PW } });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const byWeb = await app.inject({ method: 'PUT', url: `${w}/budget`, payload: { ...caps, totalUsd: 60 }, headers: { cookie } });
    expect(byWeb.statusCode, byWeb.body).toBe(200);
    expect(await auditRow('budget.changed', ws.id)).toMatchObject({ actor_type: 'user', actor_id: web.id, actor_label: web.email, client: null });
  });

  it('a viewer is refused with 403 plugin-viewer, on forwarded and platform routes alike', async () => {
    const { w, viewer } = await setup();
    for (const url of [`${w}/projects`, `${w}/locks`]) {
      const res = await call(viewer.token, 'GET', url);
      expect(res.statusCode, url).toBe(403);
      expect(res.json(), url).toEqual({ code: 'plugin-viewer', error: t().platform.pluginViewer });
    }
  });

  it('a server admin who is not a member acts as a workspace admin, never as a server admin', async () => {
    const { w, serverAdmin } = await setup();
    const settings = await call(serverAdmin.token, 'PUT', `${w}/settings`, { theme: 'dark' });
    expect(settings.statusCode, settings.body).toBe(200);
    const language = await call(serverAdmin.token, 'PUT', `${w}/settings/language`, { language: 'en' });
    expect(language.statusCode, language.body).toBe(403);
    expect(language.json().code).toBe('role');
    // The agent-security settings are a server admin's alone: refused to the plugin.
    const security = await call(serverAdmin.token, 'PUT', `${w}/settings`, { extraAllowedDomains: ['example.com'] });
    expect(security.statusCode, security.body).toBe(403);
    // The platform's own workspace-admin routes let it in as a workspace admin.
    expect((await call(serverAdmin.token, 'GET', `${w}/members`)).statusCode).toBe(200);
  });

  it('a stranger to the workspace gets 404', async () => {
    const { w } = await setup();
    const stranger = await pluginUser('Stranger');
    expect((await call(stranger.token, 'GET', `${w}/projects`)).statusCode).toBe(404);
  });
});

describe('where the plugin token is refused', () => {
  it('403 plugin-not-allowed outside the workspace routes, /api/auth/me and git', async () => {
    const { serverAdmin } = await setup();
    for (const [method, url] of [
      ['GET', '/api/admin/users'],
      ['POST', '/api/auth/logout'],
      ['GET', '/api/auth/plugin-tokens'],
      ['DELETE', '/api/auth/plugin-tokens/x'],
      ['POST', '/api/auth/oauth/authorize'],
      ['POST', '/oauth/token'],
    ] as const) {
      const res = await call(serverAdmin.token, method, url);
      expect(res.statusCode, url).toBe(403);
      expect(res.json(), url).toEqual({ code: 'plugin-not-allowed', error: t().platform.pluginNotAllowed });
    }
  });

  it('403 plugin-not-allowed on a project\'s archive, unarchive and delete, even for a workspace admin', async () => {
    const { w, owner } = await setup();
    expect((await call(owner.token, 'POST', `${w}/projects`, { name: 'Acme' })).statusCode).toBeLessThan(300);
    for (const [method, url] of [['POST', `${w}/projects/acme/archive`], ['POST', `${w}/projects/acme/unarchive`], ['DELETE', `${w}/projects/acme`]] as const) {
      const res = await call(owner.token, method, url);
      expect(res.statusCode, url).toBe(403);
      expect(res.json(), url).toEqual({ code: 'plugin-not-allowed', error: t().platform.pluginNotAllowed });
    }
    expect((await call(owner.token, 'GET', `${w}/projects/acme`)).statusCode).toBe(200);
  });

  it('GET /api/auth/me answers with the workspaces and no cookie', async () => {
    const { ws, member } = await setup();
    const res = await call(member.token, 'GET', '/api/auth/me');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.json()).toMatchObject({ user: { id: member.user.id }, workspaces: [expect.objectContaining({ id: ws.id, role: 'member' })], totpPending: false, mustEnrollTotp: false });
  });

  it('a server admin\'s /api/auth/me lists the workspaces it is no member of as a workspace admin', async () => {
    const { ws, serverAdmin } = await setup();
    const res = await call(serverAdmin.token, 'GET', '/api/auth/me');
    expect(res.json().workspaces).toEqual([expect.objectContaining({ id: ws.id, role: 'admin' })]);
  });
});

describe('a token that is no longer valid', () => {
  const signedOut = { code: 'plugin-signed-out', error: t().platform.pluginSignedOut };

  it('revoked: 401 plugin-signed-out', async () => {
    const { w, member } = await setup();
    tokens.revoke(member.user.id, tokens.list(member.user.id)[0]!.id);
    const res = await call(member.token, 'GET', `${w}/projects`);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual(signedOut);
  });

  it('its user turned TOTP off: 401 plugin-signed-out', async () => {
    const { w, member } = await setup();
    acc.resetTotp(member.user.id);
    const res = await call(member.token, 'GET', `${w}/projects`);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual(signedOut);
  });

  it('garbage: 401 plugin-signed-out, wherever it is sent', async () => {
    for (const url of ['/api/w/00000000-0000-4000-8000-000000000000/projects', '/api/auth/me', '/api/admin/users']) {
      const res = await app.inject({ method: 'GET', url, headers: { authorization: 'Bearer garbage' } });
      expect(res.statusCode, url).toBe(401);
      expect(res.json(), url).toEqual(signedOut);
    }
  });

  it('the Bearer wins over a cookie session', async () => {
    const { w, member } = await setup();
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: member.user.email, password: PW } });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    tokens.revoke(member.user.id, tokens.list(member.user.id)[0]!.id);
    const res = await app.inject({ method: 'GET', url: `${w}/projects`, headers: { cookie, ...bearer(member.token) } });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual(signedOut);
  });
});
