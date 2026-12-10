import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { resetSessionForTests } from '../src/platform/session.ts';
import { browserLanguages } from './setup-locale.ts';

/** Behind the platform the single-user setup, its replay and the language picker are not a member's to use. */
const WS = '11111111-2222-4333-8444-555555555555';
const meOf = (role: string, isAdmin = false) => ({
  user: { id: 'u1', email: 'ada@example.test', name: 'Ada', isAdmin, disabled: false, totpEnabled: true },
  workspaces: [{ id: WS, name: 'Acme', role, createdAt: 1, createdBy: 'u1' }], mustEnrollTotp: false, totpPending: false,
});
const settings = { schemaVersion: 1, maxConcurrentJobs: 2, expertMode: false, theme: 'system', model: null, sandboxMode: 'auto', extraAllowedDomains: [], confirmPaidProviders: true, autoApproveSandboxed: true, exportNamePattern: '{title}-{format}-v{v}', agentLiveInput: false, agentInterrupt: false };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
class FakeWebSocket { onmessage: unknown; onclose: unknown; onerror: unknown; close() {} }

function server(me: unknown, opts: { ready?: boolean } = {}) {
  const ready = opts.ready ?? true;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/auth/me') return reply(200, me);
    if (url.endsWith('/doctor')) return reply(200, [{ id: 'claude', label: 'Claude Code', ok: ready, required: true, message: ready ? 'ok' : 'Claude Code is not installed' }]);
    if (url.endsWith('/workspace')) return reply(200, { path: '/w', settings, error: null });
    if (url.endsWith('/settings/language')) return reply(200, { locale: 'en', languageSetting: 'system', systemLocale: 'en' });
    if (url.startsWith('/api/w/')) return reply(200, []);
    return reply(404, { error: 'not found' });
  }));
}
const open = (hash: string) => history.replaceState(null, '', `/w/${WS}/${hash}`);

beforeEach(() => { browserLanguages(['en-US']); resetSessionForTests(); vi.stubGlobal('WebSocket', FakeWebSocket); });
afterEach(() => { vi.unstubAllGlobals(); history.replaceState(null, '', '/'); localStorage.clear(); });

describe('platform: no single-user setup', () => {
  it('a server whose required checks fail tells a member to contact an admin, instead of the setup', async () => {
    open('#/');
    server(meOf('member'), { ready: false });
    render(<App />);
    expect(await screen.findByText("The server isn't ready yet. Contact an admin.")).toBeTruthy();
    expect(screen.queryByText('Claude Code is not installed')).toBeNull();
    expect(screen.queryByRole('button', { name: /Get started|Continue/ })).toBeNull();
  });

  it('a server admin is also shown which checks fail', async () => {
    open('#/');
    server(meOf('server-admin', true), { ready: false });
    render(<App />);
    expect(await screen.findByText("The server isn't ready yet. Contact an admin.")).toBeTruthy();
    expect(screen.getByText(/Claude Code is not installed/)).toBeTruthy();
  });

  it('the welcome route on a ready server shows the projects, not the setup', async () => {
    open('#/welcome');
    server(meOf('member'));
    render(<App />);
    await screen.findByRole('button', { name: 'Account menu' });
    expect(screen.queryByText("The server isn't ready yet. Contact an admin.")).toBeNull();
  });

  it('the account menu has no Replay setup', async () => {
    open('#/');
    server(meOf('admin'));
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Account menu' }));
    expect(screen.getByRole('button', { name: 'My account' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Replay setup' })).toBeNull();
  });
});

describe('platform: the language is the server admin\'s', () => {
  it('a workspace admin does not see the language picker; a server admin does', async () => {
    open('#/settings/general');
    server(meOf('admin'));
    const first = render(<App />);
    const general = await screen.findByRole('heading', { name: 'General' });
    expect(general).toBeTruthy();
    expect(screen.queryAllByText('Language')).toEqual([]);
    first.unmount();
    vi.unstubAllGlobals();
    vi.stubGlobal('WebSocket', FakeWebSocket);
    resetSessionForTests();
    server(meOf('server-admin', true));
    render(<App />);
    await screen.findByRole('heading', { name: 'General' });
    expect(screen.getAllByText('Language').length).toBeGreaterThan(0);
  });
});
