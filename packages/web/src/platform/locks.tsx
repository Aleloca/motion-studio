import { LOCK_HEARTBEAT_MS, PROJECT_LOCK_SCOPE, lockScopeOf, type JobSummary, type LockView } from '@motion-studio/shared';
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../i18n.tsx';
import { allowOutsideTrap, topTrapRoot } from '../ui/layers.ts';
import { ShellContext } from '../shell/ShellContext.tsx';
import { Button, Icon } from '../ui/index.ts';
import { apiBase } from './base.ts';
import { lockOfBody, minutesSince, onLockRefusal } from './lockRefusals.ts';
import { LockedByOtherContext, useIsViewer, useMayActOnJob, useWorkspaceRole } from './role.tsx';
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
 * With no role or no signed-in user known (no RoleProvider) nothing is asked and nothing is locked.
 */

/** No pointer or key event for this long: the heartbeat says the holder is not active (spec §11: inactive for 10 min). */
export const LOCK_ACTIVE_MS = 60_000;
/** A takeover request with no answer passes the lock after this long (spec §11). */
export const TAKEOVER_ANSWER_MS = 120_000;
/**
 * Final review B2-I1: the longest wait for the screens' pending saves (`useLockFlush`) before the lock is given back
 * (closing the last screen) or given away ("Cedi", the automatic pass). Past it the lock goes anyway: a save still on its
 * way is then refused with 423, and the user is told.
 */
export const LOCK_FLUSH_MS = 5_000;
/** The automatic pass: the page gives the lock this long before the server would (its pending saves go out first). */
export const AUTO_PASS_LEAD_MS = 6_000;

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

/**
 * Final review B2-I1: what the open screens of a lock still owe the server (a debounced save, a staged edit, a delete
 * waiting for its Undo time), per lock key. Before the lock is given back or given away, these go out while it is still
 * the holder's: otherwise the save would take the lock again behind the user's back, or be refused unseen.
 */
type Flusher = () => unknown;
const flushers = new Map<string, Set<Flusher>>();
/** The key of the LockProvider above (null: none, e.g. a screen with no lock or a test without one). */
const LockKeyContext = createContext<string | null>(null);

/**
 * Registers `flush` with the LockProvider above: called (and awaited, at most LOCK_FLUSH_MS) before its lock is given back
 * when the last screen closes, before "Cedi" and before the automatic pass; called without waiting on `pagehide`. It may
 * run after the screen unmounted (the provider's close comes first): it must work from refs. Without a provider: nothing.
 */
export function useLockFlush(flush: Flusher): void {
  const key = useContext(LockKeyContext);
  const latest = useRef(flush);
  latest.current = flush;
  useEffect(() => {
    if (key === null) return;
    const f: Flusher = () => latest.current();
    let set = flushers.get(key);
    if (!set) { set = new Set(); flushers.set(key, set); }
    set.add(f);
    return () => {
      // Unregistered a task later: the provider's close (in the same commit, before or after this) still sees it.
      setTimeout(() => {
        const now = flushers.get(key);
        if (!now) return;
        now.delete(f);
        if (now.size === 0) flushers.delete(key);
      }, 0);
    };
  }, [key]);
}

/** Starts every flusher of `key` (a throw is ignored); their promises. */
function startFlush(key: string): Promise<unknown>[] {
  return [...(flushers.get(key) ?? [])].map((f) => {
    try { return Promise.resolve(f()).catch(() => undefined); } catch { return Promise.resolve(); }
  });
}
/** Every flusher of `key`, awaited for at most `ms`. Started a microtask later, once the closing screens' cleanups ran. */
async function flushLock(key: string, ms: number): Promise<void> {
  await Promise.resolve();
  const all = startFlush(key);
  if (all.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(all), new Promise<void>((r) => { timer = setTimeout(r, ms); })]);
  clearTimeout(timer);
}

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
  /** Final review B2-I1 (d): a change of this screen was refused with 423 since the lock was last the user's (not saved). */
  refused: boolean;
  /** "Chiedi di subentrare": asks the holder for the lock. */
  requestTakeover(): Promise<void>;
  /**
   * The holder's answer to a takeover request: `true` gives the lock ("Cedi", after the screens' pending saves went out,
   * at most LOCK_FLUSH_MS), `false` keeps it ("Tengo io").
   */
  answerTakeover(give: boolean): Promise<void>;
}

