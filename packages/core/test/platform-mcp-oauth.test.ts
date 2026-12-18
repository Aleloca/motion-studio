// @vitest-environment node
/**
 * Remote MCP, Task 1: the OAuth 2.1 authorization server for the connectors (claude.ai, the Claude apps, Claude Code).
 * Metadata, redirect rules, DCR, CIMD, consent, form-encoded token requests, rotating refresh tokens, connections.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { totpCode } from '../src/platform/crypto.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { McpConnections, type TokenPair } from '../src/platform/mcp/connections.ts';
import { isAllowedRedirect } from '../src/platform/mcp/oauth-clients.ts';

const ORIGIN = 'https://studio.test';
const RESOURCE = `${ORIGIN}/mcp`;
const PW = 'correct horse battery';
const STEP = 30_000;
const CC = 'https://claude.ai/oauth/claude-code-client-metadata';
const CC_REDIRECT = 'http://localhost:4111/callback';
const CLAUDE_AI_REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

let dir: string;
let clock: number;
let app: FastifyInstance;
let p: PlatformDb;
let acc: Accounts;
let fetched: string[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ms-mcp-oauth-'));
  clock = 1_800_000_000_000;
  fetched = [];
  const key = randomBytes(32);
  app = await buildPlatformApp({
    dataDir: dir, secretKey: key, insecureCookies: true, origin: ORIGIN, now: () => clock, logError: () => {},
    fetchClientMetadata: async (url) => {
      fetched.push(url);
      if (url !== CC) throw new Error('unreachable');
      return {
        client_id: CC, client_name: 'Claude Code', redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
      };
    },
  });
  p = openPlatformDb(dir);
  acc = new Accounts(p, key, () => clock);
});
afterEach(async () => {
  await app.close();
  p.close();
  await rm(dir, { recursive: true, force: true });
});

const stepNow = () => Math.floor(clock / STEP);
const challengeOf = (v: string) => createHash('sha256').update(v).digest('base64url');
const conns = () => new McpConnections(p, () => clock);

let n = 0;
async function makeUser(isAdmin = false) {
  const email = `u${++n}@x.test`;
  const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
  return (await acc.acceptInvite(token, { name: 'Ann', password: PW })).user;
}

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie'];
  const line = (Array.isArray(raw) ? raw : [raw]).find((c): c is string => typeof c === 'string' && c.startsWith('ms_session='));
  if (!line) throw new Error('no ms_session cookie');
  return line.split(';')[0]!;
}

async function signIn(email: string, secret?: string): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW } });
  const cookie = cookieOf(res);
  if (secret) {
    const r = await app.inject({ method: 'POST', url: '/api/auth/totp', headers: { cookie }, payload: { code: totpCode(secret, stepNow()) } });
    expect(r.statusCode).toBe(200);
  }
  return cookie;
}

/** A user with TOTP on, signed in; the clock moves to a fresh step for the next code. */
async function totpUser() {
  const user = await makeUser();
  const { secret } = acc.beginTotp(user.id);
  acc.confirmTotp(user.id, totpCode(secret, stepNow()));
  clock += STEP;
  const cookie = await signIn(user.email, secret);
  clock += STEP;
  return { user, secret, cookie };
}

const authorizeQuery = (o: { clientId?: string; redirectUri?: string; challenge: string }) => new URLSearchParams({
  response_type: 'code', client_id: o.clientId ?? CC, redirect_uri: o.redirectUri ?? CC_REDIRECT, code_challenge: o.challenge,
  code_challenge_method: 'S256', state: 's', resource: RESOURCE,
}).toString();

function consent(cookie: string, body: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: '/api/auth/oauth/authorize', headers: { cookie }, payload: body });
}

function token(fields: Record<string, string>) {
  return app.inject({ method: 'POST', url: '/oauth/token', headers: FORM, payload: new URLSearchParams(fields).toString() });
}

