import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildPlatformApp } from '../src/platform/app.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { totpCode } from '../src/platform/crypto.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { PluginTokens } from '../src/platform/plugin-tokens.ts';

const PW = 'correct horse battery';
const STEP = 30_000;
const REDIRECT = 'http://127.0.0.1:5123/callback';

let dir: string;
let clock: number;
let key: Buffer;
let app: FastifyInstance;
let p: PlatformDb;
let acc: Accounts;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ms-platform-oauth-'));
  clock = 1_800_000_000_000;
  key = randomBytes(32);
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, now: () => clock });
  p = openPlatformDb(dir);
  acc = new Accounts(p, key, () => clock);
});
afterEach(async () => {
  await app.close();
  p.close();
});

const stepNow = () => Math.floor(clock / STEP);
const challengeOf = (v: string) => createHash('sha256').update(v).digest('base64url');

async function makeUser(email = 'ann@x.test') {
  const { token } = acc.createInvite({ email, createdBy: null });
  return (await acc.acceptInvite(token, { name: 'Ann', password: PW })).user;
}

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie'];
  const line = (Array.isArray(raw) ? raw : [raw]).find((c): c is string => typeof c === 'string' && c.startsWith('ms_session='));
  if (!line) throw new Error('no ms_session cookie');
  return line.split(';')[0]!;
}

/** Signs in (with the TOTP step when `secret` is given) and returns the cookie of a complete session. */
async function signIn(email = 'ann@x.test', secret?: string): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW } });
  const cookie = cookieOf(res);
  if (secret) {
    const t = await app.inject({ method: 'POST', url: '/api/auth/totp', headers: { cookie }, payload: { code: totpCode(secret, stepNow()) } });
    expect(t.statusCode).toBe(200);
  }
  return cookie;
}

/** A user with TOTP on, signed in; the clock moves to a fresh step for the next code. */
async function totpUser(email = 'ann@x.test') {
  const user = await makeUser(email);
  const { secret } = acc.beginTotp(user.id);
  acc.confirmTotp(user.id, totpCode(secret, stepNow()));
  clock += STEP;
  const cookie = await signIn(email, secret);
  const usedStep = stepNow();
  clock += STEP;
  return { user, secret, cookie, usedStep };
}

function authorize(cookie: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return app.inject({ method: 'POST', url: '/api/auth/oauth/authorize', headers: { cookie, ...headers }, payload: body });
}

const authorizeBody = (code: string, verifier: string, extra: Record<string, unknown> = {}) => ({
  redirectUri: REDIRECT, codeChallenge: challengeOf(verifier), state: 'st-1', clientName: 'Claude Code', code, ...extra,
});

