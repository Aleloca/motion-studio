// The desktop shell (server phase 6): a window around a Motion Studio server. No core inside: the address of the server
// is typed once on the shell's own page (address-page/), kept in `<userData>/shell.json`, and the window then shows only
// that server's origin; the live preview's frames only its PREVIEW_ORIGIN (from `GET <server>/api/server-info`).
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, net, Notification, session, shell, type IpcMainInvokeEvent, type Session } from 'electron';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { focusOnReady, shellLocale, USER_DATA_ENV, userDataDir, userDataOverride } from './helpers.ts';
import { currentLocale, setLocale, t } from './i18n.ts';
import { bootStep, connectStep, connectingState, redirectedState, type AddressState } from './main-flow.ts';
import { menuTemplate } from './menu.ts';
import { applyWindowZoom, registerZoomWindow, sendZoom, type ZoomKind } from './zoom.ts';
import { notificationOptions, registerAttention, sendAttentionClick, showKept } from './notify.ts';
import { appSigned, setupUpdates } from './updater.ts';
import { registerFullscreenQuery, registerTitleBar, sendFullscreen } from './titlebar.ts';
import { addressPageRequestAllowed, addressSenderTrusted, addressWindowOptions, ipcSenderTrusted, isAppUrl, windowOpenToBrowser, windowOptions, type IpcSender } from './window.ts';
import { changeServerPrompt, createDraftGuard, draftsPrompt, registerDraftGuard, reloadPrompt, unloadWithoutAsking } from './render-guard.ts';
import { frameChain, hardenUiWindow, installPreviewFilter, subframeNavigationBlocked, type FilterContext } from './preview-filter.ts';
import { readServerAddress, writeServerAddress } from './server-address.ts';
import { fetchServerInfo } from './server-info.ts';
import { createSavedFolders, saveFiles } from './save-files.ts';
import { importProjectFolder, workspaceIdValid, type ImportRequest } from './import-folder.ts';

const execFileAsync = promisify(execFile);
const REPO_URL = 'https://github.com/Aleloca/motion-studio';
const smokeRun = process.argv.some((a) => a === '--smoke-test' || a.startsWith('--smoke-test='));

// Electron's data folder, set before anything reads it (the single-instance lock and shell.json live there): a throwaway
// one for a smoke run, removed on exit; otherwise a folder of its own. `MOTION_STUDIO_USER_DATA_DIR` (checks, tests: final
// wave B1) moves it, sessionData and the logs elsewhere; one that is, contains or is inside a real Motion Studio folder
// stops the app before anything is written.
const override = userDataOverride(process.env, app.getPath('appData'));
if (override && 'error' in override) {
  process.stderr.write(`Motion Studio: ${override.error}\n`);
  app.exit(2);
  process.exit(2);
}
const overrideDir = override && 'dir' in override ? override.dir : null;
const smokeUserData = smokeRun && !overrideDir ? mkdtempSync(join(tmpdir(), 'motion-studio-smoke-electron-')) : null;
const removeSmokeUserData = () => { if (smokeUserData) rmSync(smokeUserData, { recursive: true, force: true }); };
process.on('exit', removeSmokeUserData);
app.setPath('userData', overrideDir ?? smokeUserData ?? userDataDir(app.getPath('appData')));
if (overrideDir) {
  app.setPath('sessionData', overrideDir);
  app.setPath('crashDumps', join(overrideDir, 'Crashpad'));
  app.setAppLogsPath(join(overrideDir, 'logs'));
  console.log(`Motion Studio: ${USER_DATA_ENV} set, Electron data in ${app.getPath('userData')}`);
}

const ADDRESS_DIR = join(__dirname, 'address-page');
const ADDRESS_DIR_URL = pathToFileURL(ADDRESS_DIR).href;
const ADDRESS_PAGE_URL = pathToFileURL(join(ADDRESS_DIR, 'address.html')).href;
/** The filter's app origin while no server is open (nothing loads in the server window then): matches no real page. */
const NO_SERVER = 'https://no-server.invalid';