/** The whole Claude Code flow: authorize, consent, code exchange. */
async function connect(who?: Awaited<ReturnType<typeof totpUser>>) {
  const u = who ?? await totpUser();
  const verifier = randomBytes(32).toString('base64url');
  const challenge = challengeOf(verifier);
  const start = await app.inject({ method: 'GET', url: `/oauth/authorize?${authorizeQuery({ challenge })}` });
  expect(start.statusCode, start.body).toBe(302);
  const ok = await consent(u.cookie, {
    clientId: CC, redirectUri: CC_REDIRECT, codeChallenge: challenge, state: 's', resource: RESOURCE, code: totpCode(u.secret, stepNow()),
  });
  expect(ok.statusCode, ok.body).toBe(200);
  clock += STEP; // the next consent needs a fresh step
  const back = new URL(ok.json().redirect as string);
  const code = back.searchParams.get('code')!;
  const res = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CC_REDIRECT, client_id: CC, resource: RESOURCE });
  expect(res.statusCode, res.body).toBe(200);
  return { ...u, pair: res.json() as TokenPair, start, back };
}

describe('metadata', () => {
  it('protected resource and authorization server documents', async () => {
    for (const url of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(200);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.json().resource).toBe(RESOURCE);
      expect(res.json().authorization_servers[0]).toBe(ORIGIN);
    }
    const as = await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' });
    expect(as.statusCode).toBe(200);
    expect(as.json()).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
      grant_types_supported: ['authorization_code', 'refresh_token'],
      scopes_supported: ['projects'],
      response_types_supported: ['code'],
    });
    // Any other well-known path is a JSON 404, never the SPA.
    const other = await app.inject({ method: 'GET', url: '/.well-known/openid-configuration' });
    expect(other.statusCode).toBe(404);
    expect(other.json().code).toBe('not-found');
  });
});

describe('redirect rules', () => {
  it('claude.ai exactly, loopback /callback on any port, and only when registered', () => {
    expect(isAllowedRedirect(CLAUDE_AI_REDIRECT, [CLAUDE_AI_REDIRECT])).toBe(true);
    expect(isAllowedRedirect('http://localhost:5555/callback', ['http://localhost/callback'])).toBe(true);
    expect(isAllowedRedirect('http://127.0.0.1:5555/callback', ['http://localhost/callback'])).toBe(false);
    expect(isAllowedRedirect('http://[::1]:5555/callback', ['http://[::1]/callback'])).toBe(true);
    expect(isAllowedRedirect('https://evil.example/cb', ['https://evil.example/cb'])).toBe(false);
    expect(isAllowedRedirect(CLAUDE_AI_REDIRECT, [])).toBe(false);
    expect(isAllowedRedirect('http://localhost:5555/other', ['http://localhost/other'])).toBe(false);
    expect(isAllowedRedirect('http://localhost:5555/callback#x', ['http://localhost/callback'])).toBe(false);
    expect(isAllowedRedirect('http://user@localhost:5555/callback', ['http://localhost/callback'])).toBe(false);
    expect(isAllowedRedirect(`${CLAUDE_AI_REDIRECT}?x=1`, [CLAUDE_AI_REDIRECT])).toBe(false);
  });
});

describe('DCR', () => {
  it('registers a public client', async () => {
    const res = await app.inject({
      method: 'POST', url: '/oauth/register', payload: { redirect_uris: [CLAUDE_AI_REDIRECT], client_name: 'Claude', scope: 'projects' },
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({ client_name: 'Claude', redirect_uris: [CLAUDE_AI_REDIRECT], token_endpoint_auth_method: 'none' });
    expect(typeof body.client_id).toBe('string');
    expect(res.headers['cache-control']).toBe('no-store');

    // The registered client may start a sign-in with its redirect, never with another one.
    const challenge = challengeOf(randomBytes(32).toString('base64url'));
    const ok = await app.inject({ method: 'GET', url: `/oauth/authorize?${authorizeQuery({ clientId: body.client_id, redirectUri: CLAUDE_AI_REDIRECT, challenge })}` });
    expect(ok.statusCode).toBe(302);
    expect(ok.headers.location).toMatch(/^\/#\/connect\?/);
    const bad = await app.inject({ method: 'GET', url: `/oauth/authorize?${authorizeQuery({ clientId: body.client_id, redirectUri: 'http://localhost:4111/callback', challenge })}` });
    expect(bad.statusCode).toBe(400);
    expect(bad.headers.location).toBeUndefined();

    // R2: another auth method or grant type asked is replaced (RFC 7591 §3.2.1): a public client, the supported grants.
    const secret = await app.inject({
      method: 'POST', url: '/oauth/register',
      payload: { redirect_uris: [CLAUDE_AI_REDIRECT], client_name: 'Claude', token_endpoint_auth_method: 'client_secret_basic', grant_types: ['authorization_code', 'client_credentials'] },
    });
    expect(secret.statusCode, secret.body).toBe(201);
    expect(secret.json()).toMatchObject({ token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] });
    const odd = await app.inject({
      method: 'POST', url: '/oauth/register', payload: { redirect_uris: [CLAUDE_AI_REDIRECT], token_endpoint_auth_method: 'private_key_jwt', grant_types: 'nope' },
    });
    expect(odd.statusCode, odd.body).toBe(201);
    expect(odd.json().token_endpoint_auth_method).toBe('none');

    const evil = await app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: ['https://evil.example/cb'] } });
    expect(evil.statusCode).toBe(400);
    expect(evil.json().error).toBe('invalid_redirect_uri');
  });
});