describe('plugin OAuth', () => {
  it('GET /oauth/authorize sends the browser to the consent screen with the same query', async () => {
    const res = await app.inject({ method: 'GET', url: '/oauth/authorize?a=1' });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/#/connect?a=1');
  });

  it('authorize without TOTP → 403 totp-required', async () => {
    await makeUser();
    const cookie = await signIn();
    const res = await authorize(cookie, authorizeBody('123456', randomBytes(32).toString('base64url')));
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('totp-required');
  });

  it('authorize with a wrong code → 400 bad-totp and plugin.mfa_failed', async () => {
    const { secret, cookie } = await totpUser();
    const wrong = totpCode(secret, stepNow()) === '000000' ? '111111' : '000000';
    const res = await authorize(cookie, authorizeBody(wrong, randomBytes(32).toString('base64url')));
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-totp');
    expect(new AuditLog(p).query({ action: 'plugin.mfa_failed' }).entries).toHaveLength(1);
  });

  it('authorize with a code whose step was already used → 400', async () => {
    const { secret, cookie, usedStep } = await totpUser();
    const res = await authorize(cookie, authorizeBody(totpCode(secret, usedStep), randomBytes(32).toString('base64url')));
    expect(res.statusCode).toBe(400);
  });

  it('authorize refuses a redirect that is not loopback', async () => {
    const { secret, cookie } = await totpUser();
    const res = await authorize(cookie, authorizeBody(totpCode(secret, stepNow()), randomBytes(32).toString('base64url'), { redirectUri: 'http://evil.com:5/callback' }));
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('invalid-redirect');
  });

  it('cross-origin authorize → 403', async () => {
    const { secret, cookie } = await totpUser();
    const res = await authorize(cookie, authorizeBody(totpCode(secret, stepNow()), randomBytes(32).toString('base64url')), { origin: 'http://evil.test' });
    expect(res.statusCode).toBe(403);
  });

  it('full flow: authorize, token, list, revoke', async () => {
    const { secret, cookie } = await totpUser();
    const verifier = randomBytes(32).toString('base64url');
    const res = await authorize(cookie, authorizeBody(totpCode(secret, stepNow()), verifier));
    expect(res.statusCode).toBe(200);
    const redirect = new URL(res.json().redirect);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT);
    expect(redirect.searchParams.get('state')).toBe('st-1');
    const code = redirect.searchParams.get('code')!;
    expect(new AuditLog(p).query({ action: 'plugin.authorized' }).entries[0]!.details).toEqual({ client: 'Claude Code' });

    const bad = await app.inject({
      method: 'POST', url: '/oauth/token',
      payload: { grant_type: 'authorization_code', code, code_verifier: randomBytes(32).toString('base64url'), redirect_uri: REDIRECT },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: 'invalid_grant' });

    // The failed attempt above spent the code: a new one.
    const res2 = await authorize(cookie, authorizeBody(totpCode(secret, stepNow() + 1), verifier));
    expect(res2.statusCode).toBe(200);
    const code2 = new URL(res2.json().redirect).searchParams.get('code')!;
    const tok = await app.inject({
      method: 'POST', url: '/oauth/token',
      payload: { grant_type: 'authorization_code', code: code2, code_verifier: verifier, redirect_uri: REDIRECT },
    });
    expect(tok.statusCode).toBe(200);
    const body = tok.json();
    expect(body).toMatchObject({ token_type: 'Bearer', expires_in: 7_776_000, user: { email: 'ann@x.test', name: 'Ann' } });
    expect(body.access_token).toMatch(/^ms_[A-Za-z0-9_-]{43}$/);
    expect(new AuditLog(p).query({ action: 'plugin.token.issued' }).entries).toHaveLength(1);

    const list = await app.inject({ method: 'GET', url: '/api/auth/plugin-tokens', headers: { cookie } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([expect.objectContaining({ name: 'Claude Code', lastUsedAt: null })]);
    const id = list.json()[0].id as string;

    // Another user's token: 404 for Ann.
    const bob = await makeUser('bob@x.test');
    const { secret: bobSecret } = acc.beginTotp(bob.id);
    acc.confirmTotp(bob.id, totpCode(bobSecret, stepNow()));
    const bobTokens = new PluginTokens(p, () => clock);
    const v = randomBytes(32).toString('base64url');
    const bobCode = bobTokens.createCode({ userId: bob.id, codeChallenge: challengeOf(v), redirectUri: REDIRECT, clientName: 'Bob' });
    const bobToken = bobTokens.exchange({ code: bobCode, codeVerifier: v, redirectUri: REDIRECT })!;
    const bobId = bobTokens.verify(bobToken.token)!.tokenId;
    const other = await app.inject({ method: 'DELETE', url: `/api/auth/plugin-tokens/${bobId}`, headers: { cookie } });
    expect(other.statusCode).toBe(404);
    expect(bobTokens.verify(bobToken.token)).not.toBeNull();

    const del = await app.inject({ method: 'DELETE', url: `/api/auth/plugin-tokens/${id}`, headers: { cookie } });
    expect(del.statusCode).toBe(204);
    expect(new AuditLog(p).query({ action: 'plugin.token.revoked' }).entries).toHaveLength(1);
    const after = await app.inject({ method: 'GET', url: '/api/auth/plugin-tokens', headers: { cookie } });
    expect(after.json()).toEqual([]);
  });

  it('an admin disabling a user revokes their plugin tokens', async () => {
    const { user } = await totpUser();
    const t = new PluginTokens(p, () => clock);
    const v = randomBytes(32).toString('base64url');
    const code = t.createCode({ userId: user.id, codeChallenge: challengeOf(v), redirectUri: REDIRECT, clientName: 'c' });
    t.exchange({ code, codeVerifier: v, redirectUri: REDIRECT });
    const { token } = acc.createInvite({ email: 'root@x.test', isAdmin: true, createdBy: null });
    await acc.acceptInvite(token, { name: 'Root', password: PW });
    const adminCookie = await signIn('root@x.test');
    const res = await app.inject({ method: 'PUT', url: `/api/admin/users/${user.id}`, headers: { cookie: adminCookie }, payload: { disabled: true } });
    expect(res.statusCode).toBe(200);
    const live = p.db.prepare('SELECT COUNT(*) AS n FROM api_tokens WHERE revoked_at IS NULL').get() as { n: number };
    expect(live.n).toBe(0);
  });
  /** A token issued for the user directly (the store, a second connection). */
  function issueFor(userId: string): string {
    const t = new PluginTokens(p, () => clock);
    const v = randomBytes(32).toString('base64url');
    const code = t.createCode({ userId, codeChallenge: challengeOf(v), redirectUri: REDIRECT, clientName: 'c' });
    return t.exchange({ code, codeVerifier: v, redirectUri: REDIRECT })!.token;
  }

  /** Enrolls a new second factor for the user (as they would after losing the old one). */
  function reEnroll(userId: string) {
    const { secret } = acc.beginTotp(userId);
    acc.confirmTotp(userId, totpCode(secret, stepNow()));
  }

  it('an admin TOTP reset revokes the plugin tokens: a new factor does not revive them', async () => {
    const { user } = await totpUser();
    const old = issueFor(user.id);
    const { token } = acc.createInvite({ email: 'root@x.test', isAdmin: true, createdBy: null });
    await acc.acceptInvite(token, { name: 'Root', password: PW });
    const adminCookie = await signIn('root@x.test');
    const res = await app.inject({ method: 'POST', url: `/api/admin/users/${user.id}/reset-totp`, headers: { cookie: adminCookie } });
    expect(res.statusCode).toBe(200);
    clock += STEP;
    reEnroll(user.id);
    expect(new PluginTokens(p, () => clock).verify(old)).toBeNull();
  });

  it('turning TOTP off revokes the plugin tokens: a new factor does not revive them', async () => {
    const { user, secret, cookie } = await totpUser();
    const old = issueFor(user.id);
    const res = await app.inject({
      method: 'POST', url: '/api/account/totp/disable', headers: { cookie }, payload: { password: PW, code: totpCode(secret, stepNow()) },
    });
    expect(res.statusCode).toBe(200);
    clock += STEP;
    reEnroll(user.id);
    expect(new PluginTokens(p, () => clock).verify(old)).toBeNull();
  });
});
