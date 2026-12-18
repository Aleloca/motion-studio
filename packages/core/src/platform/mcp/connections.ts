import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { McpConnectionView, User } from '@motion-studio/shared';
import { toUser, type UserRow } from '../accounts.ts';
import { randomToken, sha256 } from '../crypto.ts';
import type { PlatformDb } from '../db.ts';
import { UPLOAD_LINK_KEEP_AFTER_MS } from './upload-links.ts';

/** Where the connectors' MCP server answers, on the platform's origin; the resource their tokens are bound to. */
export const MCP_RESOURCE_PATH = '/mcp';
export const ACCESS_TOKEN_SECONDS = 3600;
/** A refresh token lasts this long from its issue, which is the connection's last refresh. */
export const REFRESH_TOKEN_DAYS = 30;
/** A rotated refresh token presented again within this window is only refused (a client's retry); later, the connection is revoked. */
export const REFRESH_REUSE_GRACE_MS = 30_000;
/** How long an authorization code waits to be exchanged. */
const CODE_SECONDS = 60;
/** `last_used_at` is written at most once in this interval (an access token is verified on every call). */
const LAST_USED_EVERY = 60_000;
const DAY = 86_400_000;
/** The sweep keeps a revoked connection, an idle one past its refresh token's life and an unused client this long. */
const SWEEP_AFTER_DAYS = 30;
const ACCESS_SHAPE = /^msa_[A-Za-z0-9_-]{43}$/;
const REFRESH_SHAPE = /^msr_[A-Za-z0-9_-]{43}$/;

export interface TokenPair {
  access_token: string;
  refresh_token: string;
  token_type: 'Bearer';
  expires_in: 3600;
  scope: 'projects';
}

interface CodeRow {
  code_hash: string; user_id: string; client_id: string; client_name: string; code_challenge: string; redirect_uri: string;
  resource: string; expires_at: number;
}
interface ConnectionRow {
  id: string; user_id: string; client_id: string; client_name: string; created_at: number; last_used_at: number | null;
  revoked_at: number | null;
}
interface TokenRow { token_hash: string; connection_id: string; kind: 'access' | 'refresh'; expires_at: number; rotated_at: number | null }

const pkceChallenge = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const toView = (r: ConnectionRow): McpConnectionView => ({
  id: r.id, clientName: r.client_name, clientId: r.client_id, createdAt: r.created_at, lastUsedAt: r.last_used_at,
});

/**
 * The connectors' sign-ins: a connection per consent, reached with one-hour access tokens (`msa_`) and 30-day refresh tokens
 * (`msr_`) rotated on each use. Only the sha256 of a code or a token is stored. A connection works only while its user is
 * enabled and has the second factor on.
 */
export class McpConnections {
  constructor(private readonly store: PlatformDb, private readonly now: () => number) {}

  private get db() { return this.store.db; }