export function useCreativeLock(project: string, rawScope: string): CreativeLock {
  const scope = lockScopeOf(rawScope);
  const role = useWorkspaceRole();
  const { me } = useSession();
  const meId = me?.user.id ?? null;
  const enabled = role !== null && meId !== null;
  const editor = enabled && role !== 'viewer';
  const live = useContext(LiveLocksContext);
  const liveLock = live?.locks[`${project}/${scope}`];
  const snapshots = live?.snapshots ?? 0;
  const [lock, setLock] = useState<LockView | null>(() => liveLock ?? null);
  const [refused, setRefused] = useState(false);
  const mine = lock !== null && lock.holder.userId === meId;
  // A lock that is the user's again: what was refused before is in the past.
  useEffect(() => { if (mine) setRefused(false); }, [mine]);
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
    const release = () => { void send('DELETE', '/locks', target, true).catch(() => undefined); };
    // The page closes: the screens' saves start (best effort, not awaited: the page is going) and the lock goes at once.
    const onPageHide = () => {
      if (!mineRef.current) return;
      void startFlush(key);
      release();
    };
    addEventListener('pagehide', onPageHide);
    return () => {
      alive.current = false;
      removeEventListener('pagehide', onPageHide);
      const left = (users.get(key) ?? 1) - 1;
      if (left > 0) { users.set(key, left); return; } // another open screen still uses this lock
      users.delete(key);
      if (!mineRef.current) return;
      // Final review B2-I1: the closing screens' pending saves go out first, while the lock is still the user's; then it
      // is given back, unless a screen of this lock opened again meanwhile (it holds the lock now).
      void flushLock(key, LOCK_FLUSH_MS).then(() => { if (!users.has(key)) release(); });
    };
  }, [enabled, editor, acquire, look, key, target]);

  // Live: every change of this lock. A freed lock is taken by a member who has the screen open, also when it was theirs
  // (freed under them, e.g. after a pause with no heartbeat): an open screen never edits without the lock.
  // Fix round 1: a new snapshot is a reconnection: the `lock` messages sent meanwhile were lost, so the lock is read again
  // (a member asks for it: they get it, or learn who has it; a viewer looks) and replaces what was stored.
  const prevLive = useRef(liveLock);
  const seenSnapshots = useRef(snapshots);
  useEffect(() => {
    const was = prevLive.current;
    prevLive.current = liveLock;
    if (seenSnapshots.current !== snapshots) {
      // Final review: a snapshot empties the live locks; what the screen shows stays until the read below answers (no
      // blink to editable under someone else's lock).
      seenSnapshots.current = snapshots;
      if (!enabled) return;
      if (editor) void acquire(); else look();
      return;
    }
    if (was === liveLock) return;
    setLock(liveLock ?? null);
    if (!liveLock && was && editor) void acquire();
  }, [liveLock, snapshots, enabled, editor, acquire, look]);

  // A change refused with 423 for this lock: the holder is now known.
  useEffect(() => {
    if (!enabled) return;
    return onLockRefusal((l) => {
      if (l.project !== project || lockScopeOf(l.scope) !== scope) return false;
      setLock(l);
      setRefused(true);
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
    // Final review B2-I1 (b): what the screens still owe goes out while the lock is still the user's.
    if (give) await flushLock(key, LOCK_FLUSH_MS);
    const a = await send('POST', '/locks/takeover/answer', { ...target, give });
    if (!a.ok) throw new Error(errorOf(a));
    if (alive.current && isLock(a.data)) setLock(a.data);
  }, [target, key]);

  // Final review B2-I1 (b): the automatic pass. Shortly before the server would pass the lock by itself, the page gives it,
  // after its pending saves (a refusal, e.g. the server passed it already, is left to the live messages).
  const askedAt = mine ? lock?.takeover?.askedAt ?? null : null;
  useEffect(() => {
    if (askedAt === null) return;
    const t = setTimeout(() => { void answerTakeover(true).catch(() => undefined); }, Math.max(0, askedAt + TAKEOVER_ANSWER_MS - AUTO_PASS_LEAD_MS - Date.now()));
    return () => clearTimeout(t);
  }, [askedAt, answerTakeover]);

  return useMemo(() => ({ lock, mine, refused, requestTakeover, answerTakeover }), [lock, mine, refused, requestTakeover, answerTakeover]);
}

interface LockState extends CreativeLock { readOnly: boolean }
const LockContext = createContext<LockState | null>(null);

/** True while a LockProvider above says another person holds its lock. */
export function useLockedByOther(): boolean {
  return useContext(LockContext)?.readOnly ?? false;
}
/**
 * "La sta modificando Marco · da 12 min", or for the project lock "Sta modificando il brand: Marco · da 12 min"; «Marco
 * (Claude Code)» from the plugin, «Marco (via Claude)» from the remote MCP.
 */
function heldText(l: ReturnType<typeof useT>['web']['platform']['lock'], lock: LockView): string {
  const name = lock.via === 'plugin' ? l.holderViaPlugin({ name: lock.holder.name })
    : lock.via === 'mcp' ? l.holderViaMcp({ name: lock.holder.name }) : lock.holder.name;
  const p = { name, min: minutesSince(lock.since) };
  return lock.scope === PROJECT_LOCK_SCOPE ? l.heldByBrand(p) : l.heldBy(p);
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
  if (state?.readOnly && state.lock) return heldText(l, state.lock);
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
  const key = keyOf(project, lockScopeOf(scope));
  return (
    <LockKeyContext.Provider value={key}>
      <LockContext.Provider value={value}>
        <LockedByOtherContext.Provider value={readOnly}>
          {children}
          <LockBanner />
          <TakeoverPrompt />
        </LockedByOtherContext.Provider>
      </LockContext.Provider>
    </LockKeyContext.Provider>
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

/**
 * Final review B2-I3: the agent runs at work on this lock's scope (a creative's, its variants' included; the brand analysis
 * for the project lock), from the jobs the page knows.
 */
export function agentJobsOn(jobs: Record<string, JobSummary> | undefined, project: string, scope: string): JobSummary[] {
  return Object.values(jobs ?? {}).filter((j) => {
    if (j.state !== 'running' || j.kind === 'render' || j.kind === 'export') return false;
    const parts = j.key.split(':');
    if (scope === PROJECT_LOCK_SCOPE) return j.kind === 'brand-analysis' && parts[parts.length - 1] === project;
    const at = parts.lastIndexOf(project);
    return at >= 0 && at + 1 < parts.length && lockScopeOf(parts[at + 1]!) === scope;
  });
}

/** "La sta modificando Marco · da 12 min" and "Chiedi di subentrare" (or, with an agent at work, that it can only be stopped). */
export function LockBanner() {
  const state = useContext(LockContext);
  const l = useT().web.platform.lock;
  const role = useWorkspaceRole();
  const meId = useSession().me?.user.id ?? null;
  const jobs = useContext(ShellContext)?.live.jobs;
  const mayAct = useMayActOnJob();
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
  // Final review B2-I3: "puoi solo fermarlo" only to who may stop it (who started it, an admin); the others wait.
  const running = lock.agentRunning ? agentJobsOn(jobs, lock.project, lockScopeOf(lock.scope)) : [];
  const canStop = running.length > 0 ? running.some((j) => mayAct(j)) : mayAct(null);
  const ask = () => {
    setAsked('sending');
    setError(null);
    state.requestTakeover().then(() => setAsked('sent'), (e: unknown) => { setAsked('idle'); setError(l.askFailed({ detail: e instanceof Error ? e.message : String(e) })); });
  };
  return createPortal(
    <div className="ms-lock-banner" role="status" aria-live="polite">
      <Icon name="lock" size={13} />
      <span>{heldText(l, lock)}</span>
      {lock.agentRunning ? <span className="ms-lock-agent">{canStop ? l.agentWorking : l.agentWorkingWait}</span> : null}
      {canAsk ? (
        asked === 'sent' || (lock.takeover !== null && lock.takeover.userId === meId)
          ? <span className="ms-lock-asked">{l.asked}</span>
          : <Button size="sm" variant="outline" disabled={asked === 'sending'} onClick={ask}>{l.askTakeover}</Button>
      ) : null}
      {/* Final review B2-I1 (d): a change refused because of this lock is said, not only the holder. */}
      {state.refused ? <span className="ms-lock-error" role="alert">{l.notSaved}</span> : null}
      {error ? <span className="ms-lock-error" role="alert">{error}</span> : null}
    </div>,
    document.body,
  );
}

const mmss = (ms: number): string => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** Focus is where the user types (a text field, a rich editor): the prompt must not take it. */
function typing(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true;
  return el instanceof HTMLInputElement && !['button', 'checkbox', 'radio', 'range', 'color', 'file', 'submit', 'reset', 'image'].includes(el.type);
}

/**
 * To the holder: "{name} chiede di subentrare", with Cedi / Tengo io and the time left before it passes by itself.
 * Final review B2-I4: when it opens, focus moves to "Tengo io" unless the user is typing (then an assertive live region
 * says it); Escape answers "Tengo io"; it stays reachable (Tab, focus, Escape) while a focus-trapping modal is open.
 */
export function TakeoverPrompt() {
  const state = useContext(LockContext);
  const l = useT().web.platform.lock;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = state?.mine ? state.lock?.takeover ?? null : null;
  useNow(1000, request !== null); // the countdown moves on
  const box = useRef<HTMLDivElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const [announce, setAnnounce] = useState<string | null>(null);
  const titleId = useId();
  const countdownId = useId();
  const open = request !== null;
  const askedBy = request?.name ?? null;
  // The trap of an open modal lets focus and Tab reach the prompt.
  useEffect(() => (open ? allowOutsideTrap(() => box.current) : undefined), [open]);
  // Re-review: the element that had focus before the prompt took it, given back when the prompt closes.
  const opener = useRef<{ el: HTMLElement | null } | null>(null);
  useEffect(() => {
    if (!open) { setAnnounce(null); return; }
    if (typing(document.activeElement)) { setAnnounce(l.requested({ name: askedBy ?? '' })); return; }
    if (!opener.current) {
      const a = document.activeElement;
      opener.current = { el: a instanceof HTMLElement && a !== document.body && !box.current?.contains(a) ? a : null };
    }
    keep.current?.focus({ preventScroll: true });
  }, [open, askedBy]); // eslint-disable-line react-hooks/exhaustive-deps
  // Closed (answered, or the lock passed): focus goes back to that element; gone, to the open modal's dialog, so it never
  // falls to <body>.
  useEffect(() => {
    if (!open) return;
    return () => {
      const taken = opener.current;
      opener.current = null;
      if (!taken) return;
      const before = taken.el;
      const now = document.activeElement;
      // Only when focus was the prompt's (or fell to <body> with its button): never taken from where the user moved it.
      if (now && now !== document.body && !box.current?.contains(now) && now.isConnected) return;
      if (before?.isConnected) before.focus({ preventScroll: true });
      else topTrapRoot()?.focus({ preventScroll: true });
    };
  }, [open]);
  if (!state || !request) return null;
  const answer = (give: boolean) => {
    setBusy(true);
    setError(null);
    state.answerTakeover(give).catch((e: unknown) => setError(l.answerFailed({ detail: e instanceof Error ? e.message : String(e) }))).finally(() => setBusy(false));
  };
  // Re-review: the page gives the lock AUTO_PASS_LEAD_MS before the server's deadline: the time shown is the holder's real one.
  const left = request.askedAt + TAKEOVER_ANSWER_MS - AUTO_PASS_LEAD_MS - Date.now();
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Escape' || e.nativeEvent.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    if (!busy) answer(false);
  };
  return createPortal(
    <div ref={box} className="ms-lock-prompt ms-card" role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={countdownId} onKeyDown={onKeyDown}>
      <b id={titleId}>{l.requested({ name: request.name })}</b>
      <span id={countdownId} className="ms-lock-countdown">{l.countdown({ name: request.name, time: mmss(left) })}</span>
      <div className="ms-lock-actions">
        <Button ref={keep} size="sm" variant="outline" disabled={busy} onClick={() => answer(false)}>{l.keep}</Button>
        <Button size="sm" variant="ink" disabled={busy} onClick={() => answer(true)}>{l.give}</Button>
      </div>
      {error ? <span className="ms-lock-error" role="alert">{error}</span> : null}
      <span className="ms-sr" role="alert" aria-live="assertive">{announce ?? ''}</span>
    </div>,
    document.body,
  );
}
