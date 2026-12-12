import type { ImportResult } from '@motion-studio/shared';

/** What the system did with a desktop notification (apps/desktop/src/notify.ts). */
export type DesktopNotifyOutcome = { shown: true } | { shown: false; reason: 'failed' | 'timeout' | 'unsupported'; detail?: string };

/** What the desktop shell's `importProjectFolder` answers (apps/desktop/src/import-folder.ts). */
export type DesktopImportFolderResult = ImportResult | { error: 'not-a-project' } | { error: 'too-large' } | { error: 'too-many-files' }
  | { error: 'failed'; message: string };

export interface DesktopBridge {
  isDesktop: true;
  platform: string;
  /** Server phase 6: the server shell drops it (Task 11 removes it here); older single-user builds still have it. */
  pickFolder?(title: string, defaultPath?: string): Promise<string | null>;
  /** A file chosen in the system dialog (Settings → Trascrizione video); null when cancelled. Missing in older desktop builds. */
  pickFile?(title: string, defaultPath?: string): Promise<string | null>;
  /** Server phase 6: the server shell drops it (Task 11 removes it here). */
  revealPath?(path: string): Promise<void>;
  /** Opens a folder itself in the file manager (user report 21; a plain folder only). Missing in older desktop builds. */
  openFolder?(path: string): Promise<void>;
  /**
   * Server phase 6 (Task 6 implements it): saves an export's download files into a folder the user picks (the system dialog
   * proposes `~/Downloads/<suggestedFolderName>`). `url`: the file's absolute same-origin URL; `name`: its name in the download
   * (a relative POSIX path, a store pack's subfolders included). Null when the user cancelled. Missing before the server shell.
   */
  saveFiles?(p: { files: { url: string; name: string }[]; suggestedFolderName: string }): Promise<{ folder: string; saved: string[] } | null>;
  /** Server phase 6 (Task 6): opens a folder `saveFiles` returned in this run, in the file manager. Missing before the server shell. */
  openSavedFolder?(folder: string): Promise<void>;
  /**
   * Server phase 6 (Task 6): «Importa una cartella». The shell asks for a project folder, zips it and uploads it to the
   * workspace's import route itself. Answers the server's ImportResult, `not-a-project` (no project.json or .git), `too-large`
   * (past 2 GB), `too-many-files` (past the entries a zip holds), `failed` with the server's message, or null when the dialog
   * was cancelled. Missing before the server shell.
   */
  importProjectFolder?(p: { workspaceId: string }): Promise<DesktopImportFolderResult | null>;
  /**
   * Native notification from the main process (spec §6.3), answering what the system did with it. Missing in desktop
   * builds older than Phase 7; builds older than this outcome answer nothing (undefined).
   */
  notify?(p: { title: string; body: string; sound?: boolean }): Promise<DesktopNotifyOutcome | undefined | void>;
  /** Whether the main process can show notifications at all. Missing in older desktop builds. */
  notifyStatus?(): Promise<{ supported: boolean }>;
  /** Dock badge with the pending approvals (0 clears it); the Dock bounces once when it grows. */
  setBadge?(n: number): Promise<void>;
  /** Single-user builds only (renders run on the server now): the page no longer calls it. Task 11 removes it here. */
  setRendersRunning?(n: number): Promise<void>;
  /** How many editor drafts have edits not saved yet: closing the window with one asks first (Phase 10b). Missing before Phase 10b. */
  setDraftsUnsaved?(n: number): Promise<void>;
  /** Calls `cb` when one of the app's native notifications is clicked; returns the unsubscribe. Missing before Phase 7. */
  onAttentionClick?(cb: () => void): () => void;
  /** Integrated title bar: recolours the window controls overlay and background for the page's theme. Missing before Phase 9. */
  setTitleBarTheme?(theme: 'light' | 'dark'): Promise<void>;
  /** Calls `cb` when the window enters (true) or leaves (false) full screen; returns the unsubscribe. Missing before Phase 9. */
  onFullscreenChange?(cb: (fullscreen: boolean) => void): () => void;
  /** The full-screen state now (synchronous), for the first frame after a reload. Missing in early Phase 9 builds. */
  isFullscreen?(): boolean;
  /** The UI token of the core this window was opened for (synchronous; final wave B3). Missing before Phase 10. */
  uiToken?(): string | null;
  /** The View menu's zoom (decision 1055): calls `cb` with the kind; returns the unsubscribe. Missing in older builds. */
  onZoom?(cb: (kind: 'in' | 'out' | 'reset') => void): () => void;
  /** Zooms the window as the menu's roles did (the page does not zoom itself here). Missing in older builds. */
  zoomWindow?(kind: 'in' | 'out' | 'reset'): Promise<void>;
}

/**
 * `rel` of an external `target="_blank"` link. In the desktop app the window-open handler hands a link to the system
 * browser only when the referrer is the app's own page, so no `noreferrer` there (the system browser receives the URL
 * alone, never a Referer). In a plain browser, `noreferrer` keeps the local address out of other sites' logs.
 */
export function externalLinkRel(): string {
  return desktop() ? 'noopener' : 'noopener noreferrer';
}

/**
 * The Electron preload bridge, or null in a plain browser. Only `isDesktop === true` is required (server phase 6: the shell
 * exposes no folder or file members); every other member is optional and checked where it is used.
 */
export function desktop(): DesktopBridge | null {
  const b = (window as unknown as { motionStudio?: Partial<DesktopBridge> }).motionStudio;
  return b?.isDesktop === true ? (b as DesktopBridge) : null;
}

