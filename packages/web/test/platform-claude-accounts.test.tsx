/** Server phase 4, Task 4: the Claude accounts on the server admin screen, and read-only on a workspace's members page. */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { resetSessionForTests } from '../src/platform/session.ts';
import { browserLanguages } from './setup-locale.ts';

const WS1 = '11111111-2222-4333-8444-555555555555';
const TOKEN = 'sk-ant-oat01-secret-token-value';
const user = { id: 'u1', email: 'ada@example.test', name: 'Ada', isAdmin: false, disabled: false, totpEnabled: false };
const meOf = (role: string, isAdmin = false) => ({
  user: { ...user, isAdmin }, workspaces: [{ id: WS1, name: 'Acme', role, createdAt: 1, createdBy: 'u1' }], mustEnrollTotp: false, totpPending: false,
});
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
class FakeWebSocket { onmessage: unknown; onclose: unknown; onerror: unknown; close() {} }
const settings = { schemaVersion: 1, maxConcurrentJobs: 2, expertMode: false, theme: 'system', model: null, sandboxMode: 'auto', extraAllowedDomains: [], confirmPaidProviders: true, autoApproveSandboxed: true, exportNamePattern: '{title}-{format}-v{v}', agentLiveInput: false, agentInterrupt: false };

interface Req { method: string; url: string; body: unknown }
function server(routes: Record<string, (req: Req) => Response>) {
  const seen: Req[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = { method: init?.method ?? 'GET', url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    seen.push(req);
    const h = routes[`${req.method} ${req.url}`] ?? routes[`${req.method} ${req.url.split('?')[0]}`];
    if (h) return h(req);
    if (req.url.endsWith('/doctor')) return reply(200, [{ id: 'git', label: 'Git', ok: true, required: true, message: 'ok' }]);
    if (req.url.endsWith('/workspace')) return reply(200, { path: '/w', settings, error: null });
    if (req.url.startsWith('/api/w/')) return reply(200, []);
    return reply(404, { error: 'not found' });
  }));
  return seen;
}
const open = (hash: string) => history.replaceState(null, '', `/w/${WS1}/${hash}`);

beforeEach(() => { browserLanguages(['en-US']); resetSessionForTests(); vi.stubGlobal('WebSocket', FakeWebSocket); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); history.replaceState(null, '', '/'); localStorage.clear(); });

interface Account { id: string; label: string; kind: string; status: string; limitedUntil: number | null; lastError: string | null; lastUsedAt: number | null; running: number; workspaceIds: string[] }
const account = (over: Partial<Account>): Account => ({
  id: 'a1', label: 'Team Max', kind: 'oauth-token', status: 'active', limitedUntil: null, lastError: null, lastUsedAt: null, running: 0, workspaceIds: [], ...over,
});

/** The server admin's screen with a live list of accounts that the handlers change. */
function adminServer(accounts: Account[], extra: Record<string, (req: Req) => Response> = {}) {
  return server({
    'GET /api/auth/me': () => reply(200, meOf('server-admin', true)),
    'GET /api/admin/users': () => reply(200, [user]),
    'GET /api/admin/workspaces': () => reply(200, [{ id: WS1, name: 'Acme', createdAt: 1, createdBy: 'u1' }]),
    'GET /api/admin/settings': () => reply(200, { requireTotp: false, auditRetentionDays: 365 }),
    'GET /api/admin/whisper': () => reply(200, { program: null, models: [], install: null }),
    'GET /api/admin/storage': () => reply(200, { configured: false, endpoint: null, bucket: null, held: false, units: 0, synced: 0, pending: 0, failing: 0, failingUnits: [], oldestUnsyncedAt: null, lastSyncAt: null, lastError: null, lastBackup: null, backupError: null }),
    'GET /api/admin/claude-accounts': () => reply(200, accounts),
    ...extra,
  });
}

