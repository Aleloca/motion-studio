import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { nav, resetSessionForTests } from '../src/platform/session.ts';
import { browserLanguages } from './setup-locale.ts';

const WS1 = '11111111-2222-4333-8444-555555555555';
const WS2 = '99999999-2222-4333-8444-555555555555';
const user = { id: 'u1', email: 'ada@example.test', name: 'Ada', isAdmin: false, disabled: false, totpEnabled: true };
const full = { user, workspaces: [{ id: WS1, name: 'Acme', role: 'admin' }, { id: WS2, name: 'Globex', role: 'member' }], mustEnrollTotp: false, totpPending: false };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
class FakeWebSocket { onmessage: unknown; onclose: unknown; onerror: unknown; close() {} }

const settings = { schemaVersion: 1, maxConcurrentJobs: 2, expertMode: false, theme: 'system', model: null, sandboxMode: 'auto', extraAllowedDomains: [], confirmPaidProviders: true, autoApproveSandboxed: true, exportNamePattern: '{title}-{format}-v{v}', agentLiveInput: false, agentInterrupt: false };

interface Req { method: string; url: string; body: unknown }
function server(routes: Record<string, (req: Req) => Response>) {
  const seen: Req[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = { method: init?.method ?? 'GET', url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    seen.push(req);
    const h = routes[`${req.method} ${req.url}`];
    if (h) return h(req);
    // A ready workspace: the checks pass and the settings exist, so the app shows its bar.
    if (req.url.endsWith('/doctor')) return reply(200, [{ id: 'git', label: 'Git', ok: true, required: true, message: 'ok' }]);
    if (req.url.endsWith('/workspace')) return reply(200, { path: '/w', settings, error: null });
    if (req.url.startsWith('/api/w/')) return reply(200, []);
    return reply(404, { error: 'not found' });
  }));
  return seen;
}

beforeEach(() => { browserLanguages(['en-US']); resetSessionForTests(); vi.stubGlobal('WebSocket', FakeWebSocket); });
afterEach(() => { vi.unstubAllGlobals(); history.replaceState(null, '', '/'); localStorage.clear(); });

