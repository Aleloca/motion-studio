import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { resetSessionForTests } from '../src/platform/session.ts';
import { browserLanguages } from './setup-locale.ts';

const WS = '11111111-2222-4333-8444-555555555555';
const me = { user: { id: 'u1', email: 'ada@example.test', name: 'Ada', isAdmin: false, disabled: false, totpEnabled: true }, workspaces: [{ id: WS, name: 'Acme', role: 'admin' }], mustEnrollTotp: false, totpPending: false };
const reply = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
class FakeWebSocket { onmessage: unknown; onclose: unknown; onerror: unknown; close() {} }
const settings = { schemaVersion: 1, maxConcurrentJobs: 2, expertMode: false, theme: 'system', model: null, sandboxMode: 'auto', extraAllowedDomains: [], confirmPaidProviders: true, autoApproveSandboxed: true, exportNamePattern: '{title}-{format}-v{v}', agentLiveInput: false, agentInterrupt: false };
const connections = [
  { id: 'c1', clientName: 'Claude', clientId: 'https://claude.ai/x', createdAt: 1, lastUsedAt: 1_800_000_000_000 },
  { id: 'c2', clientName: 'Claude Code', clientId: 'https://claude.ai/y', createdAt: 2, lastUsedAt: null },
];

beforeEach(() => { browserLanguages(['it-IT']); resetSessionForTests(); vi.stubGlobal('WebSocket', FakeWebSocket); });
afterEach(() => { vi.unstubAllGlobals(); history.replaceState(null, '', '/'); localStorage.clear(); });

function open() {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input); const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    if (url === '/api/auth/me') return reply(200, me);
    if (method === 'GET' && url === '/api/auth/connections') return reply(200, connections);
    if (method === 'DELETE' && url === '/api/auth/connections/c1') return reply(204);
    if (url.endsWith('/doctor')) return reply(200, [{ id: 'git', label: 'Git', ok: true, required: true, message: 'ok' }]);
    if (url.endsWith('/workspace')) return reply(200, { path: '/w', settings, error: null });
    return reply(200, []);
  }));
  history.replaceState(null, '', `/w/${WS}/#/account`);
  render(<App />);
  return calls;
}

describe('connections in Account', () => {
  it('Account lists connections and disconnects one', async () => {
    const calls = open();
    const row = (await screen.findByText('Claude')).closest('li')!;
    expect(screen.getByText('Claude Code')).toBeTruthy();
    expect(within(row).getByText(/Ultimo uso/)).toBeTruthy();
    await userEvent.click(within(row).getByRole('button', { name: 'Disconnetti' }));
    expect(calls).not.toContain('DELETE /api/auth/connections/c1');
    await userEvent.click(await screen.findByRole('button', { name: 'Conferma' }));
    await vi.waitFor(() => expect(screen.queryByText('Claude', { selector: 'strong' })).toBeNull());
    expect(calls).toContain('DELETE /api/auth/connections/c1');
    expect(screen.getByText('Claude Code')).toBeTruthy();
  });

  it('Account shows how to connect Claude', async () => {
    open();
    await screen.findByText('Claude');
    const url = `${location.origin}/mcp`;
    expect(screen.getByText(url)).toBeTruthy();
    expect(screen.getByText(`claude mcp add --transport http motion-studio ${url}`)).toBeTruthy();
  });

  it('Account has no plugin tokens section any more (0.3.0)', async () => {
    const calls = open();
    await screen.findByText('Claude');
    expect(calls.some((c) => c.includes('plugin-tokens'))).toBe(false);
    expect(screen.queryByText('Computer collegati con Claude Code')).toBeNull();
  });
});