/** The server the window shows (null while the address page is the only window). */
let server: { origin: string; previewOrigin: string } | null = null;
let mainWin: BrowserWindow | null = null;
let addrWin: BrowserWindow | null = null;
/** What the address page shows when it opens (ms-shell:init). */
let addrState: AddressState = {};
let quitting = false;
const focus = focusOnReady();
const userData = () => app.getPath('userData');
const live = (w: BrowserWindow | null): w is BrowserWindow => w !== null && !w.isDestroyed();
const isServerPage = (url: string) => server !== null && isAppUrl(url, server.origin);
/** Only the server window's main frame, showing the server's origin, may call the page handlers. */
const trusted = (e: IpcSender) => live(mainWin) && server !== null && ipcSenderTrusted(e, mainWin.webContents, server.origin);
/** Only the address window's main frame, on the address page itself, may call ms-shell:*. */
const addressTrusted = (e: IpcSender) => live(addrWin) && addressSenderTrusted(e, addrWin.webContents, ADDRESS_PAGE_URL);
const invalid = () => new Error(t().desktop.invalidRequest);
/** Chromium's network stack (the system's certificates and proxy, as the window itself), on the server window's session. */
const serverInfo = (origin: string) => fetchServerInfo(origin, (url, init) => net.fetch(url as string, init));

// Unsaved editor drafts make a close, a quit or a change of server ask first (the only thing left to ask about: renders run
// on the server and go on without this window).
const drafts = createDraftGuard({
  ask: async (n) => {
    if (!live(mainWin)) return true;
    const { response } = await dialog.showMessageBox(mainWin, { type: 'warning', ...draftsPrompt(t().desktop, n) });
    return response === 0;
  },
});

/** Decision 1055: the View menu's zoom goes to the server's page (its canvas zooms itself); any other window zooms as before. */
function menuZoom(kind: ZoomKind) {
  const w = BrowserWindow.getFocusedWindow();
  if (w && !sendZoom(w.webContents, kind, isServerPage)) applyWindowZoom(w.webContents, kind);
}
let menuRestart: (() => void) | undefined;
function buildMenu(restart?: () => void) {
  if (restart) menuRestart = restart;
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(t(), {
    mac: process.platform === 'darwin', ...(menuRestart ? { restart: menuRestart } : {}), openRepo: () => void shell.openExternal(REPO_URL), zoom: menuZoom,
    ...(live(mainWin) ? { changeServer: () => void changeServer() } : {}),
  })));
}

function devIcon(win: BrowserWindow) {
  // Development only: a packaged app takes its icon from the bundle (electron-builder: build/icon.icns, .ico, .png).
  if (app.isPackaged || process.platform === 'darwin') return;
  win.setIcon(join(__dirname, '..', 'build', 'icon.png'));
}

/** The address page's own session: in memory, no permission, nothing but the page's own files. */
let addrSession: Session | null = null;
function addressSession(): Session {
  if (addrSession) return addrSession;
  const ses = session.fromPartition('ms-shell-address', { cache: false });
  ses.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
  ses.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !addressPageRequestAllowed(details.url, ADDRESS_DIR_URL) }));
  addrSession = ses;
  return ses;
}

