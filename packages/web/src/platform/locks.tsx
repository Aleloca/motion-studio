import { LOCK_HEARTBEAT_MS, lockScopeOf, type LockView } from '@motion-studio/shared';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../i18n.tsx';
import { Button, Icon } from '../ui/index.ts';
import { apiBase } from './base.ts';
import { lockOfBody, minutesSince, onLockRefusal } from './lockRefusals.ts';
import { LockedByOtherContext, useIsViewer, useWorkspaceRole } from './role.tsx';
import { useSession } from './session.ts';
import './platform.css';

/**
 * Server phase 4, Task 9 (spec §11): the creative and project locks in the page.
 *
 * - `useCreativeLock(project, scope)` takes the lock when a member (or more) opens the screen, never for a viewer; sends a
 *   heartbeat every 30 s while it is theirs (`active`: a pointer or key event in the last 60 s); gives it back when the
 *   screen closes and on `pagehide` (with `keepalive`); and follows the `lock` messages of the workspace socket.
 * - `LockProvider` makes the screen read-only (`useReadOnly()`) while another person holds the lock, and shows who
 *   (`LockBanner`: "La sta modificando Marco · da 12 min", with "Chiedi di subentrare") or, to the holder, the request to
 *   take over (`TakeoverPrompt`: Cedi / Tengo io, with the 2 min countdown).
 *
 * Outside the platform (single-user) nothing is asked and nothing is locked.
 */

/** No pointer or key event for this long: the heartbeat says the holder is not active (spec §11: inactive for 10 min). */
export const LOCK_ACTIVE_MS = 60_000;
/** A takeover request with no answer passes the lock after this long (spec §11). */
export const TAKEOVER_ANSWER_MS = 120_000;

/**
 * The `lock` messages received live, per `project/scope` (EventsState.locks), and how many snapshots the workspace socket
 * has sent (`EventsState.snapshots`: each reconnection is a new one, after which the locks are read again); provided by the
 * app shell.
 */
interface LiveLocks { locks: Record<string, LockView>; snapshots: number }
export const LiveLocksContext = createContext<LiveLocks | undefined>(undefined);

export function LiveLocksProvider({ locks, snapshots = 0, children }: { locks: Record<string, LockView> | undefined; snapshots?: number; children: ReactNode }) {
  const value = useMemo(() => ({ locks: locks ?? {}, snapshots }), [locks, snapshots]);
  return <LiveLocksContext.Provider value={value}>{children}</LiveLocksContext.Provider>;
}

/**
 * Fix round 1: how many open screens use each lock (`<api base> project/scope`). Moving between screens of one creative
 * (canvas → editor → subtitles) keeps the leaving screen mounted during its exit animation: only the last one to close gives
 * the lock back, so the holder never loses it on the way. `pagehide` still gives it back at once.
 */
const users = new Map<string, number>();
const keyOf = (project: string, scope: string) => `${apiBase()} ${project}/${scope}`;

interface LockAnswer { ok: boolean; status: number; data: unknown }
async function send(method: string, path: string, body?: unknown, keepalive = false): Promise<LockAnswer> {
  const res = await fetch(`${apiBase()}${path}`, {
    method, credentials: 'same-origin',
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    ...(keepalive ? { keepalive: true } : {}),
  });
  const data: unknown = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}
const errorOf = (a: LockAnswer): string => {
  const e = (a.data as { error?: unknown } | null)?.error;
  return typeof e === 'string' ? e : `HTTP ${a.status}`;
};
const isLock = (x: unknown): x is LockView => lockOfBody({ lock: x }) !== null;

export interface CreativeLock {
  /** Who holds the lock now (null: free, or not known yet). */
  lock: LockView | null;
  /** The lock is the signed-in person's. */
  mine: boolean;
  /** "Chiedi di subentrare": asks the holder for the lock. */
  requestTakeover(): Promise<void>;
  /** The holder's answer to a takeover request: `true` gives the lock ("Cedi"), `false` keeps it ("Tengo io"). */
  answerTakeover(give: boolean): Promise<void>;
}

