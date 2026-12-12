import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { externalUrlAllowed, isAppUrl, windowOptions } from '../src/window.ts';

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn(() => Promise.resolve()), on: vi.fn(), removeListener: vi.fn(), sendSync: vi.fn(() => undefined) },
}));

describe('window security', () => {
  it('locks down the renderer', () => {
    const o = windowOptions('/p/preload.cjs');
    expect(o.webPreferences).toMatchObject({ contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, preload: '/p/preload.cjs' });
  });
  it('locks down the address page window too, on a session of its own', async () => {
    const { addressWindowOptions } = await import('../src/window.ts');
    const ses = { id: 'address' };
    const o = addressWindowOptions('/p/address-preload.cjs', ses);
    expect(o.webPreferences).toMatchObject({ contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, preload: '/p/address-preload.cjs' });
    expect(o.webPreferences?.session).toBe(ses);
  });
  it("keeps navigation on the server's origin", () => {
    const server = 'https://studio.example.com';
    expect(isAppUrl('https://studio.example.com/w/1/#/p/acme', server)).toBe(true);
    expect(isAppUrl('https://studio.example.com:443/', server)).toBe(true);
    expect(isAppUrl('http://studio.example.com/', server)).toBe(false);
    expect(isAppUrl('https://studio.example.com:8443/', server)).toBe(false);
    expect(isAppUrl('https://preview.studio.example.com/tok/runtime/index.html', server)).toBe(false);
    expect(isAppUrl('https://evil.example/', server)).toBe(false);
    expect(isAppUrl('file:///etc/passwd', server)).toBe(false);
    expect(isAppUrl('not a url', server)).toBe(false);
  });
  it('opens only web and mail links externally', () => {
    expect(externalUrlAllowed('https://github.com/Aleloca/motion-studio')).toBe(true);
    expect(externalUrlAllowed('mailto:a@b.it')).toBe(true);
    expect(externalUrlAllowed('file:///Applications/Calculator.app')).toBe(false);
    expect(externalUrlAllowed('javascript:alert(1)')).toBe(false);
  });
  it("hands a link to the system browser only when the app's own page opened it (M3)", async () => {
    const { windowOpenToBrowser } = await import('../src/window.ts');
    const app = 'https://studio.example.com';
    expect(windowOpenToBrowser({ url: 'https://example.com/', referrer: { url: `${app}/` } }, app)).toBe(true);
    // A preview frame (the preview origin: no-referrer), a noreferrer link, another origin: refused.
    expect(windowOpenToBrowser({ url: 'https://example.com/', referrer: { url: '' } }, app)).toBe(false);
    expect(windowOpenToBrowser({ url: 'https://example.com/' }, app)).toBe(false);
    expect(windowOpenToBrowser({ url: 'https://example.com/', referrer: { url: 'https://preview.studio.example.com/tok/runtime/index.html' } }, app)).toBe(false);
    expect(windowOpenToBrowser({ url: 'file:///etc/hosts', referrer: { url: `${app}/` } }, app)).toBe(false);
  });
});

