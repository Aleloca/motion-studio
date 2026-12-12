// The server the shell opens (server phase 6): typed once on the address page, kept in `<userData>/shell.json` as
// `{ "server": "<origin>" }`. Only an origin: https, except plain http to this computer (127.0.0.1, localhost,
// *.localhost, any port), for a server run on the same machine.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type ServerAddress = { ok: true; origin: string } | { ok: false; reason: 'empty' | 'invalid' | 'insecure' | 'has-path' };

export const SHELL_FILE = 'shell.json';

/** Hosts reachable over plain http: this computer only. */
export function loopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname.endsWith('.localhost');
}

/**
 * What the user typed → the server's origin. A bare host (`studio.example.com`) gets `https://`. Credentials, another
 * scheme or a malformed host are `invalid`; anything after the host and port but a single `/` (a path, a query, a
 * fragment) is `has-path`; http to another computer is `insecure`.
 */
export function parseServerAddress(input: string): ServerAddress {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (raw === '') return { ok: false, reason: 'empty' };
  if (/\s/.test(raw)) return { ok: false, reason: 'invalid' };
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
  // `localhost:4400` reads as a scheme to URL: a scheme counts only when followed by `//` or when it is not a host:port.
  const hasScheme = scheme !== null && (raw.slice(scheme[0].length).startsWith('//') || !/^\d*(?:[/?#\\]|$)/.test(raw.slice(scheme[0].length)));
  const full = hasScheme ? raw : `https://${raw}`;
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#\\]*)(.*)$/i.exec(full);
  if (!m) return { ok: false, reason: 'invalid' };
  const [, proto, authority, rest] = m as unknown as [string, string, string, string];
  if (!/^https?$/i.test(proto) || authority === '' || authority.includes('@')) return { ok: false, reason: 'invalid' };
  let u: URL;
  try { u = new URL(`${proto}://${authority}`); } catch { return { ok: false, reason: 'invalid' }; }
  if (u.hostname === '' || u.username !== '' || u.password !== '') return { ok: false, reason: 'invalid' };
  if (rest !== '' && rest !== '/') return { ok: false, reason: 'has-path' };
  if (u.protocol === 'http:' && !loopbackHost(u.hostname)) return { ok: false, reason: 'insecure' };
  return { ok: true, origin: u.origin };
}

/** The saved server origin, or null (no file, a damaged one, or anything but a valid origin). */
export function readServerAddress(userData: string): string | null {
  try {
    const v = (JSON.parse(readFileSync(join(userData, SHELL_FILE), 'utf8')) as { server?: unknown } | null)?.server;
    if (typeof v !== 'string') return null;
    const p = parseServerAddress(v);
    return p.ok && p.origin === v ? v : null;
  } catch { return null; }
}

/** Saves the origin (mode 0600, written to a temporary file then renamed: never half a file). Throws on anything but an origin. */
export function writeServerAddress(userData: string, origin: string): void {
  const p = parseServerAddress(origin);
  if (!p.ok || p.origin !== origin) throw new Error(`Not a server origin: ${origin}`);
  mkdirSync(userData, { recursive: true });
  const tmp = join(userData, `.${SHELL_FILE}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify({ server: origin })}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, join(userData, SHELL_FILE));
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