export function useCreativeLock(project: string, rawScope: string): CreativeLock {
  const scope = lockScopeOf(rawScope);
  const role = useWorkspaceRole();
  const { me, platform } = useSession();
  const meId = me?.user.id ?? null;
  const enabled = platform && role !== null && meId !== null;
  const editor = enabled && role !== 'viewer';
  const live = useContext(LiveLocksContext);
  const liveLock = live?.locks[`${project}/${scope}`];
  const snapshots = live?.snapshots ?? 0;
  const [lock, setLock] = useState<LockView | null>(() => liveLock ?? null);
  const mine = lock !== null && lock.holder.userId === meId;
  const mineRef = useRef(mine);
  mineRef.current = mine;
  const target = useMemo(() => ({ project, scope }), [project, scope]);
  const alive = useRef(true);

  const acquire = useCallback(async () => {
    try {
      const a = await send('POST', '/locks', target);
      if (!alive.current) {
        // Closed while the answer travelled: give back what was just taken.
        if (a.ok) void send('DELETE', '/locks', target, true).catch(() => undefined);
        return;
      }
      if (a.ok && isLock(a.data)) setLock(a.data);
      else if (a.status === 423) setLock(lockOfBody(a.data));
    } catch { /* offline: the live messages and the next try tell */ }
  }, [target]);

  /** A viewer reads who holds the lock (null: nobody). */
  const look = useCallback(() => {
    void send('GET', '/locks').then((a) => {
      if (!alive.current || !a.ok || !Array.isArray(a.data)) return;
      const found = (a.data as unknown[]).find((l): l is LockView => isLock(l) && l.project === project && l.scope === scope);
      setLock(found ?? null);
    }).catch(() => undefined);
  }, [project, scope]);
  const key = keyOf(project, scope);

  // Open: a member takes the lock (or learns who has it); a viewer only looks.
  useEffect(() => {
    if (!enabled) return;
    alive.current = true;
    users.set(key, (users.get(key) ?? 0) + 1);
    if (editor) void acquire(); else look();
    const release = () => { if (mineRef.current) void send('DELETE', '/locks', target, true).catch(() => undefined); };
    addEventListener('pagehide', release);
    return () => {
      alive.current = false;
      removeEventListener('pagehide', release);
      const left = (users.get(key) ?? 1) - 1;
      if (left > 0) { users.set(key, left); return; } // another open screen still uses this lock
      users.delete(key);
      release();
    };
  }, [enabled, editor, acquire, look, key, target]);

  // Live: every change of this lock. A freed lock is taken by a member who has the screen open, also when it was theirs
  // (freed under them, e.g. after a pause with no heartbeat): an open screen never edits without the lock.
  const prevLive = useRef(liveLock);
  useEffect(() => {
    if (prevLive.current === liveLock) return;
    const was = prevLive.current;
    prevLive.current = liveLock;
    setLock(liveLock ?? null);
    if (!liveLock && was && editor) void acquire();
  }, [liveLock, editor, acquire]);

  // Fix round 1: a new snapshot is a reconnection: the `lock` messages sent meanwhile were lost, so the lock is read again
  // (a member asks for it: they get it, or learn who has it; a viewer looks) and replaces what was stored.
  const seenSnapshots = useRef(snapshots);
  useEffect(() => {
    if (seenSnapshots.current === snapshots) return;
    seenSnapshots.current = snapshots;
    if (!enabled) return;
    if (editor) void acquire(); else look();
  }, [snapshots, enabled, editor, acquire, look]);

  // A change refused with 423 for this lock: the holder is now known.
  useEffect(() => {
    if (!enabled) return;
    return onLockRefusal((l) => {
      if (l.project !== project || lockScopeOf(l.scope) !== scope) return false;
      setLock(l);
      return true;
    });
  }, [enabled, project, scope]);

  // Heartbeat while the lock is mine.
  const lastInput = useRef(Date.now());
  useEffect(() => {
    if (!mine) return;
    const touch = () => { lastInput.current = Date.now(); };
    const events = ['pointerdown', 'pointermove', 'keydown', 'wheel'] as const;
    for (const e of events) addEventListener(e, touch, { passive: true, capture: true });
    const timer = setInterval(() => {
      const active = Date.now() - lastInput.current < LOCK_ACTIVE_MS;
      void send('POST', '/locks/heartbeat', { ...target, active }).then((a) => {
        if (!alive.current) return;
        if (a.ok && isLock(a.data)) setLock(a.data);
        else if (a.status === 423) setLock(lockOfBody(a.data));
      }).catch(() => undefined);
    }, LOCK_HEARTBEAT_MS);
    return () => {
      clearInterval(timer);
      for (const e of events) removeEventListener(e, touch, { capture: true });
    };
  }, [mine, target]);

  const requestTakeover = useCallback(async () => {
    const a = await send('POST', '/locks/takeover', target);
    if (!a.ok) throw new Error(errorOf(a));
    if (alive.current && isLock(a.data)) setLock(a.data);
  }, [target]);
  const answerTakeover = useCallback(async (give: boolean) => {
    const a = await send('POST', '/locks/takeover/answer', { ...target, give });
    if (!a.ok) throw new Error(errorOf(a));
    if (alive.current && isLock(a.data)) setLock(a.data);
  }, [target]);

  return useMemo(() => ({ lock, mine, requestTakeover, answerTakeover }), [lock, mine, requestTakeover, answerTakeover]);
}

interface LockState extends CreativeLock { readOnly: boolean }
const LockContext = createContext<LockState | null>(null);

/** True while a LockProvider above says another person holds its lock. */
export function useLockedByOther(): boolean {
  return useContext(LockContext)?.readOnly ?? false;
}
/**
 * Why nothing may be changed here, for the screens that say it next to their disabled controls: the holder ("La sta
 * modificando Marco · da 12 min"), or a viewer's role; null when the screen is editable.
 */