/** Opens (or refreshes) the address page with `state`: the address filled in, a message, «Riprova». */
function openAddressPage(state: typeof addrState): BrowserWindow {
  addrState = state;
  if (live(addrWin)) {
    addrWin.webContents.reload();
    addrWin.focus();
    return addrWin;
  }
  const win = new BrowserWindow(addressWindowOptions(join(__dirname, 'address-preload.cjs'), addressSession(), nativeTheme.shouldUseDarkColors));
  addrWin = win;
  devIcon(win);
  void win.webContents.setVisualZoomLevelLimits(1, 1);
  // The page never navigates nor opens anything.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('will-redirect', (e) => e.preventDefault());
  win.webContents.on('will-attach-webview', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  if (!smokeRun) win.once('ready-to-show', () => { win.show(); focus.ready(win); });
  win.on('closed', () => { if (addrWin === win) addrWin = null; });
  void win.loadURL(ADDRESS_PAGE_URL).catch((err: unknown) => console.error(`Address page not loaded: ${String(err)}`));
  buildMenu();
  return win;
}

/**
 * Opens the server in the main window (a new one each time: a change of server starts clean). `replaces`: the address
 * window, closed only once the server window shows (never a moment without a window, Review Focus 3).
 */
function openServer(origin: string, previewOrigin: string, replaces?: BrowserWindow | null): BrowserWindow {
  const previous = mainWin;
  server = { origin, previewOrigin };
  drafts.setDrafts(0);
  const win = new BrowserWindow(windowOptions(join(__dirname, 'preload.cjs'), nativeTheme.shouldUseDarkColors));
  mainWin = win;
  // Never two server windows (the handlers trust one): an earlier one goes, without asking (its server is no longer the one).
  if (live(previous)) previous.destroy();
  devIcon(win);
  // A trackpad pinch never zooms the whole page: the canvas reads it (ctrl+wheel) as its own zoom (decision 973).
  void win.webContents.setVisualZoomLevelLimits(1, 1);
  hardenUiWindow(win.webContents);
  const isApp = (url: string) => isAppUrl(url, origin);

  // Integrated title bar: full-screen state to the page (no traffic lights there, so no room kept for them).
  const fullscreen = () => { if (!win.isDestroyed()) sendFullscreen(win.webContents, win.isFullScreen(), isApp); };
  win.on('enter-full-screen', fullscreen);
  win.on('leave-full-screen', fullscreen);
  win.webContents.on('dom-ready', fullscreen);

  // A reload (⌘R, View → Reload) with unsaved drafts: the page's `beforeunload` holds the unload back and the answer is asked
  // here (final review I3). `preventDefault()` here lets the unload go on; a close the user already agreed to is not asked twice.
  win.webContents.on('will-prevent-unload', (e) => {
    if (win.isDestroyed()) return;
    if (unloadWithoutAsking(drafts, quitting)) { e.preventDefault(); return; }
    const response = dialog.showMessageBoxSync(win, { type: 'warning', ...reloadPrompt(t().desktop, drafts.drafts()) });
    if (response === 0) e.preventDefault();
  });
  win.on('close', (e) => {
    if (quitting || drafts.drafts() === 0 || drafts.confirmed()) return;
    e.preventDefault();
    void drafts.mayClose().then((yes) => { if (yes && !win.isDestroyed()) win.close(); });
  });
  win.on('closed', () => {
    // A save started from this window stops with it (its file in progress leaves no `.part`).
    abortSave();
    if (mainWin !== win) return;
    mainWin = null;
    server = null;
    if (!quitting) buildMenu();
  });
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    win.show(); focus.ready(win);
    const page = replaces ?? null;
    if (live(page) && page === addrWin) page.close();
  });
  // Back to the address page with `state`: the server window goes (no blank window is ever left).
  const leave = (state: AddressState) => {
    if (win.isDestroyed()) return;
    openAddressPage(state);
    win.destroy();
  };

  // Only the server's own pages may hand a link to the system browser: a preview frame (no-referrer) never can.
  win.webContents.setWindowOpenHandler((details) => { if (windowOpenToBrowser(details, origin)) void shell.openExternal(details.url); return { action: 'deny' }; });
  const guard = (e: { preventDefault: () => void }, url: string) => { if (!isApp(url)) e.preventDefault(); };
  win.webContents.on('will-navigate', (e, url) => guard(e, url));
  win.webContents.on('will-redirect', (e, url, _inPlace, isMainFrame) => {
    if (isApp(url)) return;
    e.preventDefault();
    // The server's page redirected to another origin (an SSO proxy): blocked, and said, instead of a blank window.
    if (isMainFrame) setImmediate(() => leave(redirectedState(origin, t().desktop)));
  });
  win.webContents.on('will-attach-webview', (e) => e.preventDefault());
  win.webContents.on('will-frame-navigate', (e) => {
    if (e.isMainFrame) guard(e, e.url);
    // A frame of the UI may show the server or the preview origin; a preview frame stays on its origin.
    else if (subframeNavigationBlocked({ url: e.url, frameUrls: frameChain(e.frame) }, filterContext)) e.preventDefault();
  });
  // The server went away while loading (-3, ERR_ABORTED, is a navigation replaced by another one): back to the address
  // page, the address filled in, with «Riprova».
  win.webContents.on('did-fail-load', (_e, code, _desc, _url, isMainFrame) => {
    if (!isMainFrame || code === -3 || win.isDestroyed()) return;
    leave({ address: origin, message: t().desktop.address.unreachableAtStart({ address: origin }), retry: true });
  });
  buildMenu();
  void win.loadURL(origin).catch(() => { /* did-fail-load handles it */ });
  return win;
}

