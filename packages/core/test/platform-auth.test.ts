import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildPlatformApp } from '../src/platform/app.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { totpCode } from '../src/platform/crypto.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

const PW = 'correct horse battery';
const STEP = 30_000;

let dir: string;
let clock: number;
let key: Buffer;
let app: FastifyInstance;
let p: PlatformDb;
let acc: Accounts;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ms-platform-auth-'));
  clock = 1_800_000_000_000;
  key = randomBytes(32);
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, now: () => clock });
  // A second connection on the same database, for setting up and reading back what the routes did.
  p = openPlatformDb(dir);
  acc = new Accounts(p, key, () => clock);
});
afterEach(async () => {
  await app.close();
  p.close();
});

async function makeUser(email = 'ann@x.test', isAdmin = false) {
  const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
  return (await acc.acceptInvite(token, { name: 'Ann', password: PW })).user;
}

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie'];
  const line = (Array.isArray(raw) ? raw : [raw]).find((c): c is string => typeof c === 'string' && c.startsWith('ms_session='));
  if (!line) throw new Error('no ms_session cookie');
  return line.split(';')[0]!;
}

async function login(email = 'ann@x.test', password = PW, ip = '10.0.0.1') {
  return app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password }, remoteAddress: ip });
}

async function enableTotp(userId: string): Promise<string> {
  const { secret } = acc.beginTotp(userId);
  acc.confirmTotp(userId, totpCode(secret, Math.floor(clock / STEP)));
  clock += STEP; // the next code is a new step
  return secret;
}

function setRequireTotp(on: boolean) {
  p.db.prepare(`INSERT INTO server_settings (key, value_json) VALUES ('require_totp', ?)
    ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json`).run(JSON.stringify(on));
}

