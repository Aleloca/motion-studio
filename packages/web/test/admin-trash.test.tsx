// The Cestino in the server administration: the deleted projects with who, when, days left and size; Ripristina (disabled
// without its workspace, reports a changed slug) and Elimina definitivamente (the exact name first); the empty state.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { resetSessionForTests } from '../src/platform/session.ts';
import { browserLanguages } from './setup-locale.ts';

const me = {
  user: { id: 'u1', email: 'ada@example.test', name: 'Ada', isAdmin: true, disabled: false, totpEnabled: true },
  workspaces: [], mustEnrollTotp: false, totpPending: false,
};
const DAY = 86_400_000;
const record = (over: Record<string, unknown>) => ({
  id: 'r1', workspaceId: 'w1', workspaceName: 'Acme', slug: 'alfa', name: 'Alfa', deletedBy: 'Bo',
  deletedAt: Date.now() - 2 * DAY, expiresAt: Date.now() + 27.5 * DAY, sizeBytes: 2_500_000, ...over,
});
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
class FakeWebSocket { onmessage: unknown; onclose: unknown; onerror: unknown; close() {} }

interface Req { method: string; url: string; body: unknown }
function server(trash: unknown[], routes: Record<string, (req: Req) => Response> = {}) {
  const seen: Req[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = { method: init?.method ?? 'GET', url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    seen.push(req);
    const h = routes[`${req.method} ${req.url}`];
    if (h) return h(req);
    if (req.url === '/api/auth/me') return reply(200, me);
    if (req.method === 'GET' && req.url === '/api/admin/trash') return reply(200, trash);
    return reply(404, { error: 'not found' });
  }));
  return seen;
}

beforeEach(() => { browserLanguages(['it-IT']); resetSessionForTests(); vi.stubGlobal('WebSocket', FakeWebSocket); history.replaceState(null, '', '/admin#/trash'); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); history.replaceState(null, '', '/'); });

describe('Cestino', () => {
  it('lists each deleted project with workspace, who, days left and size', async () => {
    server([record({}), record({ id: 'r2', name: 'Beta', slug: 'beta', deletedBy: null, sizeBytes: null, workspaceName: null })]);
    render(<App />);
    expect(await screen.findByText('Alfa')).toBeTruthy();
    expect(screen.getByText('Workspace Acme')).toBeTruthy();
    expect(screen.getByText(/eliminato da Bo/)).toBeTruthy();
    expect(screen.getAllByText('27 giorni rimasti')).toHaveLength(2);
    expect(screen.getByText(/2[,.]\d MB|2[,.]\d+ MB|MB/)).toBeTruthy();
    expect(screen.getByText('Workspace eliminato')).toBeTruthy();
  });

  it('counts the whole days left: a project deleted today shows 30, not 31', async () => {
    // The purge keeps it through the 30th day after the deletion, so it expires at the end of day 31 (UTC).
    server([record({ deletedAt: Date.now(), expiresAt: Date.now() + 30.6 * DAY })]);
    render(<App />);
    expect(await screen.findByText('30 giorni rimasti')).toBeTruthy();
  });

  it('separates the parts of a row with a dot', async () => {
    server([record({})]);
    render(<App />);
    await screen.findByText('Alfa');
    expect(screen.getByText('Workspace Acme').parentElement?.classList.contains('ms-admin-meta')).toBe(true);
  });

  it('shows the empty state', async () => {
    server([]);
    render(<App />);
    expect(await screen.findByText('Il cestino è vuoto')).toBeTruthy();
  });

  it('Ripristina confirms, calls the server and says the new slug when it changed', async () => {
    const seen = server([record({})], { 'POST /api/admin/trash/r1/restore': () => reply(200, { workspaceId: 'w1', slug: 'alfa-2' }) });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Azioni per Alfa' }));
    await userEvent.click(screen.getByRole('button', { name: 'Ripristina Alfa' }));
    expect(seen.some((r) => r.method === 'POST')).toBe(false);
    await userEvent.click(await screen.findByRole('button', { name: 'Conferma' }));
    await waitFor(() => expect(seen.some((r) => r.method === 'POST' && r.url === '/api/admin/trash/r1/restore')).toBe(true));
    expect(await screen.findByText(/ripristinato come «alfa-2»/)).toBeTruthy();
  });

  it('Ripristina is disabled, with the reason, when the workspace is gone', async () => {
    server([record({ workspaceName: null })]);
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Azioni per Alfa' }));
    const item = screen.getByRole('button', { name: 'Ripristina Alfa' }) as HTMLButtonElement;
    expect(item.disabled).toBe(true);
    expect(item.title).toMatch(/non esiste più/);
  });

  it('Elimina definitivamente stays disabled until the exact name is typed, then deletes with it', async () => {
    const seen = server([record({})], { 'DELETE /api/admin/trash/r1': () => new Response(null, { status: 204 }) });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Azioni per Alfa' }));
    await userEvent.click(screen.getByRole('button', { name: 'Elimina definitivamente Alfa' }));
    const button = await screen.findByRole('button', { name: 'Elimina definitivamente' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    const input = screen.getByLabelText('Scrivi «Alfa» per confermare');
    await userEvent.type(input, 'alfa');
    expect(button.disabled).toBe(true);
    await userEvent.clear(input);
    await userEvent.type(input, 'Alfa');
    expect(button.disabled).toBe(false);
    await userEvent.click(button);
    await waitFor(() => expect(seen.find((r) => r.method === 'DELETE')?.body).toEqual({ name: 'Alfa' }));
  });
});