  /** The raw code for the redirect (one minute, single use); the expired codes of everyone are swept on the way. */
  createCode(input: { userId: string; clientId: string; clientName: string; codeChallenge: string; redirectUri: string; resource: string }): string {
    const at = this.now();
    this.db.prepare('DELETE FROM mcp_codes WHERE expires_at <= ?').run(at);
    const code = randomToken();
    this.db.prepare(
      `INSERT INTO mcp_codes (code_hash, user_id, client_id, client_name, code_challenge, redirect_uri, resource, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(sha256(code), input.userId, input.clientId, input.clientName, input.codeChallenge, input.redirectUri, input.resource, at + CODE_SECONDS * 1000);
    return code;
  }

  /**
   * A new connection and its first tokens, or null (unknown, expired or spent code, another client or redirect, a wrong
   * verifier, a user since disabled or without the second factor). The code is spent by any attempt, right or wrong.
   */
  exchangeCode(input: { code: string; codeVerifier: string; redirectUri: string; clientId: string }): TokenPair | null {
    const at = this.now();
    const row = this.db.prepare('DELETE FROM mcp_codes WHERE code_hash = ? RETURNING *').get(sha256(input.code)) as CodeRow | undefined;
    if (!row || row.expires_at <= at || row.redirect_uri !== input.redirectUri || row.client_id !== input.clientId) return null;
    if (!safeEqual(pkceChallenge(input.codeVerifier), row.code_challenge)) return null;
    if (!this.activeUser(row.user_id)) return null;
    const id = randomUUID();
    this.db.prepare('INSERT INTO mcp_connections (id, user_id, client_id, client_name, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, row.user_id, row.client_id, row.client_name, at);
    return this.issue(id, at);
  }

  /**
   * A new pair for a live refresh token of `clientId`'s connection; the token is rotated. A rotated token presented again
   * later than REFRESH_REUSE_GRACE_MS after its rotation revokes the whole connection (it leaked, or the client is
   * confused); within the grace it is only refused.
   */
  refresh(raw: string, clientId: string): TokenPair | null {
    if (!REFRESH_SHAPE.test(raw)) return null;
    const at = this.now();
    const row = this.db.prepare(`SELECT * FROM mcp_tokens WHERE token_hash = ? AND kind = 'refresh'`).get(sha256(raw)) as TokenRow | undefined;
    if (!row) return null;
    const conn = this.liveConnection(row.connection_id);
    if (!conn || conn.client_id !== clientId) return null;
    if (row.rotated_at !== null) {
      if (at - row.rotated_at > REFRESH_REUSE_GRACE_MS) this.revokeConnection(conn.id, at);
      return null;
    }
    if (row.expires_at <= at || !this.activeUser(conn.user_id)) return null;
    this.db.prepare('UPDATE mcp_tokens SET rotated_at = ? WHERE token_hash = ?').run(at, row.token_hash);
    return this.issue(conn.id, at);
  }

  /** The connection and its user for a live access token, or null (unknown, expired, revoked, user disabled or without 2FA). */
  verifyAccess(raw: string): { connectionId: string; clientName: string; user: User } | null {
    if (!ACCESS_SHAPE.test(raw)) return null;
    const at = this.now();
    const row = this.db.prepare(`SELECT * FROM mcp_tokens WHERE token_hash = ? AND kind = 'access'`).get(sha256(raw)) as TokenRow | undefined;
    if (!row || row.expires_at <= at) return null;
    const conn = this.liveConnection(row.connection_id);
    if (!conn) return null;
    const user = this.activeUser(conn.user_id);
    if (!user) return null;
    if (conn.last_used_at === null || at - conn.last_used_at >= LAST_USED_EVERY) {
      this.db.prepare('UPDATE mcp_connections SET last_used_at = ? WHERE id = ?').run(at, conn.id);
    }
    return { connectionId: conn.id, clientName: conn.client_name, user };
  }

  /**
   * Remote MCP (Task 3): the connection and its user, for a tool's in-process call made under a token verified a moment
   * ago, or null (revoked since, user disabled or without 2FA). No token is checked here: the call carries none.
   */
  liveAccess(connectionId: string): { connectionId: string; clientName: string; user: User } | null {
    const conn = this.liveConnection(connectionId);
    const user = conn ? this.activeUser(conn.user_id) : null;
    return conn && user ? { connectionId: conn.id, clientName: conn.client_name, user } : null;
  }

  /** The user's live connections (not revoked, a refresh token still valid), newest first. */
  list(userId: string): McpConnectionView[] {
    const rows = this.db.prepare(
      `SELECT c.* FROM mcp_connections c WHERE c.user_id = ? AND c.revoked_at IS NULL
         AND EXISTS (SELECT 1 FROM mcp_tokens t WHERE t.connection_id = c.id AND t.kind = 'refresh' AND t.rotated_at IS NULL AND t.expires_at > ?)
       ORDER BY c.created_at DESC, c.id`,
    ).all(userId, this.now()) as unknown as ConnectionRow[];
    return rows.map(toView);
  }

  /** False when the id is not one of the user's live connections. */
  revoke(userId: string, id: string): boolean {
    if (!this.list(userId).some((c) => c.id === id)) return false;
    this.revokeConnection(id, this.now());
    return true;
  }

  /** Revokes every connection of the user (disabled, second factor reset or off); the number revoked. */
  revokeAllOf(userId: string): number {
    const at = this.now();
    this.db.prepare('DELETE FROM mcp_codes WHERE user_id = ?').run(userId);
    const ids = this.db.prepare('SELECT id FROM mcp_connections WHERE user_id = ? AND revoked_at IS NULL').all(userId) as { id: string }[];
    for (const { id } of ids) this.revokeConnection(id, at);
    return ids.length;
  }

  /**
   * Decision 2244, hourly: the expired tokens and codes, the upload links past their keep window; the connections revoked more than 30 days ago, or not used for
   * 60 days (their refresh token expired 30 days after its issue) and without a live refresh token, with their tokens and
   * upload links (cascade); then the OAuth clients older than 30 days that no connection or pending code uses.
   */
  sweep(): { tokens: number; codes: number; connections: number; clients: number } {
    const at = this.now();
    const tokens = Number(this.db.prepare('DELETE FROM mcp_tokens WHERE expires_at <= ?').run(at).changes);
    const codes = Number(this.db.prepare('DELETE FROM mcp_codes WHERE expires_at <= ?').run(at).changes);
    this.db.prepare('DELETE FROM upload_links WHERE expires_at < ?').run(at - UPLOAD_LINK_KEEP_AFTER_MS);
    const connections = Number(this.db.prepare(
      `DELETE FROM mcp_connections WHERE (revoked_at IS NOT NULL AND revoked_at < ?)
         OR (revoked_at IS NULL AND COALESCE(last_used_at, created_at) < ?
             AND NOT EXISTS (SELECT 1 FROM mcp_tokens t WHERE t.connection_id = mcp_connections.id AND t.kind = 'refresh' AND t.expires_at > ?))`,
    ).run(at - SWEEP_AFTER_DAYS * DAY, at - 2 * SWEEP_AFTER_DAYS * DAY, at).changes);
    const clients = Number(this.db.prepare(
      `DELETE FROM oauth_clients WHERE created_at < ?
         AND NOT EXISTS (SELECT 1 FROM mcp_connections c WHERE c.client_id = oauth_clients.id)
         AND NOT EXISTS (SELECT 1 FROM mcp_codes k WHERE k.client_id = oauth_clients.id)`,
    ).run(at - SWEEP_AFTER_DAYS * DAY).changes);
    return { tokens, codes, connections, clients };
  }

  /** A fresh pair for the connection; the connection's expired tokens are swept on the way. */
  private issue(connectionId: string, at: number): TokenPair {
    this.db.prepare('DELETE FROM mcp_tokens WHERE connection_id = ? AND expires_at <= ?').run(connectionId, at);
    const access = `msa_${randomToken()}`;
    const refresh = `msr_${randomToken()}`;
    const insert = this.db.prepare('INSERT INTO mcp_tokens (token_hash, connection_id, kind, expires_at) VALUES (?, ?, ?, ?)');
    insert.run(sha256(access), connectionId, 'access', at + ACCESS_TOKEN_SECONDS * 1000);
    insert.run(sha256(refresh), connectionId, 'refresh', at + REFRESH_TOKEN_DAYS * DAY);
    return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: ACCESS_TOKEN_SECONDS, scope: 'projects' };
  }

  /** Marks the connection revoked and drops its tokens. */
  private revokeConnection(id: string, at: number): void {
    this.db.prepare('UPDATE mcp_connections SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(at, id);
    this.db.prepare('DELETE FROM mcp_tokens WHERE connection_id = ?').run(id);
  }

  private liveConnection(id: string): ConnectionRow | null {
    const c = this.db.prepare('SELECT * FROM mcp_connections WHERE id = ?').get(id) as ConnectionRow | undefined;
    return c && c.revoked_at === null ? c : null;
  }

  private activeUser(userId: string): User | null {
    const r = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;
    if (!r || r.disabled === 1 || r.totp_secret_enc === null) return null;
    return toUser(r);
  }
}