describe('authorize', () => {
  it('an unknown client or a redirect it did not declare is a 400 page, never a redirect', async () => {
    const challenge = challengeOf(randomBytes(32).toString('base64url'));
    for (const q of [
      authorizeQuery({ clientId: 'https://unknown.example/meta', challenge }),
      authorizeQuery({ redirectUri: 'https://evil.example/cb', challenge }),
      authorizeQuery({ clientId: 'nope', challenge }),
    ]) {
      const res = await app.inject({ method: 'GET', url: `/oauth/authorize?${q}` });
      expect(res.statusCode, q).toBe(400);
      expect(res.headers.location).toBeUndefined();
      expect(res.headers['content-type']).toMatch(/text\/html/);
    }
  });

  it('a request without PKCE S256 goes back to the client with invalid_request', async () => {
    const q = new URLSearchParams(authorizeQuery({ challenge: 'x' }));
    q.set('code_challenge_method', 'plain');
    const res = await app.inject({ method: 'GET', url: `/oauth/authorize?${q}` });
    expect(res.statusCode).toBe(302);
    const back = new URL(res.headers.location as string);
    expect(`${back.origin}${back.pathname}`).toBe(CC_REDIRECT);
    expect(back.searchParams.get('error')).toBe('invalid_request');
    expect(back.searchParams.get('state')).toBe('s');
  });
});

describe('CIMD client', () => {
  it('full flow with form-encoded token request', async () => {
    const { pair, start, back } = await connect();
    expect(start.headers.location).toMatch(/^\/#\/connect\?/);
    const shown = new URLSearchParams((start.headers.location as string).split('?')[1]);
    expect(shown.get('client_name')).toBe('Claude Code');
    expect(back.searchParams.get('state')).toBe('s');
    expect(pair).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'projects' });
    expect(pair.access_token).toMatch(/^msa_[A-Za-z0-9_-]{43}$/);
    expect(pair.refresh_token).toMatch(/^msr_[A-Za-z0-9_-]{43}$/);
    expect(conns().verifyAccess(pair.access_token)).toMatchObject({ clientName: 'Claude Code' });
    // The metadata document was fetched once, then cached.
    expect(fetched).toEqual([CC]);
    // Only hashes are stored.
    const raw = p.db.prepare('SELECT token_hash FROM mcp_tokens').all() as { token_hash: string }[];
    expect(raw.map((r) => r.token_hash)).not.toContain(pair.access_token);
  });

  it('a JSON token request works too; a wrong resource is refused', async () => {
    const u = await totpUser();
    const verifier = randomBytes(32).toString('base64url');
    const ok = await consent(u.cookie, {
      clientId: CC, redirectUri: CC_REDIRECT, codeChallenge: challengeOf(verifier), state: 's', resource: RESOURCE, code: totpCode(u.secret, stepNow()),
    });
    const code = new URL(ok.json().redirect as string).searchParams.get('code')!;
    const wrong = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CC_REDIRECT, client_id: CC, resource: `${ORIGIN}/git` });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json()).toEqual({ error: 'invalid_request' });
    expect(wrong.headers['cache-control']).toBe('no-store');

    clock += STEP;
    const ok2 = await consent(u.cookie, {
      clientId: CC, redirectUri: CC_REDIRECT, codeChallenge: challengeOf(verifier), state: 's', resource: RESOURCE, code: totpCode(u.secret, stepNow()),
    });
    const code2 = new URL(ok2.json().redirect as string).searchParams.get('code')!;
    const json = await app.inject({
      method: 'POST', url: '/oauth/token',
      payload: { grant_type: 'authorization_code', code: code2, code_verifier: verifier, redirect_uri: CC_REDIRECT, client_id: CC },
    });
    expect(json.statusCode, json.body).toBe(200);
    expect(json.json().access_token).toMatch(/^msa_/);
  });

  it('unknown grants and missing fields answer RFC 6749 errors', async () => {
    expect((await token({ grant_type: 'password', client_id: CC })).json()).toEqual({ error: 'unsupported_grant_type' });
    expect((await token({ grant_type: 'refresh_token', client_id: CC })).json()).toEqual({ error: 'invalid_request' });
    const unknown = await token({ grant_type: 'refresh_token', client_id: 'nope', refresh_token: `msr_${'a'.repeat(43)}` });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json()).toEqual({ error: 'invalid_client' });
  });
});

