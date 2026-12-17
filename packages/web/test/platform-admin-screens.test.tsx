import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QUEUE_LIMIT_MAX } from '@motion-studio/shared';
import { App } from '../src/App.tsx';
import { nav, resetSessionForTests } from '../src/platform/session.ts';
import { browserLanguages } from './setup-locale.ts';

const WS1 = '11111111-2222-4333-8444-555555555555';
const user = { id: 'u1', email: 'ada@example.test', name: 'Ada', isAdmin: false, disabled: false, totpEnabled: false };
const meOf = (role: string, isAdmin = false, totpEnabled = false) => ({
  user: { ...user, isAdmin, totpEnabled }, workspaces: [{ id: WS1, name: 'Acme', role, createdAt: 1, createdBy: 'u1' }], mustEnrollTotp: false, totpPending: false,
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
afterEach(() => { Reflect.deleteProperty(navigator, 'clipboard'); vi.unstubAllGlobals(); history.replaceState(null, '', '/'); localStorage.clear(); });

const members = [
  { userId: 'u1', email: 'ada@example.test', name: 'Ada', role: 'admin', addedAt: 1 },
  { userId: 'u2', email: 'bo@example.test', name: 'Bo', role: 'member', addedAt: 2 },
];

describe('members', () => {
  it('invite from the members screen shows a copyable link', async () => {
    open('#/settings/members');
    const seen = server({
      'GET /api/auth/me': () => reply(200, meOf('admin')),
      [`GET /api/w/${WS1}/members`]: () => reply(200, members),
      [`POST /api/w/${WS1}/invites`]: () => reply(200, { link: 'https://ms.test/invite/tok-secret' }),
    });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Email'), 'new@example.test');
    await userEvent.click(screen.getByRole('button', { name: 'Create invitation' }));
    expect(seen.find((r) => r.url === `/api/w/${WS1}/invites`)?.body).toEqual({ email: 'new@example.test', role: 'member' });
    const link = await screen.findByLabelText('Invitation link');
    expect((link as HTMLInputElement).value).toBe('https://ms.test/invite/tok-secret');
    await userEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith('https://ms.test/invite/tok-secret');
  });

  it('server phase 4: a workspace admin lowers the queue limits; above the server\'s is refused', async () => {
    open('#/settings/members');
    const view = { agent: null, render: null, server: { agent: 4, render: 2 }, workspaceDefault: { agent: 2, render: 1 } };
    const seen = server({
      'GET /api/auth/me': () => reply(200, meOf('admin')),
      [`GET /api/w/${WS1}/members`]: () => reply(200, members),
      [`GET /api/w/${WS1}/claude-accounts`]: () => reply(200, []),
      [`GET /api/w/${WS1}/queue-limits`]: () => reply(200, view),
      [`PUT /api/w/${WS1}/queue-limits`]: (r) => reply(200, { ...view, ...(r.body as object) }),
    });
    render(<App />);
    const agent = await screen.findByLabelText('Agent runs');
    expect((agent as HTMLInputElement).placeholder).toBe('Default: 2');
    await userEvent.type(agent, '5');
    await userEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    expect((await screen.findByRole('alert')).textContent).toContain('from 1 to 16');
    expect(seen.some((r) => r.method === 'PUT')).toBe(false);
    await userEvent.clear(agent);
    await userEvent.type(agent, '1');
    await userEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() => expect(seen.find((r) => r.method === 'PUT')?.body).toEqual({ agent: 1, render: null }));
  });

  it('a wrong email is explained', async () => {
    open('#/settings/members');
    server({
      'GET /api/auth/me': () => reply(200, meOf('admin')),
      [`GET /api/w/${WS1}/members`]: () => reply(200, members),
      [`POST /api/w/${WS1}/invites`]: () => reply(400, { code: 'email-invalid', error: 'x' }),
    });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Email'), 'nope');
    await userEvent.click(screen.getByRole('button', { name: 'Create invitation' }));
    expect((await screen.findByRole('alert')).textContent).toBe('That email address is not valid.');
  });

  it('changing a role calls PUT members/:userId', async () => {
    open('#/settings/members');
    const seen = server({
      'GET /api/auth/me': () => reply(200, meOf('admin')),
      [`GET /api/w/${WS1}/members`]: () => reply(200, members),
      [`PUT /api/w/${WS1}/members/u2`]: () => reply(200, { ok: true }),
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: /Role of Bo/ }));
    await userEvent.click(await screen.findByRole('option', { name: 'Viewer' }));
    await waitFor(() => expect(seen.find((r) => r.method === 'PUT')?.body).toEqual({ role: 'viewer' }));
  });

  it('removing a member calls DELETE', async () => {
    open('#/settings/members');
    const seen = server({
      'GET /api/auth/me': () => reply(200, meOf('admin')),
      [`GET /api/w/${WS1}/members`]: () => reply(200, members),
      [`DELETE /api/w/${WS1}/members/u2`]: () => reply(200, { ok: true }),
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Remove Bo' }));
    expect(await screen.findByText('Remove Bo from this workspace?')).toBeTruthy();
    expect(seen.some((r) => r.method === 'DELETE')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(seen.some((r) => r.method === 'DELETE' && r.url === `/api/w/${WS1}/members/u2`)).toBe(true));
  });
});

describe('audit table', () => {
  const entry = (id: number, action: string) => ({ id, at: 1_700_000_000_000 + id, actorType: 'user', actorId: 'u1', actorLabel: 'Ada', workspaceId: WS1, action, target: null, details: null, ip: null, client: null, costUsd: null });

  it('says above the table that Claude\'s calls through the connector are recorded, not its chat', async () => {
    open('#/settings/audit');
    server({
      'GET /api/auth/me': () => reply(200, meOf('admin')),
      [`GET /api/w/${WS1}/members`]: () => reply(200, members),
      [`GET /api/w/${WS1}/audit`]: () => reply(200, { entries: [entry(2, 'auth.login')], nextBefore: null }),
    });
    render(<App />);
    expect(await screen.findByText('What Claude does through the connector is recorded call by call; its own chat is not seen by the server.')).toBeTruthy();
  });

  it('pages with nextBefore and the CSV link carries the filters', async () => {
    open('#/settings/audit');
    const seen = server({
      'GET /api/auth/me': () => reply(200, meOf('admin')),
      [`GET /api/w/${WS1}/members`]: () => reply(200, members),
      [`GET /api/w/${WS1}/audit`]: (req) => (req.url.includes('before=') ? reply(200, { entries: [entry(1, 'auth.logout')], nextBefore: null }) : reply(200, { entries: [entry(2, 'auth.login')], nextBefore: 2 })),
    });
    render(<App />);
    expect(await screen.findByText('auth.login')).toBeTruthy();
    await userEvent.type(screen.getByLabelText('Action'), 'auth.login');
    await userEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(seen.some((r) => r.url.includes('action=auth.login'))).toBe(true));
    await userEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('auth.logout')).toBeTruthy();
    expect(seen.at(-1)?.url).toContain('before=2');
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    const csv = screen.getByRole('link', { name: 'Export CSV' }).getAttribute('href')!;
    expect(csv.startsWith(`/api/w/${WS1}/audit.csv?`)).toBe(true);
    expect(csv).toContain('action=auth.login');
    expect(csv).not.toContain('before=');
  });
});