describe('sign-in', () => {
  it('posts credentials, then shows the code step when next is totp', async () => {
    let signedIn = false;
    const seen = server({
      'GET /api/auth/me': () => (signedIn ? reply(200, full) : reply(401, { code: 'signed-out', error: 'Signed out' })),
      'POST /api/auth/login': () => reply(200, { next: 'totp' }),
      'POST /api/auth/totp': () => { signedIn = true; return reply(200, { ok: true }); },
    });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Email'), 'ada@example.test');
    await userEvent.type(screen.getByLabelText('Password'), 's3cret-pass');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(seen.find((r) => r.url === '/api/auth/login')?.body).toEqual({ email: 'ada@example.test', password: 's3cret-pass' });
    await userEvent.type(await screen.findByLabelText('Code'), '123456');
    await userEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect(seen.find((r) => r.url === '/api/auth/totp')?.body).toEqual({ code: '123456' });
    // Signed in: `/` goes to the first workspace.
    await waitFor(() => expect(location.pathname).toBe(`/w/${WS1}/`));
  });

  it('shows the wrong-credentials message', async () => {
    server({ 'GET /api/auth/me': () => reply(401, { code: 'signed-out', error: 'x' }), 'POST /api/auth/login': () => reply(401, { code: 'bad-credentials', error: 'nope' }) });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Email'), 'ada@example.test');
    await userEvent.type(screen.getByLabelText('Password'), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Wrong email or password.');
  });
});

describe('sign-in refusals', () => {
  const attempt = async (status: number, body: unknown) => {
    server({ 'GET /api/auth/me': () => reply(401, { code: 'signed-out', error: 'x' }), 'POST /api/auth/login': () => reply(status, body) });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Email'), 'ada@example.test');
    await userEvent.type(screen.getByLabelText('Password'), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    return (await screen.findByRole('alert')).textContent;
  };
  it('a disabled account is told so', async () => {
    expect(await attempt(403, { code: 'disabled', error: 'x' })).toBe('This account is disabled. Ask an admin.');
  });
  it('a 429 rate-limited answer has its own message', async () => {
    expect(await attempt(429, { code: 'rate-limited', error: 'x' })).toBe('Too many sign-in attempts from here. Wait a minute and try again.');
  });
});

describe('workspace switcher', () => {
  it('the switcher lists the workspaces from /me and navigates', async () => {
    history.replaceState(null, '', `/w/${WS1}/`);
    server({ 'GET /api/auth/me': () => reply(200, full) });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Workspace' }));
    const globex = await screen.findByText('Globex');
    expect(screen.getAllByText('Acme').length).toBeGreaterThan(0);
    const assign = vi.spyOn(nav, 'assign').mockImplementation(() => undefined);
    await userEvent.click(globex);
    // A full page load: no module cache of one workspace can show in the other.
    expect(assign).toHaveBeenCalledWith(`/w/${WS2}/`);
    expect(localStorage.getItem('motion-studio-last-workspace')).toBe(WS2);
  });

  it('at / opens the last used workspace', async () => {
    localStorage.setItem('motion-studio-last-workspace', WS2);
    server({ 'GET /api/auth/me': () => reply(200, full) });
    render(<App />);
    await waitFor(() => expect(location.pathname).toBe(`/w/${WS2}/`));
  });
});

describe('which server is this', () => {
  it('a 500 on /api/auth/me is not single-user: it offers a retry that works', async () => {
    let up = false;
    server({ 'GET /api/auth/me': () => (up ? reply(401, { code: 'signed-out', error: 'x' }) : reply(500, { error: 'boom' })) });
    render(<App />);
    expect((await screen.findByRole('alert')).textContent).toBe("Can't reach the server.");
    expect(screen.queryByLabelText('Email')).toBeNull();
    up = true;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Email')).toBeTruthy();
  });

  it('a network error is not single-user either', async () => {
    let up = false;
    vi.stubGlobal('fetch', vi.fn(async () => { if (!up) throw new TypeError('Failed to fetch'); return reply(401, { code: 'signed-out', error: 'x' }); }));
    render(<App />);
    expect((await screen.findByRole('alert')).textContent).toBe("Can't reach the server.");
    up = true;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Email')).toBeTruthy();
  });
});

describe('accept invite', () => {
  it('creates the account and signs in', async () => {
    history.replaceState(null, '', '/invite/tok123');
    let accepted = false;
    const seen = server({
      'GET /api/auth/me': () => (accepted ? reply(200, full) : reply(401, { code: 'signed-out', error: 'x' })),
      'GET /api/auth/invite/tok123': () => reply(200, { email: 'ada@example.test', workspaceName: 'Acme' }),
      'POST /api/auth/invite/tok123': () => { accepted = true; return reply(200, { next: 'done' }); },
    });
    render(<App />);
    expect(await screen.findByText('You are invited to Acme as ada@example.test.')).toBeTruthy();
    await userEvent.type(screen.getByLabelText('Your name'), 'Ada');
    await userEvent.type(screen.getByLabelText('Password'), 'correct horse battery');
    await userEvent.type(screen.getByLabelText('Repeat the password'), 'different');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The two passwords differ.');
    await userEvent.clear(screen.getByLabelText('Repeat the password'));
    await userEvent.type(screen.getByLabelText('Repeat the password'), 'correct horse battery');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() => expect(seen.find((r) => r.method === 'POST')?.body).toEqual({ name: 'Ada', password: 'correct horse battery' }));
    await waitFor(() => expect(location.pathname).toBe(`/w/${WS1}/`));
  });

  it('an existing account is told to sign in', async () => {
    history.replaceState(null, '', '/invite/tok123');
    server({
      'GET /api/auth/me': () => reply(401, { code: 'signed-out', error: 'x' }),
      'GET /api/auth/invite/tok123': () => reply(200, { email: 'ada@example.test', workspaceName: null }),
      'POST /api/auth/invite/tok123': () => reply(200, { next: 'login' }),
    });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Your name'), 'Ada');
    await userEvent.type(screen.getByLabelText('Password'), 'pw');
    await userEvent.type(screen.getByLabelText('Repeat the password'), 'pw');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect((await screen.findByRole('status')).textContent).toBe('Invitation accepted. Sign in with your account.');
  });

  it('an unknown invitation is explained', async () => {
    history.replaceState(null, '', '/invite/nope');
    server({ 'GET /api/auth/me': () => reply(401, { code: 'signed-out', error: 'x' }), 'GET /api/auth/invite/nope': () => reply(404, { code: 'invite-invalid', error: 'x' }) });
    render(<App />);
    expect((await screen.findByRole('alert')).textContent).toBe('This invitation is not valid any more. Ask for a new one.');
  });
});

describe('2FA enrolment', () => {
  it('is forced when mustEnrollTotp: shows the QR and the key, then confirms the code', async () => {
    let enrolled = false;
    const seen = server({
      'GET /api/auth/me': () => reply(200, { ...full, mustEnrollTotp: !enrolled }),
      'POST /api/account/totp/begin': () => reply(200, { secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://totp/Motion%20Studio:ada?secret=JBSWY3DPEHPK3PXP&issuer=Motion%20Studio' }),
      'POST /api/account/totp/confirm': () => { enrolled = true; return reply(200, { ok: true }); },
    });
    render(<App />);
    // The password is asked again before the setup starts (nothing is begun without it).
    await userEvent.type(await screen.findByLabelText('Password', { selector: 'input' }), 'my-password-1');
    expect(seen.filter((r) => r.url === '/api/account/totp/begin')).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const qr = await screen.findByRole('img', { name: /QR code/ });
    expect(seen.find((r) => r.url === '/api/account/totp/begin')?.body).toEqual({ password: 'my-password-1' });
    expect(qr.querySelector('path')?.getAttribute('d')?.length).toBeGreaterThan(100);
    expect(screen.getByText('JBSWY3DPEHPK3PXP')).toBeTruthy();
    await userEvent.type(screen.getByLabelText('Code'), '654321');
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(seen.find((r) => r.url === '/api/account/totp/confirm')?.body).toEqual({ code: '654321' }));
    await waitFor(() => expect(location.pathname).toBe(`/w/${WS1}/`));
    expect(seen.filter((r) => r.url === '/api/account/totp/begin')).toHaveLength(1);
  });
});

describe('viewer badge', () => {
  it('shows "Read only" in the bar of a viewer, who cannot start a project', async () => {
    history.replaceState(null, '', `/w/${WS1}/`);
    server({
      'GET /api/auth/me': () => reply(200, { ...full, workspaces: [{ id: WS1, name: 'Acme', role: 'viewer' }] }),
    });
    render(<App />);
    expect(await screen.findByText('Read only')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Projects' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /New project/ })).toBeNull();
  });
});