describe('refresh rotates', () => {
  it('reuse of a rotated refresh token after 30 s revokes the connection', async () => {
    const { pair } = await connect();
    const r1 = await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: CC, resource: RESOURCE });
    expect(r1.statusCode, r1.body).toBe(200);
    const next = r1.json() as TokenPair;
    expect(next.refresh_token).not.toBe(pair.refresh_token);
    expect(conns().verifyAccess(next.access_token)).not.toBeNull();
    clock += 31_000;
    const reuse = await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: CC });
    expect(reuse.statusCode).toBe(400);
    expect(reuse.json()).toEqual({ error: 'invalid_grant' });
    expect(conns().verifyAccess(next.access_token)).toBeNull();
    expect((await token({ grant_type: 'refresh_token', refresh_token: next.refresh_token, client_id: CC })).json()).toEqual({ error: 'invalid_grant' });
  });

  it('two refreshes 1 s apart: one wins, the connection still works', async () => {
    const { pair } = await connect();
    const a = await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: CC });
    clock += 1_000;
    const b = await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: CC });
    expect([a.statusCode, b.statusCode]).toEqual([200, 400]);
    expect(b.json()).toEqual({ error: 'invalid_grant' });
    const next = a.json() as TokenPair;
    expect(conns().verifyAccess(next.access_token)).not.toBeNull();
    const c = await token({ grant_type: 'refresh_token', refresh_token: next.refresh_token, client_id: CC });
    expect(c.statusCode).toBe(200);
  });

  it('a refresh token is bound to its client', async () => {
    const { pair } = await connect();
    const other = await app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [CLAUDE_AI_REDIRECT] } });
    const res = await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: other.json().client_id });
    expect(res.json()).toEqual({ error: 'invalid_grant' });
  });
});

describe('access token lifetime', () => {
  it('expires after 3600 s', async () => {
    const { pair } = await connect();
    clock += 3_599_000;
    expect(conns().verifyAccess(pair.access_token)).not.toBeNull();
    clock += 2_000;
    expect(conns().verifyAccess(pair.access_token)).toBeNull();
  });
});