describe('IPC sender guard', () => {
  it("the trusted origin is the server's: only the window's main frame showing it", async () => {
    const { ipcSenderTrusted } = await import('../src/window.ts');
    const server = 'https://studio.example.com';
    const main = { url: 'https://studio.example.com/w/1/#/p/acme' };
    const wc = { mainFrame: main };
    expect(ipcSenderTrusted({ sender: wc, senderFrame: main } as never, wc, server)).toBe(true);
    expect(ipcSenderTrusted({ sender: wc, senderFrame: main } as never, wc, 'https://other.example.com')).toBe(false);
    expect(ipcSenderTrusted({ sender: wc, senderFrame: { url: main.url } } as never, wc, server)).toBe(false); // a subframe
    expect(ipcSenderTrusted({ sender: { mainFrame: main }, senderFrame: main } as never, wc, server)).toBe(false); // another webContents
    expect(ipcSenderTrusted({ sender: wc, senderFrame: null } as never, wc, server)).toBe(false);
    // The preview origin, even in the main frame, is never trusted.
    const preview = { url: 'https://preview.studio.example.com/tok/runtime/index.html' };
    expect(ipcSenderTrusted({ sender: { mainFrame: preview }, senderFrame: preview } as never, { mainFrame: preview }, server)).toBe(false);
  });

  it('rejects a missing sender frame (null or undefined) without throwing, even when mainFrame is missing too', async () => {
    const { ipcSenderTrusted } = await import('../src/window.ts');
    const bare = { mainFrame: undefined };
    expect(() => ipcSenderTrusted({ sender: bare, senderFrame: undefined }, bare, 'https://studio.example.com')).not.toThrow();
    expect(ipcSenderTrusted({ sender: bare, senderFrame: undefined }, bare, 'https://studio.example.com')).toBe(false);
    const gone = { mainFrame: null };
    expect(ipcSenderTrusted({ sender: gone, senderFrame: null }, gone, 'https://studio.example.com')).toBe(false);
  });

  it("the address page's channel: only its own window's main frame, on the address page itself", async () => {
    const { addressSenderTrusted } = await import('../src/window.ts');
    const page = 'file:///Applications/Motion%20Studio.app/Contents/Resources/app.asar/dist/address-page/address.html';
    const main = { url: page };
    const wc = { mainFrame: main };
    expect(addressSenderTrusted({ sender: wc, senderFrame: main }, wc, page)).toBe(true);
    expect(addressSenderTrusted({ sender: wc, senderFrame: { url: `${page}#x` } }, { mainFrame: { url: `${page}#x` } }, page)).toBe(false);
    expect(addressSenderTrusted({ sender: wc, senderFrame: { url: page } }, wc, page)).toBe(false); // a subframe
    expect(addressSenderTrusted({ sender: { mainFrame: main }, senderFrame: main }, wc, page)).toBe(false); // another webContents
    const other = { url: 'file:///tmp/evil.html' };
    expect(addressSenderTrusted({ sender: { mainFrame: other }, senderFrame: other }, { mainFrame: other }, page)).toBe(false);
    const server = { url: 'https://studio.example.com/' };
    expect(addressSenderTrusted({ sender: { mainFrame: server }, senderFrame: server }, { mainFrame: server }, page)).toBe(false);
    expect(addressSenderTrusted({ sender: wc, senderFrame: null }, wc, page)).toBe(false);
  });
});

describe('address page session', () => {
  it("lets through only the page's own files", async () => {
    const { addressPageRequestAllowed } = await import('../src/window.ts');
    const dir = 'file:///A/Motion%20Studio.app/Contents/Resources/app.asar/dist/address-page';
    expect(addressPageRequestAllowed(`${dir}/address.html`, dir)).toBe(true);
    expect(addressPageRequestAllowed(`${dir}/address.js`, dir)).toBe(true);
    for (const bad of [`${dir}/../main.cjs`, `${dir}-x/a.js`, 'file:///etc/passwd', 'https://studio.example.com/', 'http://127.0.0.1:4400/', `${dir}/address.js?x=1`, 'data:text/html,x', 'nope']) {
      expect(addressPageRequestAllowed(bad, dir), bad).toBe(false);
    }
  });
});

