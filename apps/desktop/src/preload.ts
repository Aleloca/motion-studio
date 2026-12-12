import { contextBridge, ipcRenderer } from 'electron';

// The server's page bridge (server phase 6): only what a page of the server needs from this computer (notifications, the
// Dock badge, the drafts close guard, the title bar, full screen, zoom), plus two folder actions the user starts and picks
// in a system dialog: saving an export's files, importing a project folder. The page never gets a path it did not see
// chosen, nor any file's content.

// Full-screen state from the main process (ms:fullscreen). Remembered from the start, so a page that subscribes after
// the main process spoke (a reload while in full screen) still learns it.
let fullscreen: boolean | null = null;
ipcRenderer.on('ms:fullscreen', (_e: unknown, value: unknown) => { if (typeof value === 'boolean') fullscreen = value; });

/** `invoke`, with the main process's own message on failure (Electron prefixes it with "Error invoking remote method …"). */
async function invoke<T>(channel: string, arg: unknown): Promise<T> {
  try {
    return (await ipcRenderer.invoke(channel, arg)) as T;
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e);
    throw new Error(text.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, ''));
  }
}

contextBridge.exposeInMainWorld('motionStudio', {
  isDesktop: true,
  platform: process.platform,
  // Approval signals (spec §6.3): the main process validates both and shows them only for the app's own page.
  // Answers what the system did with it: { shown: true } or { shown: false, reason, detail? }.
  notify: (p: { title: string; body: string; sound?: boolean }): Promise<unknown> => ipcRenderer.invoke('ms:notify', { title: p?.title, body: p?.body, sound: p?.sound }),
  notifyStatus: (): Promise<{ supported: boolean }> => ipcRenderer.invoke('ms:notify-status'),
  setBadge: (n: number): Promise<void> => ipcRenderer.invoke('ms:badge', n),
  // How many editor drafts have edits not saved yet (a whole count): closing the window, quitting or changing server with
  // one asks first (Phase 10b).
  setDraftsUnsaved: (n: number): Promise<void> => ipcRenderer.invoke('ms:drafts-unsaved', n),
  // A click on one of the app's notifications (the main process sends it only to the app's own page). The page gets
  // a plain call: never the IPC event or its sender. Returns the unsubscribe.
  onAttentionClick: (cb: () => void): (() => void) => {
    if (typeof cb !== 'function') return () => {};
    const listener = () => { try { cb(); } catch { /* the page's own error */ } };
    ipcRenderer.on('ms:attention-click', listener);
    return () => { ipcRenderer.removeListener('ms:attention-click', listener); };
  },
  // Integrated title bar: the page's resolved theme ('light' | 'dark', validated by the main process) recolours the
  // window controls overlay (Windows, Linux) and the window background.
  setTitleBarTheme: (theme: 'light' | 'dark'): Promise<void> => ipcRenderer.invoke('ms:titlebar-theme', theme),
  // Calls `cb` with true or false when the window enters or leaves full screen (and at once with the state already
  // known). Only a boolean reaches the page, never the IPC event. Returns the unsubscribe.
  // The full-screen state now, for the page's first frame: the last one the main process sent, else asked once
  // synchronously (a reload while in full screen renders before ms:fullscreen arrives). A plain boolean.
  isFullscreen: (): boolean => {
    if (fullscreen !== null) return fullscreen;
    try {
      const v: unknown = ipcRenderer.sendSync('ms:fullscreen-now');
      if (typeof v === 'boolean') fullscreen = v;
    } catch { /* an older main process: not in full screen as far as the page knows */ }
    return fullscreen === true;
  },
  // Decision 1055: the View menu's zoom ('in' | 'out' | 'reset'), for the page to zoom its canvas; only the kind reaches the
  // page. Returns the unsubscribe. `zoomWindow` asks the window zoom back (the menu's old behaviour) for the rest of the app.
  onZoom: (cb: (kind: 'in' | 'out' | 'reset') => void): (() => void) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_e: unknown, kind: unknown) => { if (kind === 'in' || kind === 'out' || kind === 'reset') { try { cb(kind); } catch { /* the page's own error */ } } };
    ipcRenderer.on('ms:zoom', listener);
    return () => { ipcRenderer.removeListener('ms:zoom', listener); };
  },
  // Server phase 6: an export's files saved into a folder the user picks ({ folder, saved } or null when cancelled), and that
  // folder opened in the file manager (only one saveFiles returned in this run).
  saveFiles: (p: { files: { url: string; name: string }[]; suggestedFolderName: string }): Promise<unknown> =>
    invoke('ms:save-files', { files: Array.isArray(p?.files) ? p.files.map((f) => ({ url: f?.url, name: f?.name })) : p?.files, suggestedFolderName: p?.suggestedFolderName }),
  openSavedFolder: (folder: string): Promise<void> => invoke('ms:open-saved-folder', folder),
  // A project folder of the local app, zipped and uploaded to the workspace's import route by the shell.
  importProjectFolder: (p: { workspaceId: string }): Promise<unknown> => invoke('ms:import-project-folder', { workspaceId: p?.workspaceId }),
  zoomWindow: (kind: 'in' | 'out' | 'reset'): Promise<void> => ipcRenderer.invoke('ms:zoom-window', kind),
  onFullscreenChange: (cb: (fullscreen: boolean) => void): (() => void) => {
    if (typeof cb !== 'function') return () => {};
    const call = (v: boolean) => { try { cb(v); } catch { /* the page's own error */ } };
    const listener = (_e: unknown, value: unknown) => { if (typeof value === 'boolean') call(value); };
    ipcRenderer.on('ms:fullscreen', listener);
    if (fullscreen !== null) call(fullscreen);
    return () => { ipcRenderer.removeListener('ms:fullscreen', listener); };
  },
});
