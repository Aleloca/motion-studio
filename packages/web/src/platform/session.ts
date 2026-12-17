import type { LoginResponse, McpAuthorizeRequest, McpConnectionView, MeResponse, OAuthAuthorizeRequest, OAuthAuthorizeResponse, PluginTokenView } from '@motion-studio/shared';
import { useCallback, useEffect, useSyncExternalStore } from 'react';

/**
 * The page talks to the multi-user server, signed in by the `ms_session` cookie. `GET /api/auth/me` tells who is signed in:
 * 200 is a session, 401 `signed-out` none. Nothing else is a server this page can work with.
 */
type Mode = 'unknown' | 'platform';
/**
 * `unreachable`: the first answer was not the platform's (a 404, a 401 with another code, a 5xx, a network error): the page
 * offers a retry, never another UI.
 */
interface Snapshot { mode: Mode; me: MeResponse | null; loading: boolean; unreachable: boolean }

let snap: Snapshot = { mode: 'unknown', me: null, loading: true, unreachable: false };
const listeners = new Set<() => void>();
const set = (next: Partial<Snapshot>) => { snap = { ...snap, ...next }; for (const l of [...listeners]) l(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** An error answer of the platform: the server's own `{ code, error }`. */
export class PlatformError extends Error {
  constructor(public readonly status: number, message: string, public readonly code?: string) { super(message); this.name = 'PlatformError'; }
}

export async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method, credentials: 'same-origin',
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => ({})) as { code?: unknown; error?: unknown };
  if (!res.ok) throw new PlatformError(res.status, typeof data.error === 'string' ? data.error : `HTTP ${res.status}`, typeof data.code === 'string' ? data.code : undefined);
  return data as T;
}

/**
 * Asks `/api/auth/me` and records the answer (the desktop shell too, server phase 6: it shows a server's pages). 200 and
 * 401 `signed-out` are the platform; anything else (a 404, a 401 with another code, a 5xx, a network error) leaves an
 * undecided page `unreachable`. Once the platform is known it stays: a later odd answer (a proxy hiccup, a restart) changes
 * nothing.
 */
async function load(): Promise<void> {
  const undecided = () => set(snap.mode === 'unknown' ? { loading: false, unreachable: true } : { loading: false });
  try {
    const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
    if (res.ok) { set({ mode: 'platform', me: (await res.json()) as MeResponse, loading: false, unreachable: false }); return; }
    if (res.status === 401) {
      const code = ((await res.json().catch(() => ({}))) as { code?: unknown }).code;
      if (code === 'signed-out') { set({ mode: 'platform', me: null, loading: false, unreachable: false }); return; }
    }
    undecided();
  } catch {
    undecided();
  }
}

let detecting: Promise<void> | null = null;
/** A call answered 401 `signed-out`: the session is gone, the sign-in screen shows. */
export function signedOut(): void { if (snap.mode === 'platform' && snap.me) set({ me: null }); }

/** Asks again; true while the session is still signed in (the events socket uses it after a close). */
export async function sessionAlive(): Promise<boolean> { await load(); return snap.me !== null; }

/** `platform`: the server answered as the platform (false only while the first answer is awaited or never came). */
export function useSession(): { me: MeResponse | null; loading: boolean; unreachable: boolean; platform: boolean; refresh(): void; retry(): void } {
  const s = useSyncExternalStore(subscribe, () => snap);
  useEffect(() => { if (snap.mode === 'unknown') detecting ??= load().finally(() => { detecting = null; }); }, []);
  const refresh = useCallback(() => { void load(); }, []);
  const retry = useCallback(() => { set({ loading: true, unreachable: false }); void load(); }, []);
  return { me: s.me, loading: s.loading, unreachable: s.unreachable, platform: s.mode === 'platform', refresh, retry };
}

export function resetSessionForTests(): void { snap = { mode: 'unknown', me: null, loading: true, unreachable: false }; detecting = null; for (const l of [...listeners]) l(); }

// ---- actions ----
export const login = (email: string, password: string) => call<LoginResponse>('POST', '/api/auth/login', { email, password });
export const submitTotp = (code: string) => call<{ ok?: boolean }>('POST', '/api/auth/totp', { code });
export const logout = async (): Promise<void> => { await call('POST', '/api/auth/logout'); set({ me: null }); };
export const inviteInfo = (token: string) => call<{ email: string; workspaceName: string | null }>('GET', `/api/auth/invite/${encodeURIComponent(token)}`);
export const acceptInvite = (token: string, name: string, password: string) =>
  call<{ next?: 'login' | 'done' }>('POST', `/api/auth/invite/${encodeURIComponent(token)}`, { name, password });
/** Starts a 2FA enrolment: the server asks for the current password again (401 `bad-credentials` when wrong). */
export const beginTotp = (password: string) => call<{ secret: string; uri: string }>('POST', '/api/account/totp/begin', { password });
export const confirmTotp = (code: string) => call<unknown>('POST', '/api/account/totp/confirm', { code });

/** The consent screen's approval (a fresh 2FA code): where to send the browser, the plugin's loopback redirect. */
export const authorizePlugin = (body: OAuthAuthorizeRequest) => call<OAuthAuthorizeResponse>('POST', '/api/auth/oauth/authorize', body);
/** A connector's approval (claude.ai, the Claude apps, Claude Code over the remote endpoint). */
export const authorizeConnector = (body: McpAuthorizeRequest) => call<OAuthAuthorizeResponse>('POST', '/api/auth/oauth/authorize', body);
/** The connector's own name and the host it goes back to, as the server knows them (never what the link says). */
export const connectorClient = (clientId: string, redirectUri: string) =>
  call<{ name: string; redirectHost: string }>('GET', `/api/auth/oauth/client?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri })}`);
export const listConnections = () => call<McpConnectionView[]>('GET', '/api/auth/connections');
export const revokeConnection = (id: string) => call<unknown>('DELETE', `/api/auth/connections/${encodeURIComponent(id)}`);
export const listPluginTokens = () => call<PluginTokenView[]>('GET', '/api/auth/plugin-tokens');
export const revokePluginToken = (id: string) => call<unknown>('DELETE', `/api/auth/plugin-tokens/${encodeURIComponent(id)}`);

// ---- location (the workspace is the path: /w/<id>/, the screens inside keep their #/ routes) ----
const LAST_KEY = 'motion-studio-last-workspace';
const WS_PATH = /^\/w\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i;
export const workspaceIdOfPath = (path: string = location.pathname): string | null => WS_PATH.exec(path)?.[1]?.toLowerCase() ?? null;
export const inviteTokenOfPath = (path: string = location.pathname): string | null => /^\/invite\/([^/]+)\/?$/.exec(path)?.[1] ?? null;

export function lastWorkspace(): string | null { try { return localStorage.getItem(LAST_KEY); } catch { return null; } }
export function rememberWorkspace(id: string): void { try { localStorage.setItem(LAST_KEY, id); } catch { /* storage blocked */ } }

const pathListeners = new Set<() => void>();
/** Opens a workspace with a full page load: nothing of the previous one (module caches, sockets) can leak into it. */
export const nav = { assign: (path: string): void => { location.assign(path); } };
export function usePathname(): string {
  return useSyncExternalStore((l) => {
    pathListeners.add(l); addEventListener('popstate', l);
    return () => { pathListeners.delete(l); removeEventListener('popstate', l); };
  }, () => location.pathname);
}

/** Replaces the current path without a history entry (the redirect from `/`). */
export function replacePath(path: string): void {
  history.replaceState(null, '', path);
  for (const l of [...pathListeners]) l();
}