describe('integrated title bar', () => {
  it('macOS: hidden inset title bar with the traffic lights centred in the app bar', async () => {
    const { TITLEBAR_HEIGHT, TRAFFIC_LIGHT_SIZE } = await import('../src/titlebar.ts');
    const o = windowOptions('/p/preload.cjs', true, 'darwin');
    expect(o.titleBarStyle).toBe('hiddenInset');
    expect(o.titleBarOverlay).toBeUndefined();
    const p = o.trafficLightPosition!;
    expect(p.x).toBeGreaterThan(0);
    // Vertically centred: the same space above and below the buttons.
    expect(p.y).toBe((TITLEBAR_HEIGHT - TRAFFIC_LIGHT_SIZE) / 2);
  });

  it('Windows and Linux: hidden title bar with an overlay in the theme colours, 51 px: the bar minus its bottom border', async () => {
    const { TITLEBAR_COLORS, TITLEBAR_HEIGHT, OVERLAY_HEIGHT } = await import('../src/titlebar.ts');
    expect(OVERLAY_HEIGHT).toBe(51);
    expect(OVERLAY_HEIGHT).toBe(TITLEBAR_HEIGHT - 1);
    for (const platform of ['win32', 'linux'] as const) {
      const dark = windowOptions('/p/preload.cjs', true, platform);
      expect(dark.titleBarStyle).toBe('hidden');
      expect(dark.trafficLightPosition).toBeUndefined();
      expect(dark.titleBarOverlay).toEqual({ color: TITLEBAR_COLORS.dark.bar, symbolColor: TITLEBAR_COLORS.dark.symbol, height: 51 });
      const light = windowOptions('/p/preload.cjs', false, platform);
      expect(light.titleBarOverlay).toEqual({ color: TITLEBAR_COLORS.light.bar, symbolColor: TITLEBAR_COLORS.light.symbol, height: 51 });
    }
  });

  it('uses the theme background (dark #0F0F0F, light --bg), not the old values', () => {
    expect(windowOptions('/p', true, 'darwin').backgroundColor).toBe('#0F0F0F');
    expect(windowOptions('/p', false, 'darwin').backgroundColor).toBe('#F5F5F4');
    expect(windowOptions('/p', true, 'win32').backgroundColor).toBe('#0F0F0F');
  });

  it('keeps the colour constants equal to the web theme tokens (theme.css) and the bar height equal to shell.css', async () => {
    const { TITLEBAR_COLORS, TITLEBAR_HEIGHT } = await import('../src/titlebar.ts');
    const web = join(import.meta.dirname, '..', '..', '..', 'packages', 'web', 'src');
    const css = readFileSync(join(web, 'theme.css'), 'utf8');
    const block = (sel: string) => css.slice(css.indexOf(sel), css.indexOf('}', css.indexOf(sel)));
    const tok = (b: string, name: string) => new RegExp(`${name}:\\s*(#[0-9A-Fa-f]{6})`).exec(b)![1]!.toUpperCase();
    const light = block(':root {');
    for (const sel of [':root:not([data-theme="light"])', ':root[data-theme="dark"]']) {
      const dark = block(sel);
      expect(TITLEBAR_COLORS.dark).toEqual({ background: tok(dark, '--bg'), bar: tok(dark, '--panel'), symbol: tok(dark, '--text') });
    }
    expect(TITLEBAR_COLORS.light).toEqual({ background: tok(light, '--bg'), bar: tok(light, '--panel'), symbol: tok(light, '--text') });
    const shell = readFileSync(join(web, 'shell', 'shell.css'), 'utf8');
    expect(/\.ms-topbar \{[^}]*height: (\d+)px/.exec(shell)![1]).toBe(String(TITLEBAR_HEIGHT));
  });
});

describe('ms:titlebar-theme', () => {
  async function setup(platform: string, trusted = true) {
    const { registerTitleBar } = await import('../src/titlebar.ts');
    const handlers: Record<string, (e: unknown, arg: unknown) => unknown> = {};
    const setOverlay = vi.fn();
    const setBackground = vi.fn();
    registerTitleBar({ handle: (ch, fn) => { handlers[ch] = fn as never; } }, {
      trusted: () => trusted, platform, setOverlay, setBackground, invalid: () => new Error('Invalid request'),
    });
    return { call: (arg: unknown) => handlers['ms:titlebar-theme']!({ sender: 'win' }, arg), setOverlay, setBackground };
  }

  it('accepts only "light" or "dark"', async () => {
    const { titleBarThemeArg } = await import('../src/titlebar.ts');
    expect(titleBarThemeArg('light')).toBe('light');
    expect(titleBarThemeArg('dark')).toBe('dark');
    for (const bad of ['system', 'Dark', 'dark ', '', null, undefined, 1, true, {}, ['dark'], { theme: 'dark' }]) expect(titleBarThemeArg(bad)).toBeNull();
  });

  it('Windows: updates the overlay and the background for a valid theme', async () => {
    const { TITLEBAR_COLORS } = await import('../src/titlebar.ts');
    const s = await setup('win32');
    s.call('light');
    expect(s.setOverlay).toHaveBeenLastCalledWith({ color: TITLEBAR_COLORS.light.bar, symbolColor: TITLEBAR_COLORS.light.symbol, height: 51 });
    expect(s.setBackground).toHaveBeenLastCalledWith(TITLEBAR_COLORS.light.background);
    s.call('dark');
    expect(s.setOverlay).toHaveBeenLastCalledWith({ color: TITLEBAR_COLORS.dark.bar, symbolColor: TITLEBAR_COLORS.dark.symbol, height: 51 });
  });

  it('macOS: no overlay to update, only the background', async () => {
    const s = await setup('darwin');
    s.call('dark');
    expect(s.setOverlay).not.toHaveBeenCalled();
    expect(s.setBackground).toHaveBeenCalledWith('#0F0F0F');
  });

  it('rejects invalid values and untrusted senders without touching the window', async () => {
    const s = await setup('win32');
    for (const bad of ['system', 'purple', 3, null, { theme: 'dark' }]) expect(() => s.call(bad)).toThrow('Invalid request');
    const u = await setup('win32', false);
    expect(() => u.call('dark')).toThrow('Invalid request');
    expect([...s.setOverlay.mock.calls, ...u.setOverlay.mock.calls, ...s.setBackground.mock.calls, ...u.setBackground.mock.calls]).toEqual([]);
  });
});

