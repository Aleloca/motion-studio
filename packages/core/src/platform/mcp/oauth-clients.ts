import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { nodeTransport, pinnedResolver } from '../../providers/safe-fetch.ts';
import type { PlatformDb } from '../db.ts';

/** The one redirect of claude.ai and the Claude apps. */
export const CLAUDE_AI_REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
/** A CIMD document is fetched again after this long. */
const CIMD_CACHE_MS = 3_600_000;
const CIMD_TIMEOUT_MS = 5_000;
const CIMD_MAX_BYTES = 64 * 1024;
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/** An OAuth error of the client endpoints (RFC 6749 / RFC 7591 `error` codes). */
export class OAuthError extends Error {
  constructor(readonly error: string, readonly status = 400) {
    super(error);
    this.name = 'OAuthError';
  }
}

export interface OAuthClient {
  id: string;
  name: string;
  redirectUris: string[];
}

function parseUrl(uri: string): URL | null {
  try { return new URL(uri); } catch { return null; }
}

/** A loopback redirect without the port (`http://localhost/callback`), or null when `u` is not one. */
function loopbackKey(u: URL): string | null {
  if (u.protocol !== 'http:' || !LOOPBACK_HOSTS.includes(u.hostname) || u.pathname !== '/callback') return null;
  return `http://${u.hostname}/callback${u.search}`;
}

/**
 * Whether a connector may be sent to `uri`: claude.ai's callback exactly, or a loopback `/callback` on any port (RFC 8252),
 * and only when the client's registered or metadata `redirect_uris` name it (loopback ones compared without the port). No
 * credentials and no fragment; no other host this round.
 */
export function isAllowedRedirect(uri: string, registered: readonly string[]): boolean {
  const u = parseUrl(uri);
  if (!u || u.username !== '' || u.password !== '' || u.hash !== '' || uri.includes('#')) return false;
  if (uri === CLAUDE_AI_REDIRECT) return registered.includes(CLAUDE_AI_REDIRECT);
  const key = loopbackKey(u);
  if (key === null) return false;
  return registered.some((r) => {
    const x = parseUrl(r);
    return x !== null && x.username === '' && x.password === '' && x.hash === '' && loopbackKey(x) === key;
  });
}

/** Whether `uri` is a redirect a connector may register at all (the shape of isAllowedRedirect, whatever the list). */
const isRedirectShape = (uri: string) => isAllowedRedirect(uri, [uri]);

/** A CIMD `client_id`: an `https` URL with a path, no credentials, no fragment, default port. */
export function isCimdClientId(id: string): boolean {
  const u = parseUrl(id);
  return u !== null && u.protocol === 'https:' && u.pathname !== '/' && u.username === '' && u.password === ''
    && u.hash === '' && (u.port === '' || u.port === '443') && id.length <= 500;
}

/**
 * A DCR body. `token_endpoint_auth_method` and `grant_types` are taken whatever they ask (RFC 7591 §3.2.1 lets the server
 * replace them): the answer says `none` and the grant types the server supports. The redirects stay strict.
 */
const registrationSchema = z.looseObject({
  redirect_uris: z.array(z.string().max(500)).min(1).max(10),
  client_name: z.string().trim().min(1).max(100).optional(),
  response_types: z.array(z.literal('code')).optional(),
});

const metadataSchema = z.looseObject({
  client_id: z.string(),
  client_name: z.string().trim().min(1).max(100).optional(),
  redirect_uris: z.array(z.string().max(500)).min(1).max(20),
  token_endpoint_auth_method: z.literal('none').optional(),
});

interface ClientRow { id: string; name: string; redirect_uris: string; kind: 'dcr' | 'cimd'; created_at: number; fetched_at: number | null }

const toClient = (r: ClientRow): OAuthClient => ({ id: r.id, name: r.name, redirectUris: JSON.parse(r.redirect_uris) as string[] });

/**
 * Fetches a CIMD document: `https` only, public addresses only (the socket connects to the address that was checked), no
 * redirect followed, 5 s for the whole answer, at most 64 KiB. Throws on anything else.
 */
export async function fetchClientMetadata(url: string): Promise<unknown> {
  if (!isCimdClientId(url)) throw new Error('not a client metadata URL');
  const signal = AbortSignal.timeout(CIMD_TIMEOUT_MS);
  const res = await nodeTransport(new URL(url), { headers: { accept: 'application/json' }, signal }, pinnedResolver());
  if (res.status !== 200 || !res.body) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`client metadata: HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > CIMD_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error('client metadata: too large');
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

/**
 * The connectors' OAuth clients. A client registered by DCR (RFC 7591: public, redirects of the allowed shapes) lives in
 * `oauth_clients`; a client whose id is an `https` URL is a Client ID Metadata Document, fetched and cached for an hour.
 */
export class OAuthClients {
  constructor(
    private readonly store: PlatformDb, private readonly now: () => number,
    private readonly fetchMetadata: (url: string) => Promise<unknown>,
  ) {}

  private get db() { return this.store.db; }

  /** DCR: a public client (no secret) whose every redirect has an allowed shape. */
  register(body: unknown): { client_id: string; client_name: string; redirect_uris: string[] } {
    const r = registrationSchema.safeParse(body ?? {});
    if (!r.success) throw new OAuthError('invalid_client_metadata');
    if (!r.data.redirect_uris.every(isRedirectShape)) throw new OAuthError('invalid_redirect_uri');
    const id = randomUUID();
    const name = r.data.client_name ?? 'MCP client';
    const redirectUris = [...new Set(r.data.redirect_uris)];
    this.db.prepare('INSERT INTO oauth_clients (id, name, redirect_uris, kind, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, name, JSON.stringify(redirectUris), 'dcr', this.now());
    return { client_id: id, client_name: name, redirect_uris: redirectUris };
  }

  /** The client, or null (unknown id, a document that cannot be fetched or does not name itself). */
  async resolve(clientId: string): Promise<OAuthClient | null> {
    const row = this.db.prepare('SELECT * FROM oauth_clients WHERE id = ?').get(clientId) as ClientRow | undefined;
    if (!isCimdClientId(clientId)) return row?.kind === 'dcr' ? toClient(row) : null;
    const at = this.now();
    if (row?.kind === 'cimd' && row.fetched_at !== null && at - row.fetched_at < CIMD_CACHE_MS) return toClient(row);
    let doc: z.infer<typeof metadataSchema>;
    try {
      const r = metadataSchema.safeParse(await this.fetchMetadata(clientId));
      if (!r.success || r.data.client_id !== clientId) return null;
      doc = r.data;
    } catch {
      return null;
    }
    const name = doc.client_name ?? new URL(clientId).host;
    this.db.prepare(
      `INSERT INTO oauth_clients (id, name, redirect_uris, kind, created_at, fetched_at) VALUES (?, ?, ?, 'cimd', ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, redirect_uris = excluded.redirect_uris, fetched_at = excluded.fetched_at`,
    ).run(clientId, name, JSON.stringify(doc.redirect_uris), at, at);
    return { id: clientId, name, redirectUris: doc.redirect_uris };
  }
}