export function useReadOnlyReason(): string | null {
  const viewer = useIsViewer();
  const state = useContext(LockContext);
  const l = useT().web.platform.lock;
  if (viewer) return l.viewOnly;
  if (state?.readOnly && state.lock) return l.heldBy({ name: state.lock.holder.name, min: minutesSince(state.lock.since) });
  return null;
}
/** The LockProvider above, if any (its lock, whether it is mine, the takeover actions). */
export function useLockState(): LockState | null {
  return useContext(LockContext);
}

/**
 * A screen that edits a creative (`scope`: its slug; a variant shares its host's lock) or the project (`PROJECT_LOCK_SCOPE`):
 * takes the lock, turns read-only while someone else holds it, and shows the banner and the takeover request.
 */
export function LockProvider({ project, scope, children }: { project: string; scope: string; children: ReactNode }) {
  const state = useCreativeLock(project, scope);
  const readOnly = state.lock !== null && !state.mine;
  const value = useMemo<LockState>(() => ({ ...state, readOnly }), [state, readOnly]);
  return (
    <LockContext.Provider value={value}>
      <LockedByOtherContext.Provider value={readOnly}>
        {children}
        <LockBanner />
        <TakeoverPrompt />
      </LockedByOtherContext.Provider>
    </LockContext.Provider>
  );
}

/** Re-renders every `ms` (the minutes and the countdown move on). */
function useNow(ms: number, on: boolean): void {
  const [, setNow] = useState(0);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms, on]);
}

/** "La sta modificando Marco · da 12 min" and "Chiedi di subentrare" (or, with an agent at work, that it can only be stopped). */
export function LockBanner() {
  const state = useContext(LockContext);
  const l = useT().web.platform.lock;
  const role = useWorkspaceRole();
  const meId = useSession().me?.user.id ?? null;
  const [asked, setAsked] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [error, setError] = useState<string | null>(null);
  const shown = Boolean(state?.readOnly && state.lock);
  useNow(30_000, shown); // the minutes move on
  const holder = state?.lock?.holder.userId ?? null;
  // A new holder: a request can be made again.
  useEffect(() => { setAsked('idle'); setError(null); }, [holder]);
  if (!state || !shown || !state.lock) return null;
  const lock = state.lock;
  const canAsk = role !== 'viewer' && !lock.agentRunning;
  const ask = () => {
    setAsked('sending');
    setError(null);
    state.requestTakeover().then(() => setAsked('sent'), (e: unknown) => { setAsked('idle'); setError(l.askFailed({ detail: e instanceof Error ? e.message : String(e) })); });
  };
  return createPortal(
    <div className="ms-lock-banner" role="status" aria-live="polite">
      <Icon name="lock" size={13} />
      <span>{l.heldBy({ name: lock.holder.name, min: minutesSince(lock.since) })}</span>
      {lock.agentRunning ? <span className="ms-lock-agent">{l.agentWorking}</span> : null}
      {canAsk ? (
        asked === 'sent' || (lock.takeover !== null && lock.takeover.userId === meId)
          ? <span className="ms-lock-asked">{l.asked}</span>
          : <Button size="sm" variant="outline" disabled={asked === 'sending'} onClick={ask}>{l.askTakeover}</Button>
      ) : null}
      {error ? <span className="ms-lock-error" role="alert">{error}</span> : null}
    </div>,
    document.body,
  );
}

const mmss = (ms: number): string => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** To the holder: "{name} chiede di subentrare", with Cedi / Tengo io and the time left before it passes by itself. */
export function TakeoverPrompt() {
  const state = useContext(LockContext);
  const l = useT().web.platform.lock;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = state?.mine ? state.lock?.takeover ?? null : null;
  useNow(1000, request !== null); // the countdown moves on
  if (!state || !request) return null;
  const answer = (give: boolean) => {
    setBusy(true);
    setError(null);
    state.answerTakeover(give).catch((e: unknown) => setError(l.answerFailed({ detail: e instanceof Error ? e.message : String(e) }))).finally(() => setBusy(false));
  };
  const left = request.askedAt + TAKEOVER_ANSWER_MS - Date.now();
  return createPortal(
    <div className="ms-lock-prompt ms-card" role="alertdialog" aria-label={l.requested({ name: request.name })}>
      <b>{l.requested({ name: request.name })}</b>
      <span className="ms-lock-countdown">{l.countdown({ name: request.name, time: mmss(left) })}</span>
      <div className="ms-lock-actions">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => answer(false)}>{l.keep}</Button>
        <Button size="sm" variant="ink" disabled={busy} onClick={() => answer(true)}>{l.give}</Button>
      </div>
      {error ? <span className="ms-lock-error" role="alert">{error}</span> : null}
    </div>,
    document.body,
  );
}
