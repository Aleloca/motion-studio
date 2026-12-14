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
const tokens = [
  { id: 't1', name: 'Claude Code (laptop)', createdAt: 1, expiresAt: 4_000_000_000_000, lastUsedAt: 1_800_000_000_000 },
  { id: 't2', name: 'Claude Code (desk)', createdAt: 2, expiresAt: 4_000_000_000_000, lastUsedAt: null },
];

beforeEach(() => { browserLanguages(['en-US']); resetSessionForTests(); vi.stubGlobal('WebSocket', FakeWebSocket); });
afterEach(() => { vi.unstubAllGlobals(); history.replaceState(null, '', '/'); localStorage.clear(); });

describe('connected computers in Account', () => {
  it('lists the tokens by name and revokes one', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input); const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (url === '/api/auth/me') return reply(200, me);
      if (method === 'GET' && url === '/api/auth/plugin-tokens') return reply(200, tokens);
      if (method === 'DELETE' && url === '/api/auth/plugin-tokens/t1') return reply(204);
      if (url.endsWith('/doctor')) return reply(200, [{ id: 'git', label: 'Git', ok: true, required: true, message: 'ok' }]);
      if (url.endsWith('/workspace')) return reply(200, { path: '/w', settings, error: null });
      return reply(200, []);
    }));
    history.replaceState(null, '', `/w/${WS}/#/account`);
    render(<App />);
    expect(await screen.findByText('Computers connected with Claude Code')).toBeTruthy();
    const laptop = (await screen.findByText('Claude Code (laptop)')).closest('li')!;
    expect(screen.getByText('Claude Code (desk)')).toBeTruthy();
    await userEvent.click(within(laptop).getByRole('button', { name: 'Revoke' }));
    await vi.waitFor(() => expect(screen.queryByText('Claude Code (laptop)')).toBeNull());
    expect(calls).toContain('DELETE /api/auth/plugin-tokens/t1');
    expect(screen.getByText('Claude Code (desk)')).toBeTruthy();
  });
});
