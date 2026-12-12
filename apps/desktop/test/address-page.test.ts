import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn(() => Promise.resolve({ ok: true })), on: vi.fn(), removeListener: vi.fn(), sendSync: vi.fn() },
}));

const dir = join(import.meta.dirname, '..', 'src', 'address-page');

describe('the address page', () => {
  it('is a static page with its own strict CSP: nothing but its own script and style, no network', () => {
    const html = readFileSync(join(dir, 'address.html'), 'utf8');
    expect(html).toContain('id="address"');
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).not.toMatch(/unsafe|https?:|connect-src '?self/);
    expect(html).toContain('src="address.js"');
    expect(html).toContain('href="address.css"');
  });
});

describe('the address page preload (ms-shell:*)', () => {
  afterEach(() => { vi.resetModules(); vi.clearAllMocks(); });
  async function bridge() {
    const electron = await import('electron');
    await import('../src/address-page/preload.ts');
    const [name, b] = vi.mocked(electron.contextBridge.exposeInMainWorld).mock.calls.at(-1)! as [string, { init(): Promise<unknown>; connect(a: unknown): Promise<unknown> }];
    return { name, b, ipc: vi.mocked(electron.ipcRenderer) };
  }

  it('exposes only init and connect, under its own name', async () => {
    const { name, b } = await bridge();
    expect(name).toBe('msShell');
    expect(Object.keys(b).sort()).toEqual(['connect', 'init']);
  });

  it('connect sends the typed address only, as a string; init asks for the page state', async () => {
    const { b, ipc } = await bridge();
    await b.connect('studio.example.com');
    expect(ipc.invoke).toHaveBeenLastCalledWith('ms-shell:connect', 'studio.example.com');
    await b.connect({ toString: () => 'x' });
    expect(ipc.invoke).toHaveBeenLastCalledWith('ms-shell:connect', '');
    await b.init();
    expect(ipc.invoke).toHaveBeenLastCalledWith('ms-shell:init');
  });
});
