import type { BrowserWindowConstructorOptions } from 'electron';
import { overlayOptions, TITLEBAR_COLORS, TITLEBAR_HEIGHT, TRAFFIC_LIGHT_SIZE, TRAFFIC_LIGHT_X } from './titlebar.ts';

/**
 * The window controls live in the app's own top bar: on macOS the traffic lights are inset and vertically centred in
 * it; on Windows and Linux the system draws its buttons as an overlay as tall as the bar, in the theme's colours.
 */
export function windowOptions(preloadPath: string, dark = true, platform: string = process.platform): BrowserWindowConstructorOptions {
  const theme = dark ? 'dark' : 'light';
  const frame: BrowserWindowConstructorOptions = platform === 'darwin'
    ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: TRAFFIC_LIGHT_X, y: (TITLEBAR_HEIGHT - TRAFFIC_LIGHT_SIZE) / 2 } }
    : { titleBarStyle: 'hidden', titleBarOverlay: overlayOptions(theme) };
  return {
    width: 1440, height: 900, minWidth: 1024, minHeight: 700, title: 'Motion Studio', show: false,
    backgroundColor: TITLEBAR_COLORS[theme].background,
    ...frame,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, preload: preloadPath },
  };
}

/** Same origin only (protocol + host + port): the server's origin; the path and fragment never matter. */
export function isAppUrl(url: string, origin: string): boolean {
  try { return new URL(url).origin === new URL(origin).origin; } catch { return false; }
}

export interface IpcSender { sender: unknown; senderFrame: { url: string } | null | undefined }

/**
 * The IPC origin guard: only `wc`'s own main frame, showing the server's origin (the saved one, server phase 6), may call
 * the app's handlers. A preview frame (PREVIEW_ORIGIN, another host) never can.
 */
export function ipcSenderTrusted(e: IpcSender, wc: { mainFrame: unknown }, origin: string): boolean {
  return e.sender === wc && e.senderFrame != null && e.senderFrame === wc.mainFrame && isAppUrl(e.senderFrame.url, origin);
}

export function externalUrlAllowed(url: string): boolean {
  try { return ['https:', 'http:', 'mailto:'].includes(new URL(url).protocol); } catch { return false; }
}

/**
 * The UI window's window-open handler: a web or mail link goes to the system browser only when the app's own page opened
 * it. Electron gives the handler no opener frame, only the referrer: the app's pages send their origin (their links use
 * `rel="noopener"` in the desktop, without `noreferrer`), while the composition server's pages send none
 * (`Referrer-Policy: no-referrer`), so a popup from a preview frame, should it ever get `allow-popups`, is refused.
 */
export function windowOpenToBrowser(details: { url: string; referrer?: { url?: string } | null }, origin: string): boolean {
  return externalUrlAllowed(details.url) && isAppUrl(details.referrer?.url ?? '', origin);
}

/**
 * The address page's own channel (ms-shell:*): only `wc`'s own main frame, showing exactly the shell's address page
 * (`pageUrl`, a file: URL of the app; no query or fragment), may call it.
 */
export function addressSenderTrusted(e: IpcSender, wc: { mainFrame: unknown }, pageUrl: string): boolean {
  if (e.sender !== wc || e.senderFrame == null || e.senderFrame !== wc.mainFrame) return false;
  try {
    const u = new URL(e.senderFrame.url);
    return u.protocol === 'file:' && u.search === '' && u.hash === '' && u.href === new URL(pageUrl).href;
  } catch { return false; }
}

/** The address page's window: small, sandboxed, its own preload and its own in-memory session (never the server's). */
export function addressWindowOptions(preloadPath: string, ses: unknown, dark = true): BrowserWindowConstructorOptions {
  return {
    width: 520, height: 400, resizable: false, maximizable: false, fullscreenable: false, title: 'Motion Studio', show: false,
    backgroundColor: TITLEBAR_COLORS[dark ? 'dark' : 'light'].background,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, preload: preloadPath, session: ses as never },
  };
}

/** The address page's session lets through only the page's own files (its folder, a file: URL); nothing else, no network. */
export function addressPageRequestAllowed(url: string, pageDirUrl: string): boolean {
  const dir = pageDirUrl.endsWith('/') ? pageDirUrl : `${pageDirUrl}/`;
  try {
    const u = new URL(url);
    return u.protocol === 'file:' && u.search === '' && u.href.startsWith(dir);
  } catch { return false; }
}