describe('codes', () => {
  it('are single use and bound to client and redirect', async () => {
    const u = await totpUser();
    const verifier = randomBytes(32).toString('base64url');
    const codeFor = async () => {
      const ok = await consent(u.cookie, {
        clientId: CC, redirectUri: CC_REDIRECT, codeChallenge: challengeOf(verifier), state: 's', resource: RESOURCE, code: totpCode(u.secret, stepNow()),
      });
      expect(ok.statusCode, ok.body).toBe(200);
      clock += STEP;
      return new URL(ok.json().redirect as string).searchParams.get('code')!;
    };
    const exchange = (code: string, o: { client_id?: string; redirect_uri?: string } = {}) =>
      token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CC_REDIRECT, client_id: CC, ...o });

    const c1 = await codeFor();
    expect((await exchange(c1)).statusCode).toBe(200);
    expect((await exchange(c1)).json()).toEqual({ error: 'invalid_grant' });

    const dcr = await app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [CLAUDE_AI_REDIRECT] } });
    const c2 = await codeFor();
    expect((await exchange(c2, { client_id: dcr.json().client_id })).json()).toEqual({ error: 'invalid_grant' });

    const c3 = await codeFor();
    expect((await exchange(c3, { redirect_uri: 'http://localhost:4112/callback' })).json()).toEqual({ error: 'invalid_grant' });

    const c4 = await codeFor();
    clock += 61_000;
    expect((await exchange(c4)).json()).toEqual({ error: 'invalid_grant' });
  });
});

describe('consent', () => {
  it('requires TOTP and a fresh code', async () => {
    const u = await totpUser();
    const body = { clientId: CC, redirectUri: CC_REDIRECT, codeChallenge: challengeOf(randomBytes(32).toString('base64url')), state: 's', resource: RESOURCE };
    const none = await consent(u.cookie, body);
    expect(none.statusCode).toBe(400);
    expect(none.json().code).toBe('bad-totp');
    const wrong = totpCode(u.secret, stepNow()) === '000000' ? '111111' : '000000';
    const bad = await consent(u.cookie, { ...body, code: wrong });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBe('bad-totp');
    const evil = await consent(u.cookie, { ...body, redirectUri: 'https://evil.example/cb', code: totpCode(u.secret, stepNow()) });
    expect(evil.statusCode).toBe(400);
    expect(evil.json().code).toBe('invalid-redirect');

    const plain = await makeUser();
    const cookie = await signIn(plain.email);
    const res = await consent(cookie, { ...body, code: '123456' });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('totp-required');
  });
});

describe('consent client lookup', () => {
  it('names the client and the redirect host for a session, refuses anything else', async () => {
    const u = await totpUser();
    const url = (q: Record<string, string>) => `/api/auth/oauth/client?${new URLSearchParams(q)}`;
    const ok = await app.inject({ method: 'GET', url: url({ client_id: CC, redirect_uri: CC_REDIRECT }), headers: { cookie: u.cookie } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ name: 'Claude Code', redirectHost: 'localhost' });
    const badClient = await app.inject({ method: 'GET', url: url({ client_id: 'https://nope.example/x', redirect_uri: CC_REDIRECT }), headers: { cookie: u.cookie } });
    expect(badClient.statusCode).toBe(400);
    expect(badClient.json().code).toBe('invalid-client');
    const badRedirect = await app.inject({ method: 'GET', url: url({ client_id: CC, redirect_uri: 'https://evil.example/cb' }), headers: { cookie: u.cookie } });
    expect(badRedirect.statusCode).toBe(400);
    expect(badRedirect.json().code).toBe('invalid-redirect');
    const anon = await app.inject({ method: 'GET', url: url({ client_id: CC, redirect_uri: CC_REDIRECT }) });
    expect(anon.statusCode).toBe(401);
  });
});

describe('connections', () => {
  it('a disabled user loses every connection', async () => {
    const { user, pair } = await connect();
    const admin = await makeUser(true);
    const adminCookie = await signIn(admin.email);
    const res = await app.inject({ method: 'PUT', url: `/api/admin/users/${user.id}`, headers: { cookie: adminCookie }, payload: { disabled: true } });
    expect(res.statusCode).toBe(200);
    expect(conns().verifyAccess(pair.access_token)).toBeNull();
    expect(conns().list(user.id)).toEqual([]);
    const refresh = await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: CC });
    expect(refresh.json()).toEqual({ error: 'invalid_grant' });
  });

  it('list and revoke', async () => {
    const { cookie, pair } = await connect();
    const list = await app.inject({ method: 'GET', url: '/api/auth/connections', headers: { cookie } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([expect.objectContaining({ clientName: 'Claude Code', clientId: CC })]);
    expect(conns().verifyAccess(pair.access_token)).not.toBeNull();
    const id = list.json()[0].id as string;

    const asConnector = await app.inject({ method: 'GET', url: '/api/auth/connections', headers: { authorization: `Bearer ${pair.access_token}` } });
    expect(asConnector.statusCode).toBe(403);

    const other = await totpUser();
    const notYours = await app.inject({ method: 'DELETE', url: `/api/auth/connections/${id}`, headers: { cookie: other.cookie } });
    expect(notYours.statusCode).toBe(404);

    const del = await app.inject({ method: 'DELETE', url: `/api/auth/connections/${id}`, headers: { cookie } });
    expect(del.statusCode).toBe(204);
    expect(conns().verifyAccess(pair.access_token)).toBeNull();
    const after = await app.inject({ method: 'GET', url: '/api/auth/connections', headers: { cookie } });
    expect(after.json()).toEqual([]);
  });
});