describe('ms:fullscreen', () => {
  it('sends a plain boolean to the page, only while the window shows the app', async () => {
    const { FULLSCREEN, sendFullscreen } = await import('../src/titlebar.ts');
    const wc = { isDestroyed: vi.fn(() => false), getURL: vi.fn(() => 'http://127.0.0.1:4317/#/'), send: vi.fn() };
    const isApp = (u: string) => u.startsWith('http://127.0.0.1:4317/');
    expect(FULLSCREEN).toBe('ms:fullscreen');
    expect(sendFullscreen(wc, true, isApp)).toBe(true);
    expect(wc.send).toHaveBeenLastCalledWith('ms:fullscreen', true);
    expect(sendFullscreen(wc, false, isApp)).toBe(true);
    expect(wc.send).toHaveBeenLastCalledWith('ms:fullscreen', false);
    wc.getURL.mockReturnValue('https://evil.example/');
    expect(sendFullscreen(wc, true, isApp)).toBe(false);
    wc.isDestroyed.mockReturnValue(true);
    wc.getURL.mockReturnValue('http://127.0.0.1:4317/#/');
    expect(sendFullscreen(wc, true, isApp)).toBe(false);
    expect(wc.send).toHaveBeenCalledTimes(2);
  });
});

describe('ms:fullscreen-now', () => {
  it('answers the current state to the app only, as a plain boolean', async () => {
    const { FULLSCREEN_NOW, registerFullscreenQuery } = await import('../src/titlebar.ts');
    const handlers: Record<string, (e: { returnValue: unknown }) => void> = {};
    let trusted = true;
    let full = true;
    registerFullscreenQuery({ on: (ch, fn) => { handlers[ch] = fn; } }, { trusted: () => trusted, isFullScreen: () => full });
    const ask = () => { const e = { returnValue: undefined as unknown }; handlers[FULLSCREEN_NOW]!(e); return e.returnValue; };
    expect(FULLSCREEN_NOW).toBe('ms:fullscreen-now');
    expect(ask()).toBe(true);
    full = false;
    expect(ask()).toBe(false);
    full = true;
    trusted = false;
    expect(ask()).toBe(false);
  });
});

