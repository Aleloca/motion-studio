import type { LoginResponse, MeResponse } from '@motion-studio/shared';
import { useCallback, useEffect, useSyncExternalStore } from 'react';

/**
 * Platform mode (server phase 1): the page talks to the multi-user server, signed in by the `ms_session` cookie.
 * `GET /api/auth/me` tells: 200 or 401 `signed-out` is the platform; 404, or a 401 with any other code (the single-user
 * core answers `ui-token` to a call without its UI token), is the single-user core (today's UI, unchanged).
 */
type Mode = 'unknown' | 'single' | 'platform';
/** `unreachable`: the first answer was a 5xx, another status or a network error: the mode is still undecided. */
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

export const isPlatformMode = (): boolean => snap.mode === 'platform';

/** The desktop app always runs the single-user core: no need to ask. */
const isDesktop = (): boolean => (window as unknown as { motionStudio?: { isDesktop?: unknown } }).motionStudio?.isDesktop === true;

/**
 * Asks `/api/auth/me` and records the answer. 200 and 401 `signed-out` are the platform; 404 and a 401 with another code
 * (the single-user core's `ui-token`) are the single-user core. Anything else (5xx, a network error) leaves an undecided
 * mode `unreachable`, so a platform never falls back to single-user. Once the platform is known it stays: a later 404 or
 * odd 401 (a proxy hiccup, a restart) never flips the page to the single-user UI.
 */
async function load(): Promise<void> {
  if (isDesktop()) { set({ mode: 'single', me: null, loading: false, unreachable: false }); return; }
  const undecided = () => set(snap.mode === 'unknown' ? { loading: false, unreachable: true } : { loading: false });
  const single = () => (snap.mode === 'platform' ? undecided() : set({ mode: 'single', me: null, loading: false, unreachable: false }));
  try {
    const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
    if (res.status === 404) { single(); return; }
    if (res.ok) { set({ mode: 'platform', me: (await res.json()) as MeResponse, loading: false, unreachable: false }); return; }
    if (res.status === 401) {
      const code = ((await res.json().catch(() => ({}))) as { code?: unknown }).code;
      if (code === 'signed-out') set({ mode: 'platform', me: null, loading: false, unreachable: false });
      else single();
      return;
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