describe('platform auth', () => {
  it('login sets an HttpOnly cookie and /me answers', async () => {
    const user = await makeUser();
    const ws = new Workspaces(p, dir, () => clock).create('Studio', user.id);
    p.db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role, added_at) VALUES (?, ?, 'member', ?)`).run(ws.id, user.id, clock);

    const res = await login();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ next: 'done' });
    const setCookie = String(res.headers['set-cookie']);
    expect(setCookie).toMatch(/^ms_session=[A-Za-z0-9_-]{43};/);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).not.toContain('Secure');

    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: cookieOf(res) } });
    expect(me.statusCode).toBe(200);
    const body = me.json();
    expect(body.user).toMatchObject({ id: user.id, email: 'ann@x.test', name: 'Ann', totpEnabled: false });
    expect(body.workspaces).toEqual([expect.objectContaining({ id: ws.id, name: 'Studio', role: 'member' })]);
    expect(body.mustEnrollTotp).toBe(false);
    expect(body.totpPending).toBe(false);
    expect(new AuditLog(p).query({ action: 'auth.login' }).entries).toHaveLength(1);

    const out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: cookieOf(res) } });
    expect(out.statusCode).toBe(200);
    expect(String(out.headers['set-cookie'])).toContain('Max-Age=0');
    const after = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: cookieOf(res) } });
    expect(after.statusCode).toBe(401);
    expect(after.json().code).toBe('signed-out');
    expect(new AuditLog(p).query({ action: 'auth.logout' }).entries).toHaveLength(1);
  });

  it('signed out: /me answers 401 signed-out', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ code: 'signed-out', error: expect.any(String) });
  });

  it('wrong password → 401 bad-credentials and an auth.login_failed audit entry without the password', async () => {
    await makeUser();
    const res = await login('Ann@X.test', 'not-the-password-123');
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ code: 'bad-credentials', error: expect.any(String) });
    expect(res.headers['set-cookie']).toBeUndefined();
    const entries = new AuditLog(p).query({ action: 'auth.login_failed' }).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.target).toBe('ann@x.test');
    expect(JSON.stringify(entries)).not.toContain('not-the-password-123');
  });

  it('the fifth failure locks the email: 423 locked and an auth.locked entry', async () => {
    await makeUser();
    for (let i = 0; i < 5; i++) expect((await login(undefined, 'wrong-password-xx', `10.0.1.${i}`)).statusCode).toBe(401);
    const res = await login(undefined, PW, '10.0.2.1');
    expect(res.statusCode).toBe(423);
    expect(res.json().code).toBe('locked');
    expect(new AuditLog(p).query({ action: 'auth.locked' }).entries[0]!.target).toBe('ann@x.test');
  });

  it('malformed login body → 400 invalid-request', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'a@x.test' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('invalid-request');
  });

  it('TOTP user: login → next totp; /me says totpPending and workspace routes answer 403 2fa-pending; /api/auth/totp verifies', async () => {
    const user = await makeUser();
    const secret = await enableTotp(user.id);
    const res = await login();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ next: 'totp' });
    const cookie = cookieOf(res);

    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ totpPending: true, mustEnrollTotp: false, workspaces: [] });

    const w = await app.inject({ method: 'GET', url: `/api/w/${randomUUID()}/projects`, headers: { cookie } });
    expect(w.statusCode).toBe(403);
    expect(w.json().code).toBe('2fa-pending');
    const pw = await app.inject({ method: 'PUT', url: '/api/account/password', headers: { cookie }, payload: { current: PW, next: 'another long password' } });
    expect(pw.statusCode).toBe(403);
    expect(pw.json().code).toBe('2fa-pending');

    const bad = await app.inject({ method: 'POST', url: '/api/auth/totp', headers: { cookie }, payload: { code: '000000' === totpCode(secret, Math.floor(clock / STEP)) ? '111111' : '000000' } });
    expect(bad.statusCode).toBe(401);
    expect(bad.json().code).toBe('bad-totp');

    const ok = await app.inject({ method: 'POST', url: '/api/auth/totp', headers: { cookie }, payload: { code: totpCode(secret, Math.floor(clock / STEP)) } });
    expect(ok.statusCode).toBe(200);
    const me2 = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(me2.json().totpPending).toBe(false);
    // Past the guards: no workspace host yet.
    const w2 = await app.inject({ method: 'GET', url: `/api/w/${randomUUID()}/projects`, headers: { cookie } });
    expect(w2.statusCode).toBe(503);
    expect(new AuditLog(p).query({ action: 'auth.login' }).entries).toHaveLength(1);
  });

  it('five wrong TOTP codes lock the second factor: 423 locked, the pending session ends, auth.locked', async () => {
    const user = await makeUser();
    const secret = await enableTotp(user.id);
    const cookie = cookieOf(await login());
    const wrong = () => (totpCode(secret, Math.floor(clock / STEP)) === '000000' ? '111111' : '000000');
    for (let i = 0; i < 4; i++) {
      const r = await app.inject({ method: 'POST', url: '/api/auth/totp', headers: { cookie }, payload: { code: wrong() } });
      expect(r.json().code).toBe('bad-totp');
    }
    const fifth = await app.inject({ method: 'POST', url: '/api/auth/totp', headers: { cookie }, payload: { code: wrong() } });
    expect(fifth.statusCode).toBe(423);
    expect(fifth.json().code).toBe('locked');
    expect(String(fifth.headers['set-cookie'])).toContain('Max-Age=0');
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode).toBe(401);
    expect(new AuditLog(p).query({ action: 'auth.locked' }).entries[0]).toMatchObject({ actorId: user.id, details: { factor: 'totp' } });

    // A new sign-in with the password cannot pass the second factor while locked, even with the right code.
    const again = cookieOf(await login());
    const right = await app.inject({ method: 'POST', url: '/api/auth/totp', headers: { cookie: again }, payload: { code: totpCode(secret, Math.floor(clock / STEP)) } });
    expect(right.statusCode).toBe(423);
    clock += 15 * 60_000 + 1;
    const later = cookieOf(await login());
    const ok = await app.inject({ method: 'POST', url: '/api/auth/totp', headers: { cookie: later }, payload: { code: totpCode(secret, Math.floor(clock / STEP)) } });
    expect(ok.statusCode).toBe(200);
  });

  it('require_totp on: a user without TOTP can enrol and sign out but /api/w/... and /api/admin/... answer 403 2fa-required', async () => {
    await makeUser('boss@x.test', true);
    setRequireTotp(true);
    const res = await login('boss@x.test');
    expect(res.json()).toEqual({ next: 'done' });
    const cookie = cookieOf(res);

    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(me.json()).toMatchObject({ mustEnrollTotp: true, totpPending: false, workspaces: [] });

    for (const url of [`/api/w/${randomUUID()}/projects`, '/api/admin/users']) {
      const r = await app.inject({ method: 'GET', url, headers: { cookie } });
      expect(r.statusCode, url).toBe(403);
      expect(r.json().code, url).toBe('2fa-required');
    }
    const post = await app.inject({ method: 'POST', url: `/api/w/${randomUUID()}/projects`, headers: { cookie }, payload: {} });
    expect(post.json().code).toBe('2fa-required');
    const prof = await app.inject({ method: 'PUT', url: '/api/account/profile', headers: { cookie }, payload: { name: 'Bo' } });
    expect(prof.json().code).toBe('2fa-required');

    // Enrolment works.
    const begin = await app.inject({ method: 'POST', url: '/api/account/totp/begin', headers: { cookie }, payload: { password: PW } });
    expect(begin.statusCode).toBe(200);
    const { secret, uri } = begin.json();
    expect(uri).toMatch(/^otpauth:\/\/totp\//);
    const confirm = await app.inject({ method: 'POST', url: '/api/account/totp/confirm', headers: { cookie }, payload: { code: totpCode(secret, Math.floor(clock / STEP)) } });
    expect(confirm.statusCode).toBe(200);
    expect(new AuditLog(p).query({ action: 'auth.totp_enabled' }).entries).toHaveLength(1);
    const me2 = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(me2.json()).toMatchObject({ mustEnrollTotp: false, totpPending: false });
    const admin = await app.inject({ method: 'GET', url: '/api/admin/nothing-here', headers: { cookie } });
    expect(admin.statusCode).toBe(404); // past the guards; no such admin route

    // Sign out works too.
    const out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
    expect(out.statusCode).toBe(200);
  });

  it('workspace and admin paths without a session answer 401; a non-UUID workspace id answers 404 first', async () => {
    expect((await app.inject({ method: 'GET', url: `/api/w/${randomUUID()}/projects` })).json().code).toBe('signed-out');
    expect((await app.inject({ method: 'GET', url: '/api/admin/users' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/w/not-a-uuid/projects' })).statusCode).toBe(404);
  });

  it('cross-origin POST is refused 403 even with a valid cookie', async () => {
    await makeUser();
    const cookie = cookieOf(await login());
    const res = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie, origin: 'https://evil.example' } });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('cross-origin');
    // Still signed in.
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode).toBe(200);
    // Same origin passes.
    const same = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie, origin: 'http://localhost:80', host: 'localhost:80' } });
    expect(same.statusCode).toBe(200);
  });

  it('a configured origin is the only one accepted', async () => {
    const other = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, now: () => clock, origin: 'https://studio.example.com' });
    try {
      const bad = await other.inject({ method: 'POST', url: '/api/auth/logout', headers: { origin: 'http://localhost:80', host: 'localhost:80' } });
      expect(bad.statusCode).toBe(403);
      const ok = await other.inject({ method: 'POST', url: '/api/auth/logout', headers: { origin: 'https://studio.example.com' } });
      expect(ok.statusCode).toBe(200);
    } finally {
      await other.close();
    }
  });

  it('11th login attempt in a minute from one IP → 429', async () => {
    await makeUser();
    for (let i = 0; i < 10; i++) {
      const r = await login(`nobody${i}@x.test`, 'wrong-password-xx', '10.9.9.9');
      expect(r.statusCode).toBe(401);
    }
    const res = await login(undefined, PW, '10.9.9.9');
    expect(res.statusCode).toBe(429);
    expect(res.json().code).toBe('rate-limited');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    // Another IP is not affected; the window passes.
    expect((await login(undefined, PW, '10.9.9.8')).statusCode).toBe(200);
    clock += 61_000;
    expect((await login(undefined, PW, '10.9.9.9')).statusCode).toBe(200);
  });

  it('invite link: GET shows the email, POST creates the user and signs in', async () => {
    const admin = await makeUser('admin@x.test', true);
    const ws = new Workspaces(p, dir, () => clock).create('Studio', admin.id);
    const { token } = acc.createInvite({ email: 'new@x.test', workspaceId: ws.id, role: 'viewer', createdBy: admin.id });

    const info = await app.inject({ method: 'GET', url: `/api/auth/invite/${token}` });
    expect(info.statusCode).toBe(200);
    expect(info.json()).toEqual({ email: 'new@x.test', workspaceName: 'Studio' });
    const bad = await app.inject({ method: 'GET', url: '/api/auth/invite/nope' });
    expect(bad.statusCode).toBe(404);
    expect(bad.json().code).toBe('invite-invalid');

    const weak = await app.inject({ method: 'POST', url: `/api/auth/invite/${token}`, payload: { name: 'Neo', password: 'short' } });
    expect(weak.statusCode).toBe(400);
    expect(weak.json().code).toBe('password-weak');

    const res = await app.inject({ method: 'POST', url: `/api/auth/invite/${token}`, payload: { name: 'Neo', password: PW } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ next: 'done' });
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: cookieOf(res) } });
    expect(me.json().user).toMatchObject({ email: 'new@x.test', name: 'Neo' });
    expect(me.json().workspaces).toEqual([expect.objectContaining({ id: ws.id, role: 'viewer' })]);
    expect(new AuditLog(p).query({ action: 'invite.accepted' }).entries[0]!.target).toBe('new@x.test');

    const again = await app.inject({ method: 'POST', url: `/api/auth/invite/${token}`, payload: { name: 'Neo', password: PW } });
    expect(again.statusCode).toBe(400);
    expect(again.json().code).toBe('invite-invalid');
  });

  it('an invite for an existing account joins the workspace but does not sign in with the token', async () => {
    const user = await makeUser();
    const ws = new Workspaces(p, dir, () => clock).create('Other', user.id);
    const { token } = acc.createInvite({ email: 'ann@x.test', workspaceId: ws.id, role: 'member', createdBy: null });
    const res = await app.inject({ method: 'POST', url: `/api/auth/invite/${token}`, payload: { name: 'X', password: 'whatever-long-pw' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ next: 'login' });
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

describe('guarded scopes and errors', () => {
  async function withRoutes(logError?: (err: unknown) => void) {
    const hits: string[] = [];
    const other = await buildPlatformApp({
      dataDir: dir, secretKey: key, insecureCookies: true, now: () => clock, ...(logError ? { logError } : {}),
      routes: {
        workspace: (scope) => {
          scope.get('/:id/x', async () => { hits.push('w'); return { ok: true }; });
          scope.get('/:id/boom', async () => { throw new Error('SQLITE_CONSTRAINT secret detail'); });
        },
        admin: (scope) => { scope.get('/x', async () => { hits.push('admin'); return { ok: true }; }); },
      },
    });
    return { other, hits };
  }

  it('percent-encoded prefixes still meet the guards, never the handler', async () => {
    const { other, hits } = await withRoutes();
    try {
      const id = randomUUID();
      for (const url of ['/api/%61dmin/x', `/api/%77/${id}/x`, '/api/admin/x', `/api/w/${id}/x`]) {
        const r = await other.inject({ method: 'GET', url });
        expect(r.statusCode, url).toBe(401);
        expect(r.json().code, url).toBe('signed-out');
      }
      await makeUser('boss@x.test', true);
      setRequireTotp(true);
      const cookie = cookieOf(await other.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'boss@x.test', password: PW } }));
      for (const url of ['/api/%61dmin/x', `/api/%77/${id}/x`, `/api/w/${id}/%78`]) {
        const r = await other.inject({ method: 'GET', url, headers: { cookie } });
        expect(r.statusCode, url).toBe(403);
        expect(r.json().code, url).toBe('2fa-required');
      }
      expect((await other.inject({ method: 'GET', url: '/api/%77/not-a-uuid/x', headers: { cookie } })).statusCode).toBe(404);
      // An encoded "/" stays inside the id the router binds: never a UUID.
      for (const url of [`/api/w/${id}%2F..%2Fother/x`, `/api/w/${id}%2Fx`, `/api/%77/${id}%2F..%2F${id}/x`]) {
        const r = await other.inject({ method: 'GET', url, headers: { cookie } });
        expect(r.statusCode, url).toBe(404);
        expect(r.json().code, url).toBe('not-found');
      }
      const bad = await other.inject({ method: 'GET', url: '/api/w/%E0%A4%A/x', headers: { cookie } });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().code).toBe('invalid-request');
      expect(hits).toEqual([]);
      setRequireTotp(false);
      expect((await other.inject({ method: 'GET', url: '/api/%61dmin/x', headers: { cookie } })).statusCode).toBe(200);
      expect((await other.inject({ method: 'GET', url: `/api/%77/${id}/x`, headers: { cookie } })).statusCode).toBe(200);
      expect(hits).toEqual(['admin', 'w']);
    } finally {
      await other.close();
    }
  });

  it('tripwire: a route under /api/w or /api/admin registered outside the guarded scopes fails the build', async () => {
    // On the root instance itself: refused as it is registered.
    expect(() => app.get('/api/admin/x', async () => ({ ok: true }))).toThrow(/guarded scope/);
    expect(() => app.post('/api/w/:id/x', async () => ({ ok: true }))).toThrow(/guarded scope/);
    expect(() => app.get('/api/w', async () => ({ ok: true }))).toThrow(/guarded scope/);
    // In a plugin of the root (not one of the scopes): the start-up fails.
    const other = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, now: () => clock });
    other.register(async (child) => { child.get('/api/admin/sneaky', async () => ({ ok: true })); });
    await expect(other.ready()).rejects.toThrow(/guarded scope/);
    await other.close().catch(() => undefined);
    // Paths that only share the prefix's letters stay free; routes inside the scopes (nested plugins too) are fine.
    expect(() => app.get('/api/workspaces-free', async () => ({ ok: true }))).not.toThrow();
    const scoped = await buildPlatformApp({
      dataDir: dir, secretKey: key, insecureCookies: true, now: () => clock,
      routes: { admin: async (scope) => { await scope.register(async (nested) => { nested.get('/nested', async () => ({ ok: true })); }); } },
    });
    await expect(scoped.ready()).resolves.toBeDefined();
    await scoped.close();
  });

  it('a login "email" without @ is refused 400 and cannot lock anyone\'s second factor', async () => {
    const user = await makeUser();
    const secret = await enableTotp(user.id);
    for (let i = 0; i < 6; i++) {
      const r = await login(`totp:${user.id}`, 'wrong-password-xx', `10.3.0.${i}`);
      expect(r.statusCode).toBe(400);
      expect(r.json().code).toBe('invalid-request');
    }
    // Even recorded straight in the password namespace, such attempts do not count against TOTP.
    for (let i = 0; i < 5; i++) await acc.checkPassword(user.id, 'wrong-password-xx').catch(() => undefined);
    const cookie = cookieOf(await login());
    const ok = await app.inject({ method: 'POST', url: '/api/auth/totp', headers: { cookie }, payload: { code: totpCode(secret, Math.floor(clock / STEP)) } });
    expect(ok.statusCode).toBe(200);
  });

  it('a body that is not JSON → 400 invalid-request', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'content-type': 'application/json' }, payload: '{"email":' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ code: 'invalid-request', error: expect.any(String) });
  });

  it('an unexpected error → 500 internal, logged, without its message', async () => {
    const logged: unknown[] = [];
    const { other } = await withRoutes((err) => logged.push(err));
    try {
      await makeUser();
      const cookie = cookieOf(await other.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'ann@x.test', password: PW } }));
      const res = await other.inject({ method: 'GET', url: `/api/w/${randomUUID()}/boom`, headers: { cookie } });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ code: 'internal', error: expect.any(String) });
      expect(res.body).not.toContain('SQLITE');
      expect(logged).toHaveLength(1);
    } finally {
      await other.close();
    }
  });
});

describe('account routes', () => {
  async function signedIn() {
    const user = await makeUser();
    const res = await login();
    return { user, cookie: cookieOf(res) };
  }

  it('changes the password, keeping this session and ending the others', async () => {
    const { user, cookie } = await signedIn();
    const other = cookieOf(await login(undefined, PW, '10.0.0.2'));
    const wrong = await app.inject({ method: 'PUT', url: '/api/account/password', headers: { cookie }, payload: { current: 'nope-nope-nope', next: 'a brand new password' } });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().code).toBe('bad-credentials');
    const res = await app.inject({ method: 'PUT', url: '/api/account/password', headers: { cookie }, payload: { current: PW, next: 'a brand new password' } });
    expect(res.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: other } })).statusCode).toBe(401);
    const entries = new AuditLog(p).query({ action: 'account.password_changed' }).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.actorId).toBe(user.id);
    expect(JSON.stringify(entries)).not.toContain('a brand new password');
  });

  it('password and TOTP-disable attempts are rate limited per user', async () => {
    const { cookie } = await signedIn();
    for (let i = 0; i < 10; i++) {
      const r = await app.inject({ method: 'PUT', url: '/api/account/password', headers: { cookie }, payload: { current: `wrong-${i}-xxxxxx`, next: 'a brand new password' } });
      expect(r.statusCode).toBe(401);
    }
    const r = await app.inject({ method: 'PUT', url: '/api/account/password', headers: { cookie }, payload: { current: PW, next: 'a brand new password' } });
    expect(r.statusCode).toBe(429);
    const d = await app.inject({ method: 'POST', url: '/api/account/totp/disable', headers: { cookie }, payload: { password: PW, code: '123456' } });
    expect(d.statusCode).toBe(429);
  });

  it('enables and disables TOTP; begin while on answers 409 totp-already-enabled', async () => {
    const { cookie } = await signedIn();
    const { secret } = (await app.inject({ method: 'POST', url: '/api/account/totp/begin', headers: { cookie }, payload: { password: PW } })).json();
    const wrong = await app.inject({ method: 'POST', url: '/api/account/totp/confirm', headers: { cookie }, payload: { code: 'abcdef' } });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().code).toBe('invalid-request');
    expect((await app.inject({ method: 'POST', url: '/api/account/totp/confirm', headers: { cookie }, payload: { code: totpCode(secret, Math.floor(clock / STEP)) } })).statusCode).toBe(200);
    const again = await app.inject({ method: 'POST', url: '/api/account/totp/begin', headers: { cookie }, payload: { password: PW } });
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe('totp-already-enabled');
    // The session that enrolled stays verified.
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).json().totpPending).toBe(false);

    clock += STEP;
    const off = await app.inject({ method: 'POST', url: '/api/account/totp/disable', headers: { cookie }, payload: { password: PW, code: totpCode(secret, Math.floor(clock / STEP)) } });
    expect(off.statusCode).toBe(200);
    expect(new AuditLog(p).query({ action: 'auth.totp_disabled' }).entries).toHaveLength(1);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).json().user.totpEnabled).toBe(false);
  });

  it('starting 2FA enrolment needs the current password, counted by the per-user password limit', async () => {
    const { user, cookie } = await signedIn();
    const none = await app.inject({ method: 'POST', url: '/api/account/totp/begin', headers: { cookie } });
    expect(none.statusCode).toBe(400);
    expect(none.json().code).toBe('invalid-request');
    const wrong = await app.inject({ method: 'POST', url: '/api/account/totp/begin', headers: { cookie }, payload: { password: 'not-the-password' } });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().code).toBe('bad-credentials');
    // Nothing pending was created by the refused attempt.
    const row = p.db.prepare('SELECT totp_pending_enc FROM users WHERE id = ?').get(user.id) as { totp_pending_enc: string | null };
    expect(row.totp_pending_enc).toBeNull();
    // Ten attempts in all (the empty body counted too) ...
    for (let i = 0; i < 8; i++) {
      const r = await app.inject({ method: 'POST', url: '/api/account/totp/begin', headers: { cookie }, payload: { password: `wrong-${i}` } });
      expect(r.statusCode).toBe(401);
    }
    // The eleventh password attempt of this user in the minute: refused, whichever route.
    const limited = await app.inject({ method: 'POST', url: '/api/account/totp/begin', headers: { cookie }, payload: { password: PW } });
    expect(limited.statusCode).toBe(429);
    const pw = await app.inject({ method: 'PUT', url: '/api/account/password', headers: { cookie }, payload: { current: PW, next: 'a brand new password' } });
    expect(pw.statusCode).toBe(429);
    clock += 60_001;
    const ok = await app.inject({ method: 'POST', url: '/api/account/totp/begin', headers: { cookie }, payload: { password: PW } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().uri).toMatch(/^otpauth:/);
  });

  it('TOTP cannot be turned off while the server requires it', async () => {
    const { user, cookie } = await signedIn();
    const secret = await enableTotp(user.id);
    setRequireTotp(true);
    const res = await app.inject({ method: 'POST', url: '/api/account/totp/disable', headers: { cookie }, payload: { password: PW, code: totpCode(secret, Math.floor(clock / STEP)) } });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('2fa-required');
  });

  it('updates the profile name', async () => {
    const { cookie } = await signedIn();
    const res = await app.inject({ method: 'PUT', url: '/api/account/profile', headers: { cookie }, payload: { name: '  Ann B.  ' } });
    expect(res.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).json().user.name).toBe('Ann B.');
    const empty = await app.inject({ method: 'PUT', url: '/api/account/profile', headers: { cookie }, payload: { name: '   ' } });
    expect(empty.statusCode).toBe(400);
  });

  it('account routes answer 401 signed out', async () => {
    const res = await app.inject({ method: 'PUT', url: '/api/account/profile', payload: { name: 'x' } });
    expect(res.statusCode).toBe(401);
  });
});