describe('preload: title bar', () => {
  afterEach(() => { vi.resetModules(); vi.clearAllMocks(); });
  async function bridge() {
    const electron = await import('electron');
    await import('../src/preload.ts');
    const b = vi.mocked(electron.contextBridge.exposeInMainWorld).mock.calls.at(-1)![1] as {
      onFullscreenChange(cb: unknown): () => void; setTitleBarTheme(t: unknown): Promise<void>; isFullscreen(): boolean;
    };
    return { b, ipc: vi.mocked(electron.ipcRenderer) };
  }
  const listeners = (ipc: { on: ReturnType<typeof vi.fn> }) => ipc.on.mock.calls.filter((c) => c[0] === 'ms:fullscreen').map((c) => c[1] as (...a: unknown[]) => void);

  it('setTitleBarTheme invokes ms:titlebar-theme with the theme only', async () => {
    const { b, ipc } = await bridge();
    await b.setTitleBarTheme('dark');
    expect(ipc.invoke).toHaveBeenLastCalledWith('ms:titlebar-theme', 'dark');
  });

  it('onFullscreenChange passes a boolean (never the event), ignores non-booleans, and unsubscribes', async () => {
    const { b, ipc } = await bridge();
    const cb = vi.fn();
    const off = b.onFullscreenChange(cb);
    const mine = listeners(ipc).at(-1)!;
    mine({ sender: 'secret' }, true);
    expect(cb).toHaveBeenLastCalledWith(true);
    expect(cb.mock.calls.at(-1)).toHaveLength(1);
    mine({ sender: 'secret' }, false);
    expect(cb).toHaveBeenLastCalledWith(false);
    const n = cb.mock.calls.length;
    mine({ sender: 'secret' }, 'true');
    mine({ sender: 'secret' }, 1);
    mine({ sender: 'secret' });
    expect(cb).toHaveBeenCalledTimes(n);
    off();
    expect(ipc.removeListener).toHaveBeenCalledWith('ms:fullscreen', mine);
  });

  it('a late subscriber gets the state the main process already sent (fullscreen before the page subscribed)', async () => {
    const { b, ipc } = await bridge();
    // The preload's own listener, installed at load: it remembers the last state.
    for (const l of listeners(ipc)) l({ sender: 'secret' }, true);
    const cb = vi.fn();
    b.onFullscreenChange(cb);
    expect(cb).toHaveBeenCalledWith(true);
  });

  it('isFullscreen seeds the first frame: the state already sent, else one synchronous question (M12)', async () => {
    const { b, ipc } = await bridge();
    ipc.sendSync.mockReturnValueOnce(true);
    expect(b.isFullscreen()).toBe(true);
    expect(ipc.sendSync).toHaveBeenCalledWith('ms:fullscreen-now');
    // Remembered: no second question.
    expect(b.isFullscreen()).toBe(true);
    expect(ipc.sendSync).toHaveBeenCalledTimes(1);
    for (const l of listeners(ipc)) l({}, false);
    expect(b.isFullscreen()).toBe(false);
  });

  it('the shell preload keeps the page-facing members and drops the local-machine ones (server phase 6)', async () => {
    const { b } = await bridge();
    expect(Object.keys(b).sort()).toEqual(['importProjectFolder', 'isDesktop', 'isFullscreen', 'notify', 'notifyStatus', 'onAttentionClick', 'onFullscreenChange', 'onZoom',
      'openSavedFolder', 'platform', 'saveFiles', 'setBadge', 'setDraftsUnsaved', 'setTitleBarTheme', 'zoomWindow'].sort());
  });

  it('the folder actions pass only their fields and fail with the main process\'s own message (server phase 6)', async () => {
    const { b, ipc } = await bridge();
    const f = b as unknown as {
      saveFiles(p: unknown): Promise<unknown>; importProjectFolder(p: unknown): Promise<unknown>; openSavedFolder(p: unknown): Promise<unknown>;
    };
    ipc.invoke.mockResolvedValueOnce(null);
    await f.saveFiles({ files: [{ url: 'https://s/x', name: 'a.mp4', extra: 1 }], suggestedFolderName: 'X', more: true });
    expect(ipc.invoke).toHaveBeenLastCalledWith('ms:save-files', { files: [{ url: 'https://s/x', name: 'a.mp4' }], suggestedFolderName: 'X' });
    ipc.invoke.mockResolvedValueOnce(null);
    await f.importProjectFolder({ workspaceId: 'w', path: '/etc' });
    expect(ipc.invoke).toHaveBeenLastCalledWith('ms:import-project-folder', { workspaceId: 'w' });
    ipc.invoke.mockRejectedValueOnce(new Error("Error invoking remote method 'ms:save-files': Error: a.mp4 non è stato salvato: Il download è scaduto (download-expired)"));
    await expect(f.saveFiles({ files: [], suggestedFolderName: 'X' })).rejects.toThrow(/^a\.mp4 non è stato salvato: Il download è scaduto \(download-expired\)$/);
  });

  it('isFullscreen is false when the main process cannot answer', async () => {
    const { b, ipc } = await bridge();
    ipc.sendSync.mockImplementationOnce(() => { throw new Error('no handler'); });
    expect(b.isFullscreen()).toBe(false);
  });

  it('rejects a non-function callback', async () => {
    const { b, ipc } = await bridge();
    const before = ipc.on.mock.calls.length;
    for (const bad of ['nope', null, undefined, 1, {}]) expect(typeof b.onFullscreenChange(bad)).toBe('function');
    expect(ipc.on.mock.calls.length).toBe(before);
  });

  it('a throwing callback does not break the listener', async () => {
    const { b, ipc } = await bridge();
    b.onFullscreenChange(() => { throw new Error('page'); });
    expect(() => listeners(ipc).at(-1)!({}, true)).not.toThrow();
  });
});