describe('menu', () => {
  const openMenu = async () => { await userEvent.click(await screen.findByRole('button', { name: 'Account menu' })); };

  it('the Admin entry is hidden for non-admins, Members and Audit for members', async () => {
    open('#/');
    server({ 'GET /api/auth/me': () => reply(200, meOf('member')) });
    render(<App />);
    await openMenu();
    expect(screen.getByRole('button', { name: 'My account' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Administration' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Members' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Audit log' })).toBeNull();
  });

  it('a workspace admin sees Members and Audit, a server admin also Administration', async () => {
    open('#/');
    server({ 'GET /api/auth/me': () => reply(200, meOf('admin', true)) });
    render(<App />);
    await openMenu();
    expect(screen.getByRole('button', { name: 'Members' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Audit log' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Administration' })).toBeTruthy();
  });
});

describe('account', () => {
  it('saves the name and changes the password', async () => {
    open('#/account');
    const seen = server({
      'GET /api/auth/me': () => reply(200, meOf('member')),
      'PUT /api/account/profile': () => reply(200, { ok: true }),
      'PUT /api/account/password': () => reply(200, { ok: true }),
    });
    render(<App />);
    const name = await screen.findByLabelText('Name');
    await userEvent.clear(name);
    await userEvent.type(name, 'Ada L');
    await userEvent.click(screen.getByRole('button', { name: 'Save name' }));
    await waitFor(() => expect(seen.find((r) => r.url === '/api/account/profile')?.body).toEqual({ name: 'Ada L' }));
    await userEvent.type(screen.getByLabelText('Current password'), 'old-password-1');
    await userEvent.type(screen.getByLabelText('New password'), 'new-password-22');
    await userEvent.click(screen.getByRole('button', { name: 'Change password' }));
    await waitFor(() => expect(seen.find((r) => r.url === '/api/account/password')?.body).toEqual({ current: 'old-password-1', next: 'new-password-22' }));
  });

  it('enables 2FA with a QR and a code', async () => {
    open('#/account');
    const seen = server({
      'GET /api/auth/me': () => reply(200, meOf('member')),
      'POST /api/account/totp/begin': () => reply(200, { secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://totp/Motion%20Studio:ada?secret=JBSWY3DPEHPK3PXP' }),
      'POST /api/account/totp/confirm': () => reply(200, { ok: true }),
    });
    render(<App />);
    // The current password first: the setup starts only with it.
    await userEvent.type(await screen.findByLabelText('Password', { selector: 'input' }), 'my-password-1');
    await userEvent.click(screen.getByRole('button', { name: 'Turn on two-step verification' }));
    expect(await screen.findByRole('img', { name: /QR code/ })).toBeTruthy();
    expect(seen.find((r) => r.url === '/api/account/totp/begin')?.body).toEqual({ password: 'my-password-1' });
    await userEvent.type(screen.getByLabelText('Code'), '123456');
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(seen.find((r) => r.url === '/api/account/totp/confirm')?.body).toEqual({ code: '123456' }));
  });

  it('turning on 2FA with a wrong password says so and shows no QR', async () => {
    open('#/account');
    server({
      'GET /api/auth/me': () => reply(200, meOf('member')),
      'POST /api/account/totp/begin': () => reply(401, { code: 'bad-credentials', error: 'x' }),
    });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Password', { selector: 'input' }), 'wrong-password');
    await userEvent.click(screen.getByRole('button', { name: 'Turn on two-step verification' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The current password is wrong.');
    expect(screen.queryByRole('img', { name: /QR code/ })).toBeNull();
  });

  it('disabling 2FA is refused when the server requires it', async () => {
    open('#/account');
    server({
      'GET /api/auth/me': () => reply(200, meOf('member', false, true)),
      'POST /api/account/totp/disable': () => reply(403, { code: '2fa-required', error: 'x' }),
    });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Password', { selector: 'input' }), 'pw-pw-pw-pw');
    await userEvent.type(screen.getByLabelText('Code'), '123456');
    await userEvent.click(screen.getByRole('button', { name: 'Turn off two-step verification' }));
    expect((await screen.findByRole('alert')).textContent).toBe('This server requires two-step verification for everyone: you cannot turn it off.');
  });
});

describe('access', () => {
  it.each(['#/admin', '#/admin/audit'])('%s shows one message and fetches nothing for a non-admin', async (hash) => {
    open(hash);
    const seen = server({ 'GET /api/auth/me': () => reply(200, meOf('member')) });
    render(<App />);
    expect((await screen.findAllByText("You don't have access to this page.")).length).toBeGreaterThan(0);
    expect(seen.filter((r) => r.url.startsWith('/api/admin'))).toEqual([]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['#/settings/members', '#/settings/audit'])('%s is denied to a plain member without fetching', async (hash) => {
    open(hash);
    const seen = server({ 'GET /api/auth/me': () => reply(200, meOf('viewer')) });
    render(<App />);
    expect((await screen.findAllByText("You don't have access to this page.")).length).toBeGreaterThan(0);
    expect(seen.filter((r) => /\/(members|audit)/.test(r.url))).toEqual([]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('turning on 2FA that is already on refreshes the session', async () => {
    open('#/account');
    let on = false;
    server({
      'GET /api/auth/me': () => reply(200, meOf('member', false, on)),
      'POST /api/account/totp/begin': () => { on = true; return reply(409, { code: 'totp-already-enabled', error: 'x' }); },
    });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Password', { selector: 'input' }), 'my-password-1');
    await userEvent.click(screen.getByRole('button', { name: 'Turn on two-step verification' }));
    expect(await screen.findByRole('button', { name: 'Turn off two-step verification' })).toBeTruthy();
  });

  it('revoking server admin asks first', async () => {
    open('#/admin');
    const seen = server({
      'GET /api/auth/me': () => reply(200, meOf('server-admin', true)),
      'GET /api/admin/users': () => reply(200, [{ ...user, id: 'u1', isAdmin: true }, { id: 'u3', email: 'cy@example.test', name: 'Cy', isAdmin: true, disabled: false, totpEnabled: false }]),
      'GET /api/admin/workspaces': () => reply(200, []),
      'GET /api/admin/settings': () => reply(200, { requireTotp: false, auditRetentionDays: 365 }),
      'PUT /api/admin/users/u3': () => reply(200, {}),
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Actions for Cy' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Remove Cy as server admin' }));
    expect(seen.some((r) => r.method === 'PUT')).toBe(false);
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(seen.find((r) => r.method === 'PUT')?.body).toEqual({ isAdmin: false }));
  });
});

describe('admin', () => {
  const users = [
    { ...user, id: 'u1' },
    { id: 'u3', email: 'cy@example.test', name: 'Cy', isAdmin: false, disabled: false, totpEnabled: true },
  ];
  const storageOf = (over: Record<string, unknown> = {}) => ({
    configured: true, endpoint: 'https://s3.example.test', bucket: 'ms-bucket', held: false, units: 4, synced: 4, pending: 0, failing: 0, failingUnits: [],
    oldestUnsyncedAt: null, lastSyncAt: Date.UTC(2026, 11, 10, 9, 30), lastError: null, lastBackup: { at: Date.UTC(2026, 11, 10, 9, 0), size: 2048 }, backupError: null, ...over,
  });
  const adminServer = (extra: Record<string, (req: Req) => Response> = {}) => server({
    'GET /api/auth/me': () => reply(200, meOf('server-admin', true)),
    'GET /api/admin/users': () => reply(200, users),
    'GET /api/admin/workspaces': () => reply(200, [{ id: WS1, name: 'Acme', createdAt: 1, createdBy: 'u1' }]),
    'GET /api/admin/settings': () => reply(200, { requireTotp: false, auditRetentionDays: 365 }),
    'GET /api/admin/whisper': () => reply(200, { program: null, models: [], install: null }),
    'GET /api/admin/claude-accounts': () => reply(200, []),
    'GET /api/admin/storage': () => reply(200, storageOf()),
    'GET /api/admin/agents': () => reply(200, { claudeVersion: '2.1.301', isolation: { available: true, reason: 'Available' } }),
    'GET /api/admin/queue-limits': () => reply(200, { server: { agent: 4, render: 2 }, workspaceDefault: { agent: 2, render: 1 } }),
    ...extra,
  });

  it('the nav lists the seven sections, the open one marked as the current page, and the audit log at the bottom', async () => {
    open('#/admin/queue');
    adminServer();
    render(<App />);
    const nav = within(await screen.findByRole('navigation', { name: 'Administration' }));
    const items = nav.getAllByRole('button').map((b) => b.textContent);
    expect(items).toEqual(['Users', 'Workspaces', 'Claude accounts', 'Queue', 'Security', 'Server status', 'Trash']);
    expect(nav.getByRole('button', { name: 'Queue' }).getAttribute('aria-current')).toBe('page');
    expect(nav.getByRole('button', { name: 'Users' }).getAttribute('aria-current')).toBeNull();
    expect(nav.getByRole('link', { name: 'Audit log' }).getAttribute('href')).toBe('#/admin/audit');
    expect(await screen.findByRole('heading', { level: 1, name: 'Queue' })).toBeTruthy();
    await userEvent.click(nav.getByRole('button', { name: 'Security' }));
    expect(location.hash).toBe('#/admin/security');
    expect(await screen.findByRole('heading', { level: 1, name: 'Security' })).toBeTruthy();
  });

  /** The Server status entry of the nav and its dot. */
  const serverEntry = async () => within(await screen.findByRole('navigation', { name: 'Administration' })).getByRole('button', { name: /^Server status/ });

  it('the Server status entry has a green dot when all is well, and no hidden warning', async () => {
    open('#/admin/users');
    adminServer();
    render(<App />);
    await waitFor(async () => expect((await serverEntry()).querySelector('.ms-set-dot')!.className).toBe('ms-set-dot'));
    expect((await serverEntry()).textContent).toBe('Server status');
  });

  it.each([
    ['isolation is off', { 'GET /api/admin/agents': () => reply(200, { claudeVersion: null, isolation: { available: false, reason: 'no bubblewrap' } }) }],
    ['storage is not configured', { 'GET /api/admin/storage': () => reply(200, storageOf({ configured: false, endpoint: null, bucket: null })) }],
    ['storage is held', { 'GET /api/admin/storage': () => reply(200, storageOf({ held: true })) }],
    ['units are failing', { 'GET /api/admin/storage': () => reply(200, storageOf({ failing: 1 })) }],
    ['the status cannot be read', { 'GET /api/admin/storage': () => reply(500, { error: 'boom' }) }],
  ])('the Server status dot is amber, with a hidden "needs attention" for screen readers, when %s', async (_, routes) => {
    open('#/admin/users');
    adminServer(routes);
    render(<App />);
    await waitFor(async () => expect((await serverEntry()).querySelector('.ms-set-dot')!.classList.contains('ms-warn')).toBe(true));
    expect((await serverEntry()).querySelector('.ms-set-dot')!.classList.contains('ms-busy')).toBe(false);
    expect((await serverEntry()).textContent).toBe('Server status — needs attention');
  });

  it('the nav dot follows the Server section: a refresh that finds the bucket held turns it amber', async () => {
    open('#/admin/server');
    let held = false;
    adminServer({
      'GET /api/admin/storage': () => reply(200, storageOf({ held })),
      'POST /api/admin/storage/backup': () => { held = true; return reply(200, { at: 1, size: 1 }); },
    });
    render(<App />);
    await waitFor(async () => expect((await serverEntry()).querySelector('.ms-set-dot')!.className).toBe('ms-set-dot'));
    const card = within(await screen.findByRole('region', { name: 'Storage and backups' }));
    await userEvent.click(await card.findByRole('button', { name: 'Back up now' }));
    await waitFor(async () => expect((await serverEntry()).querySelector('.ms-set-dot')!.classList.contains('ms-warn')).toBe(true));
  });

  it('server phase 4: saves the queue limits of the server and of the workspaces', async () => {
    open('#/admin/queue');
    const seen = adminServer({ 'PUT /api/admin/queue-limits': (r) => reply(200, r.body) });
    render(<App />);
    const server = within(await screen.findByRole('region', { name: 'On the whole server' }));
    expect(within(screen.getByRole('region', { name: 'In each workspace (unless it sets its own)' })).getByText('Agent runs')).toBeTruthy();
    await userEvent.click(await server.findByRole('button', { name: 'More agent runs across the server' }));
    await userEvent.click(server.getByRole('button', { name: 'More agent runs across the server' }));
    expect(server.getByText('6')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() => expect(seen.find((r) => r.method === 'PUT' && r.url === '/api/admin/queue-limits')?.body)
      .toEqual({ server: { agent: 6, render: 2 }, workspaceDefault: { agent: 2, render: 1 } }));
    expect((await screen.findByText('Saved.')).getAttribute('role')).toBe('status');
    expect((screen.getByRole('button', { name: 'Save limits' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("the queue's + button stops at QUEUE_LIMIT_MAX and Salva is off until a change", async () => {
    open('#/admin/queue');
    const seen = adminServer({ 'GET /api/admin/queue-limits': () => reply(200, { server: { agent: QUEUE_LIMIT_MAX - 1, render: 2 }, workspaceDefault: { agent: 1, render: 1 } }) });
    render(<App />);
    const server = within(await screen.findByRole('region', { name: 'On the whole server' }));
    const save = () => screen.getByRole('button', { name: 'Save limits' }) as HTMLButtonElement;
    const more = await server.findByRole('button', { name: 'More agent runs across the server' }) as HTMLButtonElement;
    expect(save().disabled).toBe(true);
    await userEvent.click(more);
    expect(server.getByText(String(QUEUE_LIMIT_MAX))).toBeTruthy();
    expect(more.disabled).toBe(true);
    expect(save().disabled).toBe(false);
    await userEvent.click(server.getByRole('button', { name: 'Fewer agent runs across the server' }));
    expect(save().disabled).toBe(true);
    // The lower bound: a workspace default of 1 cannot go below.
    const def = within(screen.getByRole('region', { name: 'In each workspace (unless it sets its own)' }));
    expect((def.getByRole('button', { name: 'Fewer agent runs in every workspace' }) as HTMLButtonElement).disabled).toBe(true);
    // The default above the server's is refused when saving, as before.
    await userEvent.click(server.getByRole('button', { name: 'Fewer renders across the server' }));
    await userEvent.click(def.getByRole('button', { name: 'More renders in every workspace' }));
    await userEvent.click(def.getByRole('button', { name: 'More renders in every workspace' }));
    await userEvent.click(save());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe("The workspaces' default cannot be above the server's limit.");
    // Under the head, above the cards, as in every section.
    expect(alert.compareDocumentPosition(server.getByText('Agent runs')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(seen.some((r) => r.method === 'PUT')).toBe(false);
  });

  it('require-2FA toggle saves', async () => {
    open('#/admin/security');
    const seen = adminServer({ 'PUT /api/admin/settings': (r) => reply(200, r.body) });
    render(<App />);
    await userEvent.click(await screen.findByRole('switch', { name: 'Require two-step verification for everyone' }));
    await waitFor(() => expect(seen.find((r) => r.method === 'PUT' && r.url === '/api/admin/settings')?.body).toEqual({ requireTotp: true, auditRetentionDays: 365 }));
    expect((await screen.findByText('Saved.')).getAttribute('role')).toBe('status');
  });

  it('saves the audit retention', async () => {
    open('#/admin/security');
    const seen = adminServer({ 'PUT /api/admin/settings': (r) => reply(200, r.body) });
    render(<App />);
    const days = await screen.findByLabelText('Keep the audit log for (days)');
    expect(screen.getByText('Keep the audit log for')).toBeTruthy();
    expect(screen.getByText('days')).toBeTruthy();
    await userEvent.clear(days);
    await userEvent.type(days, '20');
    const save = screen.getByRole('button', { name: 'Save retention' });
    expect(save.textContent).toBe('Save');
    await userEvent.click(save);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Enter a number of days between 30 and 36500.');
    // Under the head, above the card, as in every section.
    expect(alert.compareDocumentPosition(days) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await userEvent.clear(days);
    await userEvent.type(days, '90{Enter}');
    await waitFor(() => expect(seen.find((r) => r.method === 'PUT')?.body).toEqual({ requireTotp: false, auditRetentionDays: 90 }));
    expect((await screen.findByText('Saved.')).getAttribute('role')).toBe('status');
    // Typing again takes the confirmation away.
    await userEvent.type(days, '0');
    expect(screen.queryByText('Saved.')).toBeNull();
  });

  it('shows the Whisper block: the program, the models, install and (confirmed) remove', async () => {
    open('#/admin/server');
    let installed = false;
    const view = () => ({
      program: { path: '/usr/local/bin/whisper-cli', version: '1.7.2' },
      models: [{ id: 'small', sizeBytes: 487_601_967, installed }, { id: 'large-v3-turbo', sizeBytes: 1_624_555_275, installed: false }],
      install: null,
    });
    const seen = adminServer({
      'GET /api/admin/whisper': () => reply(200, view()),
      'POST /api/admin/whisper/models/small': () => { installed = true; return reply(202, { ...view(), install: { model: 'small', state: 'running', bytes: 1, total: 2 } }); },
      'DELETE /api/admin/whisper/models/small': () => { installed = false; return reply(200, view()); },
    });
    render(<App />);
    const block = within(await screen.findByRole('region', { name: 'Transcription' }));
    expect(await block.findByText('/usr/local/bin/whisper-cli (1.7.2)')).toBeTruthy();
    expect(block.getByText('Whisper program')).toBeTruthy();
    expect(block.getByText('Small')).toBeTruthy();
    expect(block.getByText('Large v3 Turbo')).toBeTruthy();
    expect(block.getAllByText('Not installed')).toHaveLength(2);
    expect(block.getByRole('button', { name: 'Install Small' }).textContent).toBe('Install');
    await userEvent.click(block.getByRole('button', { name: 'Install Small' }));
    // A block inside block containers only: no <span> around the bar.
    expect((await block.findByRole('progressbar')).closest('span')).toBeNull();
    await waitFor(() => expect(seen.some((r) => r.method === 'POST' && r.url === '/api/admin/whisper/models/small')).toBe(true));
    await userEvent.click(await block.findByRole('button', { name: 'Remove Small' }));
    await screen.findByRole('button', { name: 'Confirm' });
    expect(seen.some((r) => r.method === 'DELETE')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(seen.some((r) => r.method === 'DELETE' && r.url === '/api/admin/whisper/models/small')).toBe(true));
  });

  it('agents card: the Claude Code version and isolation on; isolation off is a red notice with the reason', async () => {
    open('#/admin/server');
    adminServer();
    const { unmount } = render(<App />);
    const card = within(await screen.findByRole('region', { name: 'Agents' }));
    expect(await card.findByText('2.1.301')).toBeTruthy();
    expect(card.getByText('Claude Code version')).toBeTruthy();
    expect(card.getByText('Isolation')).toBeTruthy();
    expect(card.getByText('Active')).toBeTruthy();
    expect(card.getByRole('status').textContent).toBe('Isolation active: every agent run is kept away from the server data and from the other projects.');
    expect(card.queryByRole('alert')).toBeNull();
    unmount();
    adminServer({ 'GET /api/admin/agents': () => reply(200, { claudeVersion: null, isolation: { available: false, reason: 'bubblewrap and socat are missing' } }) });
    render(<App />);
    const off = within(await screen.findByRole('region', { name: 'Agents' }));
    expect((await off.findByRole('alert')).textContent).toBe('Isolation not available: agents do not start. Reason: bubblewrap and socat are missing');
    expect(off.getByText('Claude Code was not found on the server.')).toBeTruthy();
    expect(off.getByText('Not available')).toBeTruthy();
  });

  it('storage card, off: a red notice that files stay on the server disk', async () => {
    open('#/admin/server');
    adminServer({ 'GET /api/admin/storage': () => reply(200, storageOf({ configured: false, endpoint: null, bucket: null, units: 0, synced: 0, lastSyncAt: null, lastBackup: null })) });
    render(<App />);
    const card = within(await screen.findByRole('region', { name: 'Storage and backups' }));
    expect((await card.findByRole('alert')).textContent).toBe("S3 is not configured: files stay only on the server's disk");
    expect(card.queryByRole('button', { name: 'Back up now' })).toBeNull();
  });

  it('storage card, ok: endpoint, bucket, counts, last sync and last backup; the button backs up and refreshes', async () => {
    open('#/admin/server');
    let backups = 0;
    const seen = adminServer({
      'GET /api/admin/storage': () => reply(200, storageOf(backups ? { lastBackup: { at: Date.UTC(2026, 11, 10, 11, 0), size: 4096 } } : {})),
      'POST /api/admin/storage/backup': () => { backups += 1; return reply(200, { at: Date.UTC(2026, 11, 10, 11, 0), size: 4096 }); },
    });
    render(<App />);
    const card = within(await screen.findByRole('region', { name: 'Storage and backups' }));
    expect(await card.findByText('https://s3.example.test')).toBeTruthy();
    for (const title of ['Endpoint', 'Bucket', 'Units', 'Last sync', 'Last backup']) expect(card.getByText(title)).toBeTruthy();
    expect(card.getByText('ms-bucket')).toBeTruthy();
    expect(card.getByText('4 in sync · 0 pending · 0 in error')).toBeTruthy();
    expect(card.getByText(/ \(2 KB\)$/)).toBeTruthy();
    expect(card.queryByRole('alert')).toBeNull();
    const gets = () => seen.filter((r) => r.method === 'GET' && r.url === '/api/admin/storage').length;
    const before = gets();
    await userEvent.click(card.getByRole('button', { name: 'Back up now' }));
    await waitFor(() => expect(seen.some((r) => r.method === 'POST' && r.url === '/api/admin/storage/backup')).toBe(true));
    await waitFor(() => expect(gets()).toBe(before + 1));
    expect(await card.findByText(/ \(4\.1 KB\)$/)).toBeTruthy();
    expect(card.getByRole('status').textContent).toBe('The backup is in the bucket.');
  });

  it('storage card, failing: lists the units with a localized reason (diverged: manual intervention), the raw message as detail', async () => {
    open('#/admin/server');
    adminServer({
      'GET /api/admin/storage': () => reply(200, storageOf({
        failing: 2, synced: 2, lastError: 'workspaces/x/projects/acme: diverged: the copy in the bucket changed',
        failingUnits: [
          { unit: 'Acme / spring', code: 'diverged', message: 'diverged: the copy in the bucket changed', since: Date.UTC(2026, 11, 10, 9, 40) },
          { unit: 'Acme / summer', code: 'unreachable', message: 'unreachable: connect ETIMEDOUT', since: Date.UTC(2026, 11, 10, 9, 10) },
        ],
        oldestUnsyncedAt: Date.now() - 30 * 60_000, pending: 1,
      })),
    });
    render(<App />);
    const card = within(await screen.findByRole('region', { name: 'Storage and backups' }));
    expect(await card.findByText(/Acme \/ spring/)).toBeTruthy();
    expect(card.getByText(/The copy of this project in the bucket differs from the one on the server: it is not overwritten\. A manual intervention is needed\./)).toBeTruthy();
    expect(card.getByText(/The bucket cannot be reached\. It is retried automatically\./)).toBeTruthy();
    expect(card.getByText('Detail: unreachable: connect ETIMEDOUT')).toBeTruthy();
    expect(card.getByText(/Last error: workspaces\/x\/projects\/acme/)).toBeTruthy();
    expect(card.getByText('2 in sync · 1 pending · 2 in error')).toBeTruthy();
    expect(within(card.getByRole('list', { name: 'Units that do not sync' })).getAllByRole('listitem')).toHaveLength(2);
    // Pending for more than 10 minutes: the amber notice.
    expect(card.getByRole('status').textContent).toMatch(/Some changes have not reached the bucket since /);
    expect(card.queryByRole('button', { name: /resolve/i })).toBeNull();
  });

  it('storage card, held: a red notice that nothing is saved; the backup button is off', async () => {
    open('#/admin/server');
    adminServer({ 'GET /api/admin/storage': () => reply(200, storageOf({ held: true, failing: 1, lastError: 'the bucket could not be checked: unreachable' })) });
    render(<App />);
    const card = within(await screen.findByRole('region', { name: 'Storage and backups' }));
    expect((await card.findByRole('alert')).textContent).toBe('The bucket has not been verified: nothing is saved until it is reachable again.');
    expect(card.getByText(/Last error: the bucket could not be checked/)).toBeTruthy();
    expect((card.getByRole('button', { name: 'Back up now' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('storage card: a backup the server refuses says why, in the language of the page', async () => {
    open('#/admin/server');
    browserLanguages(['it-IT']);
    adminServer({ 'POST /api/admin/storage/backup': () => reply(409, { code: 'storage-held', error: 'x' }) });
    render(<App />);
    const card = within(await screen.findByRole('region', { name: 'Archivio e backup' }));
    await userEvent.click(await card.findByRole('button', { name: 'Fai un backup ora' }));
    expect((await card.findByRole('alert')).textContent).toBe('Il bucket non è stato verificato: nulla viene salvato finché non torna raggiungibile.');
  });

  it('says so when no Whisper program is found', async () => {
    open('#/admin/server');
    adminServer({ 'GET /api/admin/whisper': () => reply(200, { program: null, models: [], install: null }) });
    render(<App />);
    const block = within(await screen.findByRole('region', { name: 'Transcription' }));
    expect(await block.findByText('No Whisper program was found on the server.')).toBeTruthy();
  });

  it('disables a user, resets 2FA, and refuses on yourself', async () => {
    open('#/admin/users');
    const seen = adminServer({
      'PUT /api/admin/users/u3': () => reply(200, { ...users[1], disabled: true }),
      'POST /api/admin/users/u3/reset-totp': () => reply(200, { ok: true }),
      'PUT /api/admin/users/u1': () => reply(403, { code: 'self-change', error: 'x' }),
    });
    render(<App />);
    const confirm = async () => userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    const menu = async (name: string) => {
      const trigger = await screen.findByRole('button', { name: `Actions for ${name}` });
      await userEvent.click(trigger);
      return trigger;
    };
    // Each user is a row: the name, the email and the pills; Cy has 2FA on, Ada does not.
    expect(await screen.findByText('cy@example.test')).toBeTruthy();
    expect(screen.getAllByText('2FA')).toHaveLength(1);
    expect(screen.queryByRole('heading', { level: 2 })).toBeNull();
    // Esc closes the menu and gives the focus back to its button.
    const cy = await menu('Cy');
    // Short labels in the menu; the accessible names say whom they act on.
    expect(screen.getByRole('button', { name: 'Disable Cy' }).textContent).toBe('Disable');
    expect(screen.getByRole('button', { name: 'Make Cy a server admin' }).textContent).toBe('Make admin');
    expect(screen.getByRole('button', { name: 'Reset 2FA of Cy' }).textContent).toBe('Reset 2FA');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Disable Cy' })).toBeNull());
    expect(document.activeElement).toBe(cy);
    // Ada has no 2FA: no reset in her menu.
    await menu('Ada');
    expect(screen.queryByRole('button', { name: 'Reset 2FA of Ada' })).toBeNull();
    await userEvent.keyboard('{Escape}');
    await menu('Cy');
    await userEvent.click(screen.getByRole('button', { name: 'Disable Cy' }));
    await screen.findByRole('button', { name: 'Confirm' });
    expect(seen.some((r) => r.method === 'PUT')).toBe(false);
    await confirm();
    await waitFor(() => expect(seen.find((r) => r.url === '/api/admin/users/u3')?.body).toEqual({ disabled: true }));
    await menu('Cy');
    await userEvent.click(screen.getByRole('button', { name: 'Reset 2FA of Cy' }));
    await screen.findByRole('button', { name: 'Confirm' });
    expect(seen.some((r) => r.url.endsWith('/reset-totp'))).toBe(false);
    await confirm();
    await waitFor(() => expect(seen.some((r) => r.url === '/api/admin/users/u3/reset-totp')).toBe(true));
    await menu('Ada');
    await userEvent.click(await screen.findByRole('button', { name: 'Disable Ada' }));
    await confirm();
    expect((await screen.findByRole('alert')).textContent).toBe('You cannot change your own account here.');
  });

  it('invites a user and creates and renames a workspace', async () => {
    open('#/admin/users');
    const seen = adminServer({
      'POST /api/admin/invites': () => reply(200, { link: 'https://ms.test/invite/abc' }),
      'POST /api/admin/workspaces': () => reply(200, { id: 'w2', name: 'Globex', createdAt: 2, createdBy: 'u1' }),
      [`PUT /api/admin/workspaces/${WS1}`]: () => reply(200, { id: WS1, name: 'Acme 2', createdAt: 1, createdBy: 'u1' }),
    });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Invite' }));
    const invite = within(await screen.findByRole('dialog', { name: 'Invite a user' }));
    await userEvent.type(invite.getByLabelText('Email'), 'dee@example.test');
    await userEvent.click(invite.getByRole('button', { name: 'Create invitation' }));
    expect(((await invite.findByLabelText('Invitation link')) as HTMLInputElement).value).toBe('https://ms.test/invite/abc');
    expect(seen.find((r) => r.url === '/api/admin/invites')?.body).toEqual({ email: 'dee@example.test' });
    await userEvent.click(invite.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Invite a user' })).toBeNull());
    await userEvent.click(within(screen.getByRole('navigation', { name: 'Administration' })).getByRole('button', { name: 'Workspaces' }));
    // Each workspace is a row with its members link.
    expect((await screen.findByRole('button', { name: 'Members of Acme' })).textContent).toBe('Open members');
    await userEvent.click(screen.getByRole('button', { name: 'New workspace' }));
    const create = within(await screen.findByRole('dialog', { name: 'New workspace' }));
    await userEvent.type(create.getByLabelText('New workspace name'), 'Globex');
    await userEvent.click(create.getByRole('button', { name: 'Create workspace' }));
    await waitFor(() => expect(seen.find((r) => r.method === 'POST' && r.url === '/api/admin/workspaces')?.body).toEqual({ name: 'Globex' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New workspace' })).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Actions for Acme' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Rename Acme…' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Rename Acme' }));
    const rename = dialog.getByLabelText('Name of Acme');
    await userEvent.clear(rename);
    await userEvent.type(rename, 'Acme 2');
    expect(dialog.getByRole('button', { name: 'Rename Acme' }).textContent).toBe('Save');
    await userEvent.click(dialog.getByRole('button', { name: 'Rename Acme' }));
    await waitFor(() => expect(seen.find((r) => r.method === 'PUT' && r.url === `/api/admin/workspaces/${WS1}`)?.body).toEqual({ name: 'Acme 2' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Rename Acme' })).toBeNull());
  });

  it('a refused new workspace is explained in its dialog, which stays open, and the session is not asked again', async () => {
    open('#/admin/workspaces');
    const seen = adminServer({ 'POST /api/admin/workspaces': () => reply(400, { code: 'name-invalid', error: 'x' }) });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'New workspace' }));
    const create = within(await screen.findByRole('dialog', { name: 'New workspace' }));
    await userEvent.type(create.getByLabelText('New workspace name'), 'Globex');
    const sessions = seen.filter((r) => r.url === '/api/auth/me').length;
    await userEvent.click(create.getByRole('button', { name: 'Create workspace' }));
    expect((await create.findByRole('alert')).textContent).not.toBe('');
    expect(screen.getByRole('dialog', { name: 'New workspace' })).toBeTruthy();
    expect((create.getByLabelText('New workspace name') as HTMLInputElement).value).toBe('Globex');
    expect(seen.filter((r) => r.url === '/api/auth/me').length).toBe(sessions);
    expect(seen.filter((r) => r.method === 'GET' && r.url === '/api/admin/workspaces').length).toBe(1);
  });

  it('a row\'s "⋯" button says it opens a menu', async () => {
    open('#/admin/workspaces');
    adminServer();
    render(<App />);
    const more = await screen.findByRole('button', { name: 'Actions for Acme' });
    expect(more.getAttribute('aria-haspopup')).toBe('dialog');
    // The text colour and a 16 px glyph, so it reads in light and dark.
    expect(more.classList.contains('ms-admin-more')).toBe(true);
    expect(more.querySelector('svg')!.getAttribute('width')).toBe('16');
    expect(more.querySelector('svg')!.getAttribute('stroke-width')).toBe('2.2');
  });

  it('a row with a title only is a centred ("bare") row; a row with a subtitle is not', async () => {
    open('#/admin/workspaces');
    adminServer();
    render(<App />);
    const acme = (await screen.findByRole('button', { name: 'Actions for Acme' })).closest('.ms-set-row')!;
    expect(acme.classList.contains('ms-set-row-bare')).toBe(true);
    await userEvent.click(within(screen.getByRole('navigation', { name: 'Administration' })).getByRole('button', { name: 'Users' }));
    const cy = (await screen.findByRole('button', { name: 'Actions for Cy' })).closest('.ms-set-row')!;
    expect(cy.classList.contains('ms-set-row-bare')).toBe(false);
  });
});

describe('administration outside any workspace', () => {
  const fresh = (workspaces: unknown[] = []) => ({ user: { ...user, isAdmin: true }, workspaces, mustEnrollTotp: false, totpPending: false });
  const base = (me: () => unknown, extra: Record<string, (req: Req) => Response> = {}) => server({
    'GET /api/auth/me': () => reply(200, me()),
    'GET /api/admin/users': () => reply(200, [{ ...user, isAdmin: true }]),
    'GET /api/admin/workspaces': () => reply(200, []),
    'GET /api/admin/settings': () => reply(200, { requireTotp: false, auditRetentionDays: 365 }),
    'GET /api/admin/audit': () => reply(200, { entries: [], nextBefore: null }),
    ...extra,
  });

  it('a fresh server admin with no workspace lands on /admin and can create the first workspace', async () => {
    history.replaceState(null, '', '/');
    let workspaces: unknown[] = [];
    const seen = base(() => fresh(workspaces), {
      'POST /api/admin/workspaces': (r) => { workspaces = [{ id: WS1, name: (r.body as { name: string }).name, role: 'server-admin', createdAt: 2, createdBy: 'u1' }]; return reply(200, workspaces[0]); },
    });
    render(<App />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Users' })).toBeTruthy();
    expect(location.pathname).toBe('/admin');
    expect(screen.queryByText('You are not in any workspace yet. Ask an admin to invite you.')).toBeNull();
    await userEvent.click(within(screen.getByRole('navigation', { name: 'Administration' })).getByRole('button', { name: 'Workspaces' }));
    expect(location.hash).toBe('#/workspaces');
    // No workspace yet: the card says so, with the same button as the head.
    expect(await screen.findByText('No workspaces yet')).toBeTruthy();
    const buttons = screen.getAllByRole('button', { name: 'New workspace' });
    expect(buttons).toHaveLength(2);
    await userEvent.click(buttons[1]!);
    const ws = within(await screen.findByRole('dialog', { name: 'New workspace' }));
    await userEvent.type(ws.getByLabelText('New workspace name'), 'Globex');
    await userEvent.click(ws.getByRole('button', { name: 'Create workspace' }));
    await waitFor(() => expect(seen.find((r) => r.method === 'POST' && r.url === '/api/admin/workspaces')?.body).toEqual({ name: 'Globex' }));
    // The session is asked again: the new workspace is in the account's list.
    await waitFor(() => expect(seen.filter((r) => r.url === '/api/auth/me').length).toBeGreaterThan(1));
  });

  it('/admin: clicking Claude accounts in the nav opens #/claude', async () => {
    history.replaceState(null, '', '/admin');
    base(() => fresh(), { 'GET /api/admin/claude-accounts': () => reply(200, []) });
    render(<App />);
    const nav = within(await screen.findByRole('navigation', { name: 'Administration' }));
    expect(nav.getByRole('button', { name: 'Users' }).getAttribute('aria-current')).toBe('page');
    expect(nav.getByRole('link', { name: 'Audit log' }).getAttribute('href')).toBe('#/audit');
    await userEvent.click(nav.getByRole('button', { name: 'Claude accounts' }));
    expect(location.pathname).toBe('/admin');
    expect(location.hash).toBe('#/claude');
    expect(await screen.findByRole('heading', { level: 1, name: 'Claude accounts' })).toBeTruthy();
  });

  it('/admin: the top bar has the mark, the Administration crumb and an account menu with My account and Sign out', async () => {
    history.replaceState(null, '', '/admin');
    base(() => fresh());
    render(<App />);
    const bar = within(await screen.findByRole('banner'));
    expect(bar.getByText('Administration')).toBeTruthy();
    // In a section the crumb is the current place, not a link.
    expect(bar.queryByRole('link', { name: 'Administration' })).toBeNull();
    await userEvent.click(bar.getByRole('button', { name: 'Account menu' }));
    expect(screen.getByRole('button', { name: 'My account' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
    // No workspace yet: no way back to one.
    expect(screen.queryByRole('button', { name: 'Back to your workspaces' })).toBeNull();
  });

  it('/admin: with workspaces, the account menu leads back to them', async () => {
    history.replaceState(null, '', '/admin');
    base(() => fresh([{ id: WS1, name: 'Acme', role: 'server-admin', createdAt: 1, createdBy: 'u1' }]));
    const assign = vi.spyOn(nav, 'assign').mockImplementation(() => {});
    render(<App />);
    await userEvent.click(within(await screen.findByRole('banner')).getByRole('button', { name: 'Account menu' }));
    await userEvent.click(screen.getByRole('button', { name: 'Back to your workspaces' }));
    expect(assign).toHaveBeenCalledWith('/');
    assign.mockRestore();
  });

  it('/admin#/audit shows the server audit log, with a way back to the administration', async () => {
    history.replaceState(null, '', '/admin#/audit');
    base(() => fresh());
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Audit log' })).toBeTruthy();
    // The bar's crumb leads back too (the audit log is not one of the sections).
    expect(within(screen.getByRole('banner')).getByRole('link', { name: 'Administration' }).getAttribute('href')).toBe('#/users');
    await userEvent.click(screen.getAllByRole('link', { name: 'Administration' }).find((l) => !l.closest('header'))!);
    expect(location.hash).toBe('#/users');
    expect(await screen.findByRole('heading', { level: 1, name: 'Users' })).toBeTruthy();
    expect(within(screen.getByRole('navigation', { name: 'Administration' })).getByRole('link', { name: 'Audit log' }).getAttribute('href')).toBe('#/audit');
  });

  it('/admin is refused to a user who is not a server admin; with no workspace they are told to ask for an invite', async () => {
    history.replaceState(null, '', '/admin');
    base(() => ({ ...fresh(), user }));
    render(<App />);
    expect(await screen.findByText("You don't have access to this page.", { selector: 'p' })).toBeTruthy();
    cleanup();
    resetSessionForTests();
    history.replaceState(null, '', '/');
    render(<App />);
    expect(await screen.findByText('You are not in any workspace yet. Ask an admin to invite you.')).toBeTruthy();
  });

  it('/admin has a top bar with the signed-in user\'s menu and Sign out', async () => {
    history.replaceState(null, '', '/admin');
    let signedIn = true;
    const seen = base(() => (signedIn ? fresh() : null), { 'POST /api/auth/logout': () => { signedIn = false; return reply(200, { ok: true }); } });
    render(<App />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Users' })).toBeTruthy();
    const avatar = within(screen.getByRole('banner')).getByRole('button', { name: 'Account menu' });
    expect(avatar.textContent).toBe('AD');
    await userEvent.click(avatar);
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(seen.some((r) => r.method === 'POST' && r.url === '/api/auth/logout')).toBe(true));
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeTruthy();
  });

  it('/admin has a My account entry in its menu: a server admin with no workspace reaches the account screen (2FA) there', async () => {
    history.replaceState(null, '', '/admin');
    base(() => fresh());
    render(<App />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Users' })).toBeTruthy();
    await userEvent.click(within(screen.getByRole('banner')).getByRole('button', { name: 'Account menu' }));
    await userEvent.click(screen.getByRole('button', { name: 'My account' }));
    expect(await screen.findByRole('button', { name: 'Turn on two-step verification' })).toBeTruthy();
    expect(location.pathname).toBe('/admin');
    expect(location.hash).toBe('#/account');
    // And back to the administration from the bar.
    await userEvent.click(within(screen.getByRole('banner')).getByRole('link', { name: 'Administration' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Users' })).toBeTruthy();
  });

  it('/admin#/account opens the account screen directly', async () => {
    history.replaceState(null, '', '/admin#/account');
    base(() => fresh());
    render(<App />);
    expect(await screen.findByRole('button', { name: 'Turn on two-step verification' })).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Administration' })).toBeNull();
  });

  it('the Administration entry of the account menu opens /admin', async () => {
    open('#/');
    server({ 'GET /api/auth/me': () => reply(200, meOf('admin', true)) });
    const assign = vi.spyOn(nav, 'assign').mockImplementation(() => {});
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Account menu' }));
    await userEvent.click(screen.getByRole('button', { name: 'Administration' }));
    expect(assign).toHaveBeenCalledWith('/admin');
    assign.mockRestore();
  });
});
