import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { resetSessionForTests } from '../src/platform/session.ts';
import { browserLanguages } from './setup-locale.ts';

const WS1 = '11111111-2222-4333-8444-555555555555';
const user = { id: 'u1', email: 'ada@example.test', name: 'Ada', isAdmin: false, disabled: false, totpEnabled: false };
const meOf = (role: string) => ({ user, workspaces: [{ id: WS1, name: 'Acme', role, createdAt: 1, createdBy: 'u1' }], mustEnrollTotp: false, totpPending: false });
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
class FakeWebSocket { onmessage: unknown; onclose: unknown; onerror: unknown; close() {} }
const settings = { schemaVersion: 1, maxConcurrentJobs: 2, expertMode: false, theme: 'system', model: null, sandboxMode: 'auto', extraAllowedDomains: [], confirmPaidProviders: true, autoApproveSandboxed: true, exportNamePattern: '{title}-{format}-v{v}', agentLiveInput: false, agentInterrupt: false };
const SC = `/api/w/${WS1}/service-clients`;
const client = { id: 'c1', workspaceId: WS1, name: 'Trion', keyPrefix: 'msk_ab12', webhookUrl: 'https://trion.example/hook', createdBy: 'u1', createdAt: '2026-12-01T00:00:00.000Z', lastUsedAt: null, revokedAt: null };

interface Req { method: string; url: string; body: unknown }
function server(routes: Record<string, (req: Req) => Response>) {
  const seen: Req[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req: Req = { method: init?.method ?? 'GET', url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    seen.push(req);
    const h = routes[`${req.method} ${req.url}`];
    if (h) return h(req);
    if (req.url.endsWith('/doctor')) return reply(200, [{ id: 'git', label: 'Git', ok: true, required: true, message: 'ok' }]);
    if (req.url.endsWith('/workspace')) return reply(200, { path: '/w', settings, error: null });
    if (req.url.startsWith('/api/w/')) return reply(200, []);
    return reply(404, { error: 'not found' });
  }));
  return seen;
}
const open = () => history.replaceState(null, '', `/w/${WS1}/#/settings/platforms`);
const base = (role: string, events: unknown[] = []) => ({
  'GET /api/auth/me': () => reply(200, meOf(role)),
  [`GET ${SC}`]: () => reply(200, [client]),
  [`GET ${SC}/c1/failed-events`]: () => reply(200, { events }),
});
const failedEvent = { eventId: 'e1', type: 'job.done', createdAt: '2026-12-02T00:00:00.000Z', attempts: 9, failedAt: '2026-12-03T00:00:00.000Z', lastError: 'http-500', event: {} };

beforeEach(() => { browserLanguages(['en-US']); resetSessionForTests(); vi.stubGlobal('WebSocket', FakeWebSocket); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); history.replaceState(null, '', '/'); localStorage.clear(); });

describe('platforms screen', () => {
  it('an admin sees the list; a member is denied and fetches nothing', async () => {
    open();
    server(base('admin'));
    render(<App />);
    expect(await screen.findByText('Trion')).toBeTruthy();
    expect(screen.getByText('msk_ab12')).toBeTruthy();
    cleanup(); resetSessionForTests();
    const seen = server(base('member'));
    render(<App />);
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(screen.queryByText('Trion')).toBeNull();
    expect(seen.some((r) => r.url === SC)).toBe(false);
  });

  it('creating shows the key and secret once; closing the panel hides them for good', async () => {
    open();
    const seen = server({
      ...base('admin'),
      [`POST ${SC}`]: () => reply(200, { client, key: 'msk_SECRETKEY', webhookSecret: 'whsec_SECRET' }),
    });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Name'), 'Trion');
    await userEvent.type(screen.getByLabelText('Webhook URL (optional)'), 'https://trion.example/hook');
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    const panel = await screen.findByRole('region', { name: 'Key and secret of Trion' });
    expect(within(panel).getByText("You won't see these again")).toBeTruthy();
    expect((within(panel).getByLabelText('Key') as HTMLInputElement).value).toBe('msk_SECRETKEY');
    expect((within(panel).getByLabelText('Webhook secret') as HTMLInputElement).value).toBe('whsec_SECRET');
    expect(within(panel).getByRole('button', { name: 'Copy Key' })).toBeTruthy();
    expect(seen.find((r) => r.method === 'POST')!.body).toEqual({ name: 'Trion', webhookUrl: 'https://trion.example/hook' });
    await userEvent.click(within(panel).getByRole('button', { name: 'Close' }));
    expect(screen.queryByDisplayValue('msk_SECRETKEY')).toBeNull();
    expect(document.body.textContent).not.toContain('whsec_SECRET');
    expect(JSON.stringify({ ...localStorage })).not.toMatch(/SECRET/);
  });

  it('revoke asks for confirmation first', async () => {
    open();
    const seen = server({ ...base('admin'), [`DELETE ${SC}/c1`]: () => reply(200, { ok: true }) });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke Trion' }));
    expect(seen.some((r) => r.method === 'DELETE')).toBe(false);
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(seen.some((r) => r.method === 'DELETE' && r.url === `${SC}/c1`)).toBe(true));
  });

  it('failed events show a count and their last error', async () => {
    open();
    server(base('admin', [failedEvent]));
    render(<App />);
    const toggle = await screen.findByRole('button', { name: 'Show the failed events of Trion' });
    expect(toggle.textContent).toBe('1');
    await userEvent.click(toggle);
    expect(await screen.findByText(/job\.done at .*: http-500/)).toBeTruthy();
  });
});
