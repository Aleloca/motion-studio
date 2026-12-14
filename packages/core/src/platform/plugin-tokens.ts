import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PluginTokenView, User } from '@motion-studio/shared';
import { toUser, type UserRow } from './accounts.ts';
import { randomToken, sha256 } from './crypto.ts';
import type { PlatformDb } from './db.ts';

/** How long a plugin token lives. */
export const PLUGIN_TOKEN_DAYS = 90;
/** How long an OAuth code waits for the plugin to exchange it. */
export const OAUTH_CODE_SECONDS = 60;

const DAY = 86_400_000;
/** `last_used_at` is written at most once in this interval (a token is verified on every request). */
const LAST_USED_EVERY = 60_000;
const TOKEN_SHAPE = /^ms_[A-Za-z0-9_-]{43}$/;

/**
 * Only loopback redirects (RFC 8252): the plugin listens on 127.0.0.1 for the browser to come back. Plain http, an explicit
 * port, the `/callback` path and no credentials.
 */
export function isLoopbackRedirect(uri: string): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && u.port !== ''
    && u.pathname === '/callback' && u.username === '' && u.password === '';
}

/** The PKCE S256 challenge of a verifier. */
const pkceChallenge = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

interface TokenRow {
  id: string; user_id: string; name: string; token_hash: string; created_at: number; expires_at: number;
  last_used_at: number | null; revoked_at: number | null;
}

interface CodeRow {
  code_hash: string; user_id: string; code_challenge: string; redirect_uri: string; client_name: string; expires_at: number;
}

const toView = (r: TokenRow): PluginTokenView => ({
  id: r.id, name: r.name, createdAt: r.created_at, expiresAt: r.expires_at, lastUsedAt: r.last_used_at,
});

/**
 * The plugin's sign-in (phase 7): one-minute authorization codes bound to a PKCE challenge and a loopback redirect, and the
 * 90-day API tokens they are exchanged for. Only the sha256 of a code or a token is stored. A token works only while its
 * user is enabled and has the second factor on.
 */
export class PluginTokens {
  constructor(private readonly store: PlatformDb, private readonly now: () => number) {}

  private get db() { return this.store.db; }

  /** The raw code for the redirect; the expired codes of everyone are swept on the way. */
  createCode(input: { userId: string; codeChallenge: string; redirectUri: string; clientName: string }): string {
    const at = this.now();
    this.db.prepare('DELETE FROM oauth_codes WHERE expires_at <= ?').run(at);
    const code = randomToken();
    this.db.prepare(
      `INSERT INTO oauth_codes (code_hash, user_id, code_challenge, redirect_uri, client_name, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(sha256(code), input.userId, input.codeChallenge, input.redirectUri, input.clientName, at + OAUTH_CODE_SECONDS * 1000);
    return code;
  }

  /**
   * Single use: the code is spent by any attempt, right or wrong. Null for an unknown, expired or mismatched code, or a user
   * since disabled or without the second factor. `clientName`: the name the token is listed under.
   */
  exchange(input: { code: string; codeVerifier: string; redirectUri: string }): { token: string; user: User; expiresAt: number; clientName: string } | null {
    const at = this.now();
    const row = this.db.prepare('DELETE FROM oauth_codes WHERE code_hash = ? RETURNING *').get(sha256(input.code)) as CodeRow | undefined;
    if (!row || row.expires_at <= at || row.redirect_uri !== input.redirectUri) return null;
    if (!safeEqual(pkceChallenge(input.codeVerifier), row.code_challenge)) return null;
    const user = this.activeUser(row.user_id);
    if (!user) return null;
    const token = `ms_${randomToken()}`;
    const expiresAt = at + PLUGIN_TOKEN_DAYS * DAY;
    this.db.prepare(
      `INSERT INTO api_tokens (id, user_id, name, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(randomUUID(), user.id, row.client_name, sha256(token), at, expiresAt);
    return { token, user, expiresAt, clientName: row.client_name };
  }

  /** The token's user, or null (unknown, revoked, expired, user disabled or without the second factor). */
  verify(raw: string): { tokenId: string; tokenName: string; user: User; expiresAt: number } | null {
    if (!TOKEN_SHAPE.test(raw)) return null;
    const at = this.now();
    const row = this.db.prepare('SELECT * FROM api_tokens WHERE token_hash = ?').get(sha256(raw)) as TokenRow | undefined;
    if (!row || row.revoked_at !== null || row.expires_at <= at) return null;
    const user = this.activeUser(row.user_id);
    if (!user) return null;
    if (row.last_used_at === null || at - row.last_used_at >= LAST_USED_EVERY) {
      this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(at, row.id);
    }
    return { tokenId: row.id, tokenName: row.name, user, expiresAt: row.expires_at };
  }

  /** The user's live tokens (not revoked, not expired), newest first. */
  list(userId: string): PluginTokenView[] {
    const rows = this.db.prepare(
      'SELECT * FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC, id',
    ).all(userId, this.now()) as unknown as TokenRow[];
    return rows.map(toView);
  }

  /** False when the id is not one of the user's live tokens. */
  revoke(userId: string, id: string): boolean {
    const at = this.now();
    return this.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > ?')
      .run(at, id, userId, at).changes > 0;
  }

  /** Revokes every live token of the user (disabled by an admin); the number revoked. */
  revokeAllOf(userId: string): number {
    const at = this.now();
    this.db.prepare('DELETE FROM oauth_codes WHERE user_id = ?').run(userId);
    return Number(this.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?')
      .run(at, userId, at).changes);
  }

  private activeUser(userId: string): User | null {
    const r = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;
    if (!r || r.disabled === 1 || r.totp_secret_enc === null) return null;
    return toUser(r);
  }
}
