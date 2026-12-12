import { readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { resolveLocale, type Locale } from '@motion-studio/shared';

/** The shell's language (server phase 6): the system's, through the shared resolveLocale; no local config is read. */
export const shellLocale = (systemLanguages: readonly string[]): Locale => resolveLocale('system', systemLanguages);

/** Electron's own data (cache, local storage, single-instance lock): beside, never inside, the Motion Studio config folder. */
export const userDataDir = (appData: string) => join(appData, 'Motion Studio Electron');

/** The environment variable that moves Electron's data folder for a launch (checks, tests): never a real one. */
export const USER_DATA_ENV = 'MOTION_STUDIO_USER_DATA_DIR';

/**
 * The real path of `p`: its deepest existing ancestor resolved with the OS's own `realpath` (links followed and, on a
 * case-insensitive volume, the on-disk case of every existing part), the rest appended.
 */
function realish(p: string): string {
  const rest: string[] = [];
  let cur = resolve(p);
  for (;;) {
    try { return join(realpathSync.native(cur), ...rest.reverse()); } catch { /* not there yet */ }
    const up = dirname(cur);
    if (up === cur) return join(cur, ...rest.reverse());
    rest.push(basename(cur));
    cur = up;
  }
}
/**
 * Compared folded on every platform (decisions log 268): macOS and Windows volumes are case-insensitive by default, and a
 * Linux one may be too (a mounted case-insensitive volume, ext4 casefold); on a case-sensitive one the fold only adds
 * harmless refusals. NFKC first, then upper and lower case (M1): `ſ` (U+017F, which APFS folds to `s`) and compatibility
 * forms meet their plain spelling.
 */
const foldName = (p: string) => p.normalize('NFKC').toUpperCase().toLowerCase();
const fold = (p: string) => foldName(p);
const within = (child: string, parent: string) => { const r = relative(parent, child); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); };

/**
 * `MOTION_STUDIO_USER_DATA_DIR` (final wave B1), read before `ready`: the folder for Electron's userData, sessionData and
 * logs. null when unset; `{ error }` when it is not absolute, or when (real paths resolved, compared without case on every
 * platform) it is, is inside, or contains the default data folder or any `Motion Studio*` folder of `appData` (the
 * config, the Electron data, other channels), however it is spelt.
 */
export function userDataOverride(env: NodeJS.ProcessEnv, appData: string): { dir: string } | { error: string } | null {
  const value = env[USER_DATA_ENV];
  if (!value) return null;
  if (!isAbsolute(value)) return { error: `${USER_DATA_ENV} must be an absolute path: ${value}` };
  // Without case on every platform, Linux included (decisions log 268).
  let names: string[] = [];
  try { names = readdirSync(appData).filter((n) => foldName(n).startsWith('motion studio')); } catch { /* no appData yet */ }
  const real = new Set([userDataDir(appData), join(appData, 'Motion Studio'), ...names.map((n) => join(appData, n))].map((p) => fold(realish(p))));
  const dir = fold(realish(value));
  // Any spelling of a Motion Studio* folder directly in appData (a folder that does not exist yet included).
  const appReal = fold(realish(appData));
  const first = relative(appReal, dir).split(/[\\/]/)[0] ?? '';
  const inAppData = within(dir, appReal) && first !== '';
  if (inAppData && foldName(first).startsWith('motion studio')) {
    return { error: `${USER_DATA_ENV} must not be, be inside or contain a real Motion Studio folder (${join(appData, first)}): ${value}` };
  }
  for (const r of real) {
    if (within(dir, r) || within(r, dir)) return { error: `${USER_DATA_ENV} must not be, be inside or contain a real Motion Studio folder (${r}): ${value}` };
  }
  return { dir: resolve(value) };
}

export interface FocusableWindow { isMinimized(): boolean; restore(): void; focus(): void; isDestroyed?(): boolean }

/**
 * Focus requests from a second launch: served at once when the window is ready, else remembered until it is. `ready` is
 * called again for each new window (the address page, then the server's window).
 */
export function focusOnReady() {
  let win: FocusableWindow | null = null;
  let pending = false;
  const focus = (w: FocusableWindow) => { if (w.isDestroyed?.()) return; if (w.isMinimized()) w.restore(); w.focus(); };
  return {
    request() { if (win) focus(win); else pending = true; },
    ready(w: FocusableWindow) {
      win = w;
      if (pending) { pending = false; focus(w); }
    },
  };
}