/** «Cambia server…»: unsaved drafts ask first; then the address page, the current address filled in. */
async function changeServer(): Promise<void> {
  const win = mainWin;
  const address = server?.origin ?? readServerAddress(userData()) ?? undefined;
  if (live(win) && drafts.drafts() > 0 && !drafts.confirmed()) {
    const { response } = await dialog.showMessageBox(win, { type: 'warning', ...changeServerPrompt(t().desktop, drafts.drafts()) });
    if (response !== 0) return;
  }
  // The address window first: closing the server window must not leave the app without a window (it would quit).
  openAddressPage(address ? { address } : {});
  if (live(win)) win.destroy();
}

// The preview filter of the server window's session, pinned to the open server and its preview origin (preview-filter.ts).
const filterContext: FilterContext = {
  get appOrigin() { return server?.origin ?? NO_SERVER; },
  compositionOrigin: () => server?.previewOrigin ?? null,
};

/** The system folder dialog, attached to the server window when it is open; null when cancelled. */
async function pickFolder(o: { title: string; buttonLabel: string; defaultPath?: string; create?: boolean }): Promise<string | null> {
  const options: Electron.OpenDialogOptions = {
    title: o.title, buttonLabel: o.buttonLabel, ...(o.defaultPath ? { defaultPath: o.defaultPath } : {}),
    properties: o.create ? ['openDirectory', 'createDirectory'] : ['openDirectory'],
  };
  const r = live(mainWin) ? await dialog.showOpenDialog(mainWin, options) : await dialog.showOpenDialog(options);
  return r.canceled ? null : r.filePaths[0] ?? null;
}