describe('Claude accounts, server admin', () => {
  const main = async () => within(await screen.findByRole('main'));
  const menu = async (name: string) => { await userEvent.click(await screen.findByRole('button', { name: `Actions for ${name}` })); };

  it('adds an account in a dialog (label, kind, token field type=password), sees it listed with status, assigns it to a workspace', async () => {
    open('#/admin/claude');
    const accounts: Account[] = [account({ id: 'a0', label: 'Old', status: 'limited', limitedUntil: Date.UTC(2026, 11, 11, 15, 30) }), account({ id: 'a9', label: 'Broken', status: 'error', lastError: 'token revoked' })];
    const seen = adminServer(accounts, {
      'POST /api/admin/claude-accounts': (r) => {
        const body = r.body as { label: string; kind: string };
        const created = account({ id: 'a1', label: body.label, kind: body.kind });
        accounts.push(created);
        return reply(200, created);
      },
      [`PUT /api/admin/workspaces/${WS1}/claude-accounts`]: (r) => {
        const ids = (r.body as { accountIds: string[] }).accountIds;
        for (const a of accounts) a.workspaceIds = ids.includes(a.id) ? [WS1] : [];
        return reply(200, ids.map((id) => ({ id, label: accounts.find((a) => a.id === id)!.label, status: 'active', limitedUntil: null })));
      },
    });
    render(<App />);
    const page = await main();
    expect(await page.findByText('Old')).toBeTruthy();
    // The head is the only title: no second heading inside the section.
    expect(page.getAllByRole('heading', { name: 'Claude accounts' })).toHaveLength(1);
    expect(page.getByText(/^At the limit until /)).toBeTruthy();
    expect(page.getByText('Error: token revoked')).toBeTruthy();
    // No form is always open: the token field is only in the dialog.
    expect(page.queryByLabelText('Token or API key')).toBeNull();

    await userEvent.click(page.getByRole('button', { name: 'Add account' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add account' }));
    expect(dialog.getByText((_, el) => el?.tagName === 'P' && el.textContent === 'Paste the token you get with claude setup-token, or an API key')).toBeTruthy();
    expect(dialog.getByText('claude setup-token', { selector: 'code' })).toBeTruthy();
    await userEvent.type(dialog.getByLabelText('Account name'), 'Team Max');
    await userEvent.click(dialog.getByRole('button', { name: /^Type/ }));
    await userEvent.click(await screen.findByRole('option', { name: 'API key' }));
    const token = dialog.getByLabelText('Token or API key') as HTMLInputElement;
    expect(token.type).toBe('password');
    expect(token.autocomplete).toBe('new-password');
    await userEvent.type(token, TOKEN);
    await userEvent.click(dialog.getByRole('button', { name: 'Add account' }));
    await waitFor(() => expect(seen.find((r) => r.method === 'POST')?.body).toEqual({ label: 'Team Max', kind: 'api-key', secret: TOKEN }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add account' })).toBeNull());
    expect(await page.findByText('Team Max')).toBeTruthy();
    expect(page.getByRole('status').textContent).toBe('Saved.');
    // The confirmation right under the head, above the accounts, as in every section.
    expect(page.getByRole('status').compareDocumentPosition(page.getByText('Team Max')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.body.textContent).not.toContain(TOKEN);
    expect(page.getAllByText('Active').length).toBeGreaterThan(0);
    // Opened again, the dialog starts empty.
    await userEvent.click(page.getByRole('button', { name: 'Add account' }));
    const again = within(await screen.findByRole('dialog', { name: 'Add account' }));
    expect((again.getByLabelText('Account name') as HTMLInputElement).value).toBe('');
    expect((again.getByLabelText('Token or API key') as HTMLInputElement).value).toBe('');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add account' })).toBeNull());

    const order = within(page.getByRole('region', { name: 'Accounts of each workspace' }));
    expect(order.getByText('Acme')).toBeTruthy();
    expect(order.getByText('No account')).toBeTruthy();
    await userEvent.click(order.getByRole('button', { name: /^Account to add to Acme/ }));
    await userEvent.click(await screen.findByRole('option', { name: 'Team Max' }));
    await userEvent.click(order.getByRole('button', { name: 'Add to Acme' }));
    await waitFor(() => expect(seen.find((r) => r.method === 'PUT')?.body).toEqual({ accountIds: ['a1'] }));
    expect(await order.findByRole('button', { name: 'Remove Team Max from Acme' })).toBeTruthy();
    expect(order.queryByText('No account')).toBeNull();
  });

  it('a refused token keeps the add dialog open with the server\'s reason and an empty token field', async () => {
    open('#/admin/claude');
    adminServer([], {
      'POST /api/admin/claude-accounts': () => reply(422, { code: 'claude-token-invalid', error: 'Claude did not accept this token: Failed to authenticate (401)' }),
    });
    render(<App />);
    const page = await main();
    // No account yet: the card says so.
    expect(await page.findByText('No Claude account yet: without one, the workspaces cannot use the agent.')).toBeTruthy();
    await userEvent.click(page.getByRole('button', { name: 'Add account' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add account' }));
    await userEvent.type(dialog.getByLabelText('Account name'), 'X');
    await userEvent.type(dialog.getByLabelText('Token or API key'), TOKEN);
    await userEvent.click(dialog.getByRole('button', { name: 'Add account' }));
    expect((await dialog.findByRole('alert')).textContent).toContain('Failed to authenticate (401)');
    expect(screen.getByRole('dialog', { name: 'Add account' })).toBeTruthy();
    expect((dialog.getByLabelText('Token or API key') as HTMLInputElement).value).toBe('');
    expect((dialog.getByLabelText('Account name') as HTMLInputElement).value).toBe('X');
    expect(page.queryByRole('status')).toBeNull();
  });

  it('the add dialog cannot be dismissed while its request is in flight, and the accounts are read again after a refusal', async () => {
    open('#/admin/claude');
    let answer: (r: Response) => void = () => {};
    const seen = adminServer([], { 'POST /api/admin/claude-accounts': () => new Promise<Response>((resolve) => { answer = resolve; }) as unknown as Response });
    render(<App />);
    const page = await main();
    await userEvent.click(await page.findByRole('button', { name: 'Add account' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add account' }));
    await userEvent.type(dialog.getByLabelText('Account name'), 'X');
    await userEvent.type(dialog.getByLabelText('Token or API key'), TOKEN);
    await userEvent.click(dialog.getByRole('button', { name: 'Add account' }));
    await waitFor(() => expect(seen.some((r) => r.method === 'POST')).toBe(true));
    const reads = seen.filter((r) => r.method === 'GET' && r.url === '/api/admin/claude-accounts').length;
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: 'Add account' })).toBeTruthy();
    answer(reply(422, { code: 'claude-token-invalid', error: 'Claude did not accept this token' }));
    expect((await dialog.findByRole('alert')).textContent).toContain('Claude did not accept this token');
    await waitFor(() => expect(seen.filter((r) => r.method === 'GET' && r.url === '/api/admin/claude-accounts').length).toBe(reads + 1));
  });

  it('renames an account and replaces its token in dialogs (the old one is never shown), and deletes it after a confirmation', async () => {
    open('#/admin/claude');
    const accounts: Account[] = [account({ status: 'error', lastError: 'expired' })];
    const seen = adminServer(accounts, {
      'PATCH /api/admin/claude-accounts/a1': (r) => {
        const body = r.body as { label?: string; secret?: string };
        if (body.label) accounts[0]!.label = body.label;
        if (body.secret) { accounts[0]!.status = 'active'; accounts[0]!.lastError = null; }
        return reply(200, accounts[0]);
      },
      'DELETE /api/admin/claude-accounts/a1': () => { accounts.length = 0; return reply(200, { ok: true }); },
    });
    render(<App />);
    const page = await main();
    await menu('Team Max');
    const item = await screen.findByRole('button', { name: 'Rename Team Max' });
    expect(item.textContent).toBe('Rename…');
    await userEvent.click(item);
    const renameDialog = within(await screen.findByRole('dialog', { name: 'Rename Team Max' }));
    const name = renameDialog.getByLabelText('Name of Team Max') as HTMLInputElement;
    await userEvent.clear(name);
    await userEvent.type(name, 'Team Ops');
    await userEvent.click(renameDialog.getByRole('button', { name: 'Rename Team Max' }));
    await waitFor(() => expect(seen.find((r) => r.method === 'PATCH')?.body).toEqual({ label: 'Team Ops' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Rename Team Max' })).toBeNull());
    expect(await page.findByText('Team Ops')).toBeTruthy();

    await menu('Team Ops');
    const replace = await screen.findByRole('button', { name: 'Replace the token of Team Ops' });
    expect(replace.textContent).toBe('Replace the token…');
    await userEvent.click(replace);
    const tokenDialog = within(await screen.findByRole('dialog', { name: 'Replace the token of Team Ops' }));
    const field = tokenDialog.getByLabelText('New token for Team Ops') as HTMLInputElement;
    expect(field.type).toBe('password');
    expect(field.value).toBe('');
    await userEvent.type(field, TOKEN);
    await userEvent.click(tokenDialog.getByRole('button', { name: 'Replace the token of Team Ops' }));
    await waitFor(() => expect(seen.filter((r) => r.method === 'PATCH').at(-1)?.body).toEqual({ secret: TOKEN }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Replace the token of Team Ops' })).toBeNull());
    expect(await page.findByText('Active')).toBeTruthy();
    expect(document.body.textContent).not.toContain(TOKEN);

    await menu('Team Ops');
    const del = await screen.findByRole('button', { name: 'Delete Team Ops' });
    expect(del.textContent).toBe('Delete');
    await userEvent.click(del);
    await screen.findByRole('button', { name: 'Confirm' });
    expect(seen.some((r) => r.method === 'DELETE')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(seen.some((r) => r.method === 'DELETE' && r.url === '/api/admin/claude-accounts/a1')).toBe(true));
    await waitFor(() => expect(page.queryByText('Team Ops')).toBeNull());
  });

  it('a refused replacement token keeps its dialog open with the reason and an empty field', async () => {
    open('#/admin/claude');
    adminServer([account({})], {
      'PATCH /api/admin/claude-accounts/a1': () => reply(422, { code: 'claude-token-invalid', error: 'Claude did not accept this token: expired' }),
    });
    render(<App />);
    await main();
    await menu('Team Max');
    await userEvent.click(await screen.findByRole('button', { name: 'Replace the token of Team Max' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Replace the token of Team Max' }));
    await userEvent.type(dialog.getByLabelText('New token for Team Max'), TOKEN);
    await userEvent.click(dialog.getByRole('button', { name: 'Replace the token of Team Max' }));
    expect((await dialog.findByRole('alert')).textContent).toBe('Claude did not accept this token: expired');
    expect((dialog.getByLabelText('New token for Team Max') as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('dialog', { name: 'Replace the token of Team Max' })).toBeTruthy();
  });

  it('an account row lists the workspaces that use it', async () => {
    open('#/admin/claude');
    const W2 = '22222222-2222-4333-8444-555555555555';
    adminServer([account({ id: 'a1', label: 'Team Max' }), account({ id: 'a2', label: 'Spare' })], {
      'GET /api/admin/workspaces': () => reply(200, [{ id: WS1, name: 'Farmakom', createdAt: 1, createdBy: 'u1' }, { id: W2, name: 'Wilco', createdAt: 2, createdBy: 'u1' }]),
      [`GET /api/w/${WS1}/claude-accounts`]: () => reply(200, [{ id: 'a1', label: 'Team Max', status: 'active', limitedUntil: null }]),
      [`GET /api/w/${W2}/claude-accounts`]: () => reply(200, [{ id: 'a2', label: 'Spare', status: 'active', limitedUntil: null }, { id: 'a1', label: 'Team Max', status: 'active', limitedUntil: null }]),
    });
    render(<App />);
    const page = await main();
    expect(await page.findByText('Used by: Farmakom, Wilco')).toBeTruthy();
    // «Usato da» on its own line under the pills.
    expect(page.getByText('Used by: Wilco').classList.contains('ms-admin-usedby')).toBe(true);
    // The order per workspace: Wilco's second account can move up, its first cannot.
    const order = within(page.getByRole('region', { name: 'Accounts of each workspace' }));
    expect(order.getByRole('button', { name: 'Move Team Max up in Wilco' }).textContent).toBe('Move up');
    expect(order.queryByRole('button', { name: 'Move Spare up in Wilco' })).toBeNull();
    expect(order.getByRole('button', { name: 'Remove Spare from Wilco' }).textContent).toBe('Remove');
    // A chip's name is cut with an ellipsis when long: the whole name stays in its tooltip.
    expect(within(order.getByRole('button', { name: 'Remove Spare from Wilco' }).closest('li')!).getByText('Spare').getAttribute('title')).toBe('Spare');
  });
});

describe('Claude accounts, workspace admin', () => {
  it('sees the assigned accounts read-only', async () => {
    open('#/settings/members');
    server({
      'GET /api/auth/me': () => reply(200, meOf('admin')),
      [`GET /api/w/${WS1}/members`]: () => reply(200, []),
      [`GET /api/w/${WS1}/claude-accounts`]: () => reply(200, [
        { id: 'a1', label: 'Team Max', status: 'active', limitedUntil: null },
        { id: 'a2', label: 'Backup', status: 'limited', limitedUntil: Date.UTC(2026, 11, 11, 15, 30) },
      ]),
    });
    render(<App />);
    const card = within(await screen.findByRole('region', { name: 'Claude accounts' }));
    expect(await card.findByText('Team Max')).toBeTruthy();
    expect(card.getByText('Backup')).toBeTruthy();
    expect(card.getByText('Active')).toBeTruthy();
    expect(card.getByText(/^At the limit until /)).toBeTruthy();
    expect(card.queryAllByRole('button')).toEqual([]);
    expect(card.queryAllByRole('textbox')).toEqual([]);
  });
});