describe('rate limits by connector, not by address (decision 2243)', () => {
  const register = () => app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [CLAUDE_AI_REDIRECT] } });
  it('the token endpoint limits each connector; one address with many connectors only meets a wide cap', async () => {
    const a = (await register()).json().client_id as string;
    const b = (await register()).json().client_id as string;
    for (let i = 0; i < 25; i++) {
      expect((await token({ grant_type: 'refresh_token', client_id: a, refresh_token: 'x' })).statusCode).not.toBe(429);
      expect((await token({ grant_type: 'refresh_token', client_id: b, refresh_token: 'x' })).statusCode).not.toBe(429);
    }
    for (let i = 0; i < 5; i++) await token({ grant_type: 'refresh_token', client_id: a, refresh_token: 'x' });
    expect((await token({ grant_type: 'refresh_token', client_id: a, refresh_token: 'x' })).statusCode).toBe(429);
    // A client id made up per request still meets the address's cap.
    let last = 0;
    for (let i = 0; i < 560; i++) last = (await token({ grant_type: 'refresh_token', client_id: `made-up-${i}`, refresh_token: 'x' })).statusCode;
    expect(last).toBe(429);
  });

  it('registering: up to 100 an hour from one address', async () => {
    for (let i = 0; i < 100; i++) expect((await register()).statusCode).toBe(201);
    expect((await register()).statusCode).toBe(429);
  });
});

describe('the hourly sweep (decision 2244)', () => {
  const DAY = 86_400_000;
  const count = (table: string) => (p.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const register = async () => (await app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [CLAUDE_AI_REDIRECT] } })).json().client_id as string;
  const hasClient = (id: string) => p.db.prepare('SELECT 1 FROM oauth_clients WHERE id = ?').get(id) !== undefined;
  const hasConn = (id: string) => p.db.prepare('SELECT 1 FROM mcp_connections WHERE id = ?').get(id) !== undefined;

  it('removes what has ended and keeps what can still be used', async () => {
    const unused = await register();
    const idle = await connect();
    const revoked = await connect(idle);
    const [idleId, revokedId] = conns().list(idle.user.id).map((c) => c.id).reverse() as [string, string];
    expect(conns().revoke(idle.user.id, revokedId)).toBe(true);
    clock += 31 * DAY;
    const back = async () => { const cookie = await signIn(idle.user.email, idle.secret); clock += STEP; return { ...idle, cookie }; };
    const live = await connect(await back());
    const fresh = await register();
    const r1 = conns().sweep();
    expect(r1.tokens).toBeGreaterThan(0);
    expect(hasConn(revokedId)).toBe(false);
    expect(hasConn(idleId)).toBe(true); // its refresh token just expired: kept another 30 days
    expect(hasClient(unused)).toBe(false);
    expect(hasClient(fresh)).toBe(true);
    expect(hasClient(CC)).toBe(true); // used by live connections
    clock += 30 * DAY;
    const refreshed = await token({ grant_type: 'refresh_token', client_id: CC, refresh_token: live.pair.refresh_token });
    expect(refreshed.statusCode).not.toBe(200); // expired after 30 days: a new sign-in is needed anyway
    await connect(await back());
    conns().sweep();
    expect(hasConn(idleId)).toBe(false);
    expect(conns().list(idle.user.id)).toHaveLength(1);
    expect(count('mcp_tokens')).toBe(2); // the new connection's pair; every expired one is gone
    void revoked;
  });
});