let connecting = false;
let importing = false;
/** The save in progress (one at a time): aborted when its server window goes or the app quits, leaving no `.part`. */
let saving: { abort: AbortController; done: Promise<unknown> } | null = null;
const abortSave = () => { saving?.abort.abort(); };
const savedFolders = createSavedFolders();
function registerIpc() {
  // The address page: its state, and «Collega».
  ipcMain.handle('ms-shell:init', (e) => {
    if (!addressTrusted(e)) throw invalid();
    const a = t().desktop.address;
    return {
      locale: currentLocale(),
      strings: { label: a.label, placeholder: a.placeholder, connect: a.connect, connecting: a.connecting, retry: a.retry },
      ...addrState,
    };
  });
  ipcMain.handle('ms-shell:connect', async (e, arg: unknown) => {
    if (!addressTrusted(e) || typeof arg !== 'string' || arg.length > 2048) throw invalid();
    if (connecting) return { ok: false, message: '' };
    connecting = true;
    try {
      const r = await connectStep(arg, serverInfo, t().desktop);
      if (!r.ok) return r;
      try { writeServerAddress(userData(), r.origin); } catch (err) { console.error(`shell.json not written: ${String(err)}`); }
      // The address window closes once the server window shows.
      openServer(r.origin, r.previewOrigin, addrWin);
      return { ok: true };
    } finally { connecting = false; }
  });

  // Approval signals: native notification (also with the window visible) with one Dock bounce, and the Dock badge.
  const notifications = new Set<Notification>();
  registerAttention(ipcMain, {
    trusted,
    isSupported: () => Notification.isSupported(),
    showNotification: async (args) => {
      // Kept alive until clicked or closed. A click brings the window back and asks the page to run its "Review".
      const outcome = await showKept(notifications, new Notification(notificationOptions(args, process.platform)), () => {
        const win = mainWin;
        if (!live(win)) return;
        if (win.isMinimized()) win.restore();
        win.show(); win.focus();
        sendAttentionClick(win.webContents, isServerPage);
      });
      if (!outcome.shown) console.warn(`Notification not shown (${outcome.reason})${outcome.detail ? `: ${outcome.detail}` : ''}`);
      return outcome;
    },
    dock: app.dock,
    invalid,
  });
  registerTitleBar(ipcMain, {
    trusted,
    platform: process.platform,
    setOverlay: (o) => { if (live(mainWin)) mainWin.setTitleBarOverlay(o); },
    setBackground: (c) => { if (live(mainWin)) mainWin.setBackgroundColor(c); },
    invalid,
  });
  registerZoomWindow(ipcMain, { trusted: (e) => trusted(e as IpcSender), apply: (kind) => { if (live(mainWin)) applyWindowZoom(mainWin.webContents, kind); } });
  registerFullscreenQuery(ipcMain as unknown as Parameters<typeof registerFullscreenQuery>[0], {
    trusted: (e) => trusted(e as IpcSender),
    isFullScreen: () => live(mainWin) && mainWin.isFullScreen(),
  });
  registerDraftGuard(ipcMain, { trusted: (e: IpcMainInvokeEvent) => trusted(e), guard: drafts, invalid });

  // «Salva in una cartella…» of an export download: the files stream from the server with the window's session (its
  // cookies), never through the page; only folders saved here may be opened afterwards.
  // One save at a time: a second call while one runs is refused with a message (the page disables its button meanwhile).
  ipcMain.handle('ms:save-files', async (e, arg: unknown) => {
    if (!trusted(e) || !server) throw invalid();
    const d = t().desktop;
    if (saving) throw new Error(d.saveBusy);
    const abort = new AbortController();
    const run = saveFiles(arg, server.origin, {
      pickFolder: (defaultPath) => pickFolder({ title: d.saveFilesTitle, buttonLabel: d.saveFilesButton, defaultPath, create: true }),
      downloadsDir: app.getPath('downloads'),
      fetch: (url, signal) => session.defaultSession.fetch(url, { credentials: 'include', redirect: 'error', ...(signal ? { signal } : {}) }),
      invalid,
      signal: abort.signal,
    });
    const current = { abort, done: run.catch(() => undefined) };
    saving = current;
    try {
      const r = await run;
      if (r) savedFolders.add(r.folder);
      return r;
    } finally {
      if (saving === current) saving = null;
    }
  });
  ipcMain.handle('ms:open-saved-folder', async (e, folder: unknown) => {
    if (!trusted(e) || !savedFolders.has(folder)) throw invalid();
    const failure = await shell.openPath(folder);
    if (failure) throw new Error(failure);
  });
  // «Importa una cartella»: one at a time; the zip streams to the server with the window's cookies and the server's Origin.
  ipcMain.handle('ms:import-project-folder', async (e, arg: unknown) => {
    const workspaceId = (arg as { workspaceId?: unknown } | null)?.workspaceId;
    if (!trusted(e) || !server || !workspaceIdValid(workspaceId) || importing) throw invalid();
    importing = true;
    try {
      const d = t().desktop;
      return await importProjectFolder({
        workspaceId,
        serverOrigin: server.origin,
        pickFolder: () => pickFolder({ title: d.importFolderTitle, buttonLabel: d.importFolderButton }),
        request: (url) => net.request({ method: 'POST', url, session: session.defaultSession, useSessionCookies: true, redirect: 'error' }) as unknown as ImportRequest,
      });
    } finally {
      importing = false;
    }
  });
}

function hardenSession() {
  installPreviewFilter(session.defaultSession, filterContext);
  // Notifications only, and only for the server's own pages.
  const allowed = (permission: string, requestingUrl: string) => permission === 'notifications' && isServerPage(requestingUrl);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb, details) => cb(allowed(permission, details.requestingUrl)));
  session.defaultSession.setPermissionCheckHandler((_wc, permission, requestingOrigin) => allowed(permission, requestingOrigin));
}

