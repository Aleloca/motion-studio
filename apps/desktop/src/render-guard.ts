// Closing the window, quitting or changing server with unsaved editor drafts (Phase 10b) asks first. Server phase 6: renders
// run on the server and go on without this window, so only drafts ask. The page reports how many drafts have edits not
// saved yet (ms:drafts-unsaved); only the server's own page is believed, and only a whole count.
import type { IpcMainInvokeEvent } from 'electron';
import type { Messages } from './i18n.ts';

/** The editor's drafts with edits not saved yet (Phase 10b). */
export const DRAFTS_UNSAVED = 'ms:drafts-unsaved';

/** A whole count from 0 to 1000, else null. */
export function countArg(arg: unknown): number | null {
  return typeof arg === 'number' && Number.isInteger(arg) && arg >= 0 && arg <= 1000 ? arg : null;
}

/** A "yes" holds this long: a quit that did not happen (aborted elsewhere) asks again on the next close. */
export const CONFIRM_TTL_MS = 60_000;

export interface DraftGuard {
  /** The editor's unsaved drafts (a whole count), reported by the page. */
  setDrafts(n: number): void;
  drafts(): number;
  /** The user already agreed to discard them (the close or quit goes on). */
  confirmed(): boolean;
  /** Whether the window may close now: true without drafts, else the user's answer (a yes holds for the rest of the quit). */
  mayClose(): Promise<boolean>;
}

/**
 * - It asks only while drafts are unsaved; when the answer comes, a "no" given after every draft was saved still closes.
 * - A "yes" holds for the rest of the quit, and is forgotten when the quit did not happen: after CONFIRM_TTL_MS, or as soon
 *   as another draft appears (the app is clearly still in use).
 */
export function createDraftGuard(o: { ask(drafts: number): Promise<boolean>; now?: () => number }): DraftGuard {
  const now = o.now ?? Date.now;
  let drafts = 0;
  let confirmedAt: number | null = null;
  let asking: Promise<boolean> | null = null;
  const confirmed = () => confirmedAt !== null && now() - confirmedAt < CONFIRM_TTL_MS;
  return {
    setDrafts: (n) => {
      if (n > drafts) confirmedAt = null;
      drafts = n;
    },
    drafts: () => drafts,
    confirmed,
    mayClose() {
      if (confirmed() || drafts === 0) return Promise.resolve(true);
      asking ??= o.ask(drafts).then((yes) => {
        if (yes) confirmedAt = now();
        return yes || drafts === 0;
      }, () => drafts === 0).finally(() => { asking = null; });
      return asking;
    },
  };
}

export function registerDraftGuard(ipc: { handle(channel: string, fn: (e: IpcMainInvokeEvent, arg: unknown) => unknown): void },
  d: { trusted(e: IpcMainInvokeEvent): boolean; guard: DraftGuard; invalid(): Error }): void {
  ipc.handle(DRAFTS_UNSAVED, (e, arg) => {
    const n = d.trusted(e) ? countArg(arg) : null;
    if (n === null) throw d.invalid();
    d.guard.setDrafts(n);
  });
}

/** The dialog of a close or quit with unsaved drafts: discard (0) or keep editing (1, the default and Escape). */
export function draftsPrompt(m: Messages['desktop'], drafts: number) {
  return { message: m.draftUnsavedMessage({ count: drafts }), detail: m.draftUnsavedDetail, buttons: [m.draftUnsavedQuit, m.draftUnsavedKeep], defaultId: 1, cancelId: 1 };
}

/** The same question before «Cambia server…»: discard and change server (0) or keep editing (1, the default and Escape). */
export function changeServerPrompt(m: Messages['desktop'], drafts: number) {
  return { message: m.draftUnsavedMessage({ count: drafts }), detail: m.draftChangeServerDetail, buttons: [m.draftChangeServerDiscard, m.draftUnsavedKeep], defaultId: 1, cancelId: 1 };
}

/** The dialog of a reload (⌘R, View → Reload, a script's `location.reload()`) with unsaved drafts: discard (0) or keep editing (1, the default and Escape). */
export function reloadPrompt(m: Messages['desktop'], drafts: number) {
  return { message: m.draftUnsavedMessage({ count: drafts }), detail: m.draftReloadDetail, buttons: [m.draftReloadDiscard, m.draftUnsavedKeep], defaultId: 1, cancelId: 1 };
}

/**
 * Whether a page unload the editor's `beforeunload` held back (Electron's `will-prevent-unload`) may go on without asking:
 * the user already agreed to the quit or close, the app is quitting, or no draft is left (the page's count changed meanwhile).
 */
export function unloadWithoutAsking(g: Pick<DraftGuard, 'confirmed' | 'drafts'>, quitting: boolean): boolean {
  return quitting || g.confirmed() || g.drafts() === 0;
}
