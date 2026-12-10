import type { LoginResponse, MeResponse } from '@motion-studio/shared';
import { useCallback, useEffect, useSyncExternalStore } from 'react';

/**
 * Platform mode (server phase 1): the page talks to the multi-user server, signed in by the `ms_session` cookie.
 * `GET /api/auth/me` tells: 200 or 401 `signed-out` is the platform, 404 is the single-user core (today's UI, unchanged).
 */
type Mode = 'unknown' | 'single' | 'platform';
interface Snapshot { mode: Mode; me: MeResponse | null; loading: boolean }

let snap: Snapshot = { mode: 'unknown', me: null, loading: true };
const listeners = new Set<() => void>();
const set = (next: Partial<Snapshot>) => { snap = { ...snap, ...next }; for (const l of [...listeners]) l(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** An error answer of the platform: the server's own `{ code, error }`. */
export class PlatformError extends Error {
  constructor(public readonly status: number, message: string, public readonly code?: string) { super(message); this.name = 'PlatformError'; }
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method, credentials: 'same-origin',
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => ({})) as { code?: unknown; error?: unknown };
  if (!res.ok) throw new PlatformError(res.status, typeof data.error === 'string' ? data.error : `HTTP ${res.status}`, typeof data.code === 'string' ? data.code : undefined);
  return data as T;
}

export const isPlatformMode = (): boolean => snap.mode === 'platform';

/** Asks `/api/auth/me` and records the answer. A page that cannot reach it at all is treated as the single-user core. */
async function load(): Promise<void> {
  try {
    const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
    if (res.status === 404) { set({ mode: 'single', me: null, loading: false }); return; }
    if (res.ok) { set({ mode: 'platform', me: (await res.json()) as MeResponse, loading: false }); return; }
    const code = ((await res.json().catch(() => ({}))) as { code?: unknown }).code;
    if (res.status === 401 && code === 'signed-out') { set({ mode: 'platform', me: null, loading: false }); return; }
    set({ mode: snap.mode === 'platform' ? 'platform' : 'single', loading: false });
  } catch {
    set({ mode: snap.mode === 'platform' ? 'platform' : 'single', loading: false });
  }
}

let detecting: Promise<void> | null = null;
/** A call answered 401 `signed-out`: the session is gone, the sign-in screen shows. */
export function signedOut(): void { if (snap.mode === 'platform' && snap.me) set({ me: null }); }

export function useSession(): { me: MeResponse | null; loading: boolean; platform: boolean; refresh(): void } {
  const s = useSyncExternalStore(subscribe, () => snap);
  useEffect(() => { if (snap.mode === 'unknown') detecting ??= load().finally(() => { detecting = null; }); }, []);
  const refresh = useCallback(() => { void load(); }, []);
  return { me: s.me, loading: s.loading, platform: s.mode === 'platform', refresh };
}

export function resetSessionForTests(): void { snap = { mode: 'unknown', me: null, loading: true }; detecting = null; for (const l of [...listeners]) l(); }

// ---- actions ----
export const login = (email: string, password: string) => call<LoginResponse>('POST', '/api/auth/login', { email, password });
export const submitTotp = (code: string) => call<{ ok?: boolean }>('POST', '/api/auth/totp', { code });
export const logout = async (): Promise<void> => { await call('POST', '/api/auth/logout'); set({ me: null }); };
export const inviteInfo = (token: string) => call<{ email: string; workspaceName: string | null }>('GET', `/api/auth/invite/${encodeURIComponent(token)}`);
export const acceptInvite = (token: string, name: string, password: string) =>
  call<{ next?: 'login' | 'done' }>('POST', `/api/auth/invite/${encodeURIComponent(token)}`, { name, password });
export const beginTotp = () => call<{ secret: string; uri: string }>('POST', '/api/account/totp/begin');
export const confirmTotp = (code: string) => call<unknown>('POST', '/api/account/totp/confirm', { code });

// ---- location (the workspace is the path: /w/<id>/, the screens inside keep their #/ routes) ----
const LAST_KEY = 'motion-studio-last-workspace';
const WS_PATH = /^\/w\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i;
export const workspaceIdOfPath = (path: string = location.pathname): string | null => WS_PATH.exec(path)?.[1]?.toLowerCase() ?? null;
export const inviteTokenOfPath = (path: string = location.pathname): string | null => /^\/invite\/([^/]+)\/?$/.exec(path)?.[1] ?? null;

export function lastWorkspace(): string | null { try { return localStorage.getItem(LAST_KEY); } catch { return null; } }
export function rememberWorkspace(id: string): void { try { localStorage.setItem(LAST_KEY, id); } catch { /* storage blocked */ } }

const pathListeners = new Set<() => void>();
/** Moves to a path of the app (a workspace, the root) without reloading; every path listener hears it. */
export function navigatePath(path: string): void {
  history.pushState(null, '', path);
  for (const l of [...pathListeners]) l();
}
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