function setupShell() {
  // Before any page: dialogs and the address page speak the system's language.
  setLocale(shellLocale(app.getPreferredSystemLanguages()));
  if (!app.isPackaged && process.platform === 'darwin') app.dock?.setIcon(join(__dirname, '..', 'build', 'icon-mac.png'));
  hardenSession();
  registerIpc();
  app.on('before-quit', (e) => {
    if (quitting) return;
    if (live(mainWin) && drafts.drafts() > 0 && !drafts.confirmed()) {
      e.preventDefault();
      void drafts.mayClose().then((yes) => { if (yes) app.quit(); });
      return;
    }
    quitting = true;
  });
  // A save in progress stops before the app ends, and its `.part` is removed first (a few seconds at most).
  let saveCleaned = false;
  app.on('will-quit', (e) => {
    const current = saving;
    if (!current || saveCleaned) return;
    e.preventDefault();
    saveCleaned = true;
    current.abort.abort();
    void Promise.race([current.done, new Promise((r) => setTimeout(r, 5000))]).then(() => app.quit());
  });
  // Deliberate on macOS too: closing the last window ends the app.
  app.on('window-all-closed', () => app.quit());
}

async function run() {
  setupShell();
  const saved = readServerAddress(userData());
  // A window at once (Review Focus 3): with a saved server, the address page waits on «Collegamento…» while it is asked.
  const waiting = saved ? openAddressPage(connectingState(saved)) : null;
  const info = saved ? await serverInfo(saved) : null;
  if (quitting) return;
  const step = bootStep({ saved, info }, t().desktop);
  if (step.kind === 'load') openServer(step.origin, step.previewOrigin, waiting);
  else openAddressPage({ ...(step.address ? { address: step.address } : {}), ...(step.message ? { message: step.message } : {}), ...(step.retry ? { retry: step.retry } : {}) });
  // Not awaited and never rejecting: an updater failure is a log line, never a fatal error box. Lazy: development and
  // smoke runs never load electron-updater.
  void setupUpdates({
    isPackaged: app.isPackaged,
    signed: () => appSigned({ platform: process.platform, execPath: process.execPath, codesign: async (bundle) => (await execFileAsync('/usr/bin/codesign', ['-dv', '--verbose=2', bundle], { timeout: 5000 })).stderr }),
    load: () => import('electron-updater'),
    log: (m) => console.log(m),
    notify: (message, onRestart) => {
      buildMenu(onRestart);
      const n = new Notification({ title: 'Motion Studio', body: message });
      n.on('click', onRestart);
      n.show();
    },
  }).catch((e: unknown) => console.log(`Automatic updates off: ${String(e)}`));
}

/** `--smoke-test`: the shell boots with a throwaway data folder and shows its address page; no server, no network. */
async function smoke() {
  setupShell();
  const win = openAddressPage({});
  if (win.webContents.isLoading()) await new Promise<void>((resolve, reject) => {
    win.webContents.once('did-finish-load', () => resolve());
    win.webContents.once('did-fail-load', (_e, code, desc) => reject(new Error(`address page not loaded (${code} ${desc})`)));
  });
  // The page's own script fills the label through ms-shell:init: proves the preload, the IPC check and the CSP together.
  const deadline = Date.now() + 10_000;
  for (;;) {
    const ok = (await win.webContents.executeJavaScript(
      "!!document.querySelector('#address') && (document.getElementById('label')?.textContent ?? '') !== ''", true)) as boolean;
    if (ok) break;
    if (Date.now() > deadline) throw new Error('#address missing or the address page script did not run');
    await new Promise((r) => setTimeout(r, 100));
  }
  console.log('SMOKE_OK');
}

if (smokeRun) {
  void app.whenReady().then(smoke).then(
    () => { removeSmokeUserData(); app.exit(0); },
    (err) => { console.error(`SMOKE_FAIL ${(err as Error).message}`); removeSmokeUserData(); app.exit(1); },
  );
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // A launch during boot (no window yet, or not shown) is remembered and served on ready-to-show.
  app.on('second-instance', () => focus.request());
  void app.whenReady().then(run).catch((err) => { dialog.showErrorBox('Motion Studio', String((err as Error).message ?? err)); app.exit(1); });
}
