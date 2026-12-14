import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { User } from '@motion-studio/shared';
import { Accounts } from '../src/platform/accounts.ts';
import { sha256, totpCode } from '../src/platform/crypto.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { isLoopbackRedirect, PluginTokens } from '../src/platform/plugin-tokens.ts';

const DAY = 86_400_000;
const REDIRECT = 'http://127.0.0.1:5123/callback';

let dir: string;
let clock: number;
let p: PlatformDb;
let acc: Accounts;
let tokens: PluginTokens;
let user: User;

const verifier = () => randomBytes(32).toString('base64url');
const challengeOf = (v: string) => createHash('sha256').update(v).digest('base64url');

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ms-plugin-tokens-'));
  clock = 1_800_000_000_000;
  p = openPlatformDb(dir);
  const key = randomBytes(32);
  acc = new Accounts(p, key, () => clock);
  tokens = new PluginTokens(p, () => clock);
  const { token } = acc.createInvite({ email: 'ann@x.test', createdBy: null });
  user = (await acc.acceptInvite(token, { name: 'Ann', password: 'correct horse battery' })).user;
  const { secret } = acc.beginTotp(user.id);
  acc.confirmTotp(user.id, totpCode(secret, Math.floor(clock / 30_000)));
});
afterEach(() => p.close());

function issue(name = 'Claude Code', v = verifier()) {
  const code = tokens.createCode({ userId: user.id, codeChallenge: challengeOf(v), redirectUri: REDIRECT, clientName: name });
  const out = tokens.exchange({ code, codeVerifier: v, redirectUri: REDIRECT });
  if (!out) throw new Error('exchange failed');
  return out;
}

describe('isLoopbackRedirect', () => {
  it.each(['http://127.0.0.1:5123/callback', 'http://localhost:9/callback', 'http://[::1]:7/callback'])('accepts %s', (u) => {
    expect(isLoopbackRedirect(u)).toBe(true);
  });
  it.each([
    'https://127.0.0.1:5/callback', 'http://127.0.0.1/callback', 'http://127.0.0.1:5/other', 'http://u:p@127.0.0.1:5/callback',
    'http://evil.com:5/callback', 'not a url',
  ])('refuses %s', (u) => {
    expect(isLoopbackRedirect(u)).toBe(false);
  });
});

describe('PluginTokens.exchange', () => {
  it('returns an ms_ token once, for the right verifier and redirect', () => {
    const v = verifier();
    const code = tokens.createCode({ userId: user.id, codeChallenge: challengeOf(v), redirectUri: REDIRECT, clientName: 'Claude Code' });
    const out = tokens.exchange({ code, codeVerifier: v, redirectUri: REDIRECT });
    expect(out?.token).toMatch(/^ms_[A-Za-z0-9_-]{43}$/);
    expect(out?.user.id).toBe(user.id);
    expect(out?.expiresAt).toBe(clock + 90 * DAY);
    expect(tokens.exchange({ code, codeVerifier: v, redirectUri: REDIRECT })).toBeNull();
  });

  it('refuses a wrong verifier', () => {
    const code = tokens.createCode({ userId: user.id, codeChallenge: challengeOf(verifier()), redirectUri: REDIRECT, clientName: 'c' });
    expect(tokens.exchange({ code, codeVerifier: verifier(), redirectUri: REDIRECT })).toBeNull();
  });

  it('refuses a different redirect', () => {
    const v = verifier();
    const code = tokens.createCode({ userId: user.id, codeChallenge: challengeOf(v), redirectUri: REDIRECT, clientName: 'c' });
    expect(tokens.exchange({ code, codeVerifier: v, redirectUri: 'http://127.0.0.1:5124/callback' })).toBeNull();
  });

  it('refuses a code older than 60 seconds', () => {
    const v = verifier();
    const code = tokens.createCode({ userId: user.id, codeChallenge: challengeOf(v), redirectUri: REDIRECT, clientName: 'c' });
    clock += 60_001;
    expect(tokens.exchange({ code, codeVerifier: v, redirectUri: REDIRECT })).toBeNull();
  });
});

describe('PluginTokens.verify', () => {
  it('returns the user for a fresh token', () => {
    const { token } = issue('Laptop');
    const v = tokens.verify(token);
    expect(v?.user.id).toBe(user.id);
    expect(v?.tokenName).toBe('Laptop');
    expect(tokens.verify('ms_nope')).toBeNull();
  });

  it('returns null after revoke', () => {
    const { token } = issue();
    const id = tokens.verify(token)!.tokenId;
    expect(tokens.revoke(user.id, id)).toBe(true);
    expect(tokens.revoke(user.id, id)).toBe(false);
    expect(tokens.verify(token)).toBeNull();
  });

  it('returns null after 90 days', () => {
    const { token } = issue();
    clock += 90 * DAY + 1;
    expect(tokens.verify(token)).toBeNull();
  });

  it('returns null once the user is disabled', () => {
    const { token } = issue();
    acc.setDisabled(user.id, true);
    expect(tokens.verify(token)).toBeNull();
  });

  it('returns null once the TOTP is reset', () => {
    const { token } = issue();
    acc.resetTotp(user.id);
    expect(tokens.verify(token)).toBeNull();
  });

  it('stores only the hash', () => {
    const { token } = issue();
    const rows = p.db.prepare('SELECT token_hash FROM api_tokens').all() as { token_hash: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).not.toBe(token);
    expect(rows[0]!.token_hash).toBe(sha256(token));
  });

  it('updates last_used_at at most once a minute', () => {
    const { token } = issue();
    const lastUsed = () => (p.db.prepare('SELECT last_used_at FROM api_tokens').get() as { last_used_at: number | null }).last_used_at;
    tokens.verify(token);
    expect(lastUsed()).toBe(clock);
    const first = clock;
    clock += 30_000;
    tokens.verify(token);
    expect(lastUsed()).toBe(first);
    clock += 31_000;
    tokens.verify(token);
    expect(lastUsed()).toBe(clock);
  });
});

describe('PluginTokens.list and revokeAllOf', () => {
  it('hides revoked and expired tokens', () => {
    const a = issue('A');
    clock += 10 * DAY;
    const b = issue('B');
    const c = issue('C');
    tokens.revoke(user.id, tokens.verify(b.token)!.tokenId);
    expect(tokens.list(user.id).map((t) => t.name).sort()).toEqual(['A', 'C']);
    clock += 80 * DAY + 1; // A expired, C not
    expect(tokens.list(user.id).map((t) => t.name)).toEqual(['C']);
    expect(tokens.verify(a.token)).toBeNull();
    expect(tokens.revokeAllOf(user.id)).toBe(1);
    expect(tokens.list(user.id)).toEqual([]);
    expect(tokens.verify(c.token)).toBeNull();
  });
});
