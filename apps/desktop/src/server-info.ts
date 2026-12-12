// What the shell asks a server before opening it (server phase 6): `GET <server>/api/server-info`, public, answers its
// version and PREVIEW_ORIGIN, the only origin the live preview's frames may load.

export interface ServerInfo { version: string; previewOrigin: string }
export type ServerInfoResult = ServerInfo | { error: 'unreachable' | 'not-motion-studio' };

export const SERVER_INFO_TIMEOUT_MS = 8_000;

/** `previewOrigin` when it is an http(s) origin (nothing after the port) on another host than the server's; else null. */
export function previewOriginOf(v: unknown, serverOrigin: string): string | null {
  if (typeof v !== 'string') return null;
  try {
    const u = new URL(v);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.origin !== v) return null;
    return u.hostname !== new URL(serverOrigin).hostname ? v : null;
  } catch { return null; }
}

/**
 * Asks the server (8 s, the answer's body included). A network error, the timeout or a 5xx (a proxy whose server is down)
 * is `unreachable`; any other answer that is not a Motion Studio server's (another status, a redirect, not JSON, a missing
 * version, a preview origin missing or on the server's own host) is `not-motion-studio`.
 */
export async function fetchServerInfo(origin: string, fetchImpl: typeof fetch = fetch, timeoutMs = SERVER_INFO_TIMEOUT_MS): Promise<ServerInfoResult> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('timeout')), timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetchImpl(`${origin}/api/server-info`, { signal: ac.signal, redirect: 'manual', credentials: 'omit', headers: { accept: 'application/json' } });
    } catch (e) {
      // Electron's net.fetch refuses a redirect under `redirect: 'manual'` with an error ("Redirect was cancelled"), where
      // Node's fetch answers the 3xx: either way the address answered, and not as a Motion Studio server.
      return !ac.signal.aborted && e instanceof Error && /redirect/i.test(e.message) ? { error: 'not-motion-studio' } : { error: 'unreachable' };
    }
    if (res.status >= 500) return { error: 'unreachable' };
    if (res.status !== 200) return { error: 'not-motion-studio' };
    let body: unknown;
    try { body = await res.json(); } catch { return ac.signal.aborted ? { error: 'unreachable' } : { error: 'not-motion-studio' }; }
    const { version, previewOrigin } = (body && typeof body === 'object' ? body : {}) as { version?: unknown; previewOrigin?: unknown };
    const preview = previewOriginOf(previewOrigin, origin);
    if (typeof version !== 'string' || version === '' || preview === null) return { error: 'not-motion-studio' };
    return { version, previewOrigin: preview };
  } finally {
    clearTimeout(timer);
  }
}
