import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { nav, resetSessionForTests } from '../src/platform/session.ts';
import { browserLanguages } from './setup-locale.ts';

const user = { id: 'u1', email: 'ada@example.test', name: 'Ada', isAdmin: false, disabled: false, totpEnabled: true };
const me = (totpEnabled: boolean) => ({ user: { ...user, totpEnabled }, workspaces: [], mustEnrollTotp: false, totpPending: false });
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const CHALLENGE = 'a'.repeat(43);
const link = (redirect = 'http://127.0.0.1:5555/callback') =>
  `/#/connect?redirect_uri=${encodeURIComponent(redirect)}&code_challenge=${CHALLENGE}&state=st8&client_name=Claude%20Code%20(laptop)`;

interface Req { method: string; url: string; body: unknown }
function server(totp: boolean, authorize: () => Response = () => reply(200, { redirect: 'http://127.0.0.1:5555/callback?code=c&state=st8' }),
  client: () => Response = () => reply(200, { name: 'Claude Code', redirectHost: 'localhost' })) {
  const seen: Req[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = { method: init?.method ?? 'GET', url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    seen.push(req);
    if (req.url === '/api/auth/me') return reply(200, me(totp));
    if (req.url === '/api/auth/oauth/authorize') return authorize();
    if (req.url.startsWith('/api/auth/oauth/client?')) return client();
    return reply(404, { error: 'not found' });
  }));
  return seen;
}

beforeEach(() => { browserLanguages(['en-US']); resetSessionForTests(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); history.replaceState(null, '', '/'); });

const open = (url: string) => history.replaceState(null, '', url);
const fillAndSubmit = async () => {
  await userEvent.type(await screen.findByLabelText('Code'), '123456');
  await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
};

describe('connect Claude Code', () => {
  it('posts the request with a 6-digit code and goes to the answered redirect', async () => {
    const seen = server(true);
    const go = vi.spyOn(nav, 'assign').mockImplementation(() => undefined);
    open(link());
    render(<App />);
    expect(await screen.findByText('Connect Claude Code')).toBeTruthy();
    expect(screen.getByText('Claude Code (laptop) wants to work on your Motion Studio projects as you.')).toBeTruthy();
    await fillAndSubmit();
    await waitFor(() => expect(go).toHaveBeenCalledWith('http://127.0.0.1:5555/callback?code=c&state=st8'));
    expect(seen.find((r) => r.url === '/api/auth/oauth/authorize')?.body).toEqual({
      redirectUri: 'http://127.0.0.1:5555/callback', codeChallenge: CHALLENGE, state: 'st8', clientName: 'Claude Code (laptop)', code: '123456',
    });
  });

  it('a redirect that is not loopback shows the invalid text and posts nothing', async () => {
    const seen = server(true);
    open(link('http://evil.com:1/callback'));
    render(<App />);
    expect((await screen.findByRole('alert')).textContent).toBe('This link is not valid. Start the login again from Claude Code.');
    expect(screen.queryByLabelText('Code')).toBeNull();
    expect(seen.filter((r) => r.url !== '/api/auth/me')).toEqual([]);
  });

  it('a missing field is invalid too', async () => {
    server(true);
    open(`/#/connect?redirect_uri=${encodeURIComponent('http://127.0.0.1:5555/callback')}&state=s&client_name=X`);
    render(<App />);
    expect((await screen.findByRole('alert')).textContent).toContain('This link is not valid');
  });

  it('without two-factor authentication it points to Account', async () => {
    const seen = server(false);
    open(link());
    render(<App />);
    expect(await screen.findByText(/Turn on two-factor authentication in Account first/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Account' }).getAttribute('href')).toBe('#/account');
    expect(seen.some((r) => r.url === '/api/auth/oauth/authorize')).toBe(false);
  });

  it('a wrong code shows the wrong-code message and stays', async () => {
    const go = vi.spyOn(nav, 'assign').mockImplementation(() => undefined);
    server(true, () => reply(401, { code: 'bad-totp', error: 'x' }));
    open(link());
    render(<App />);
    await fillAndSubmit();
    expect((await screen.findByRole('alert')).textContent).toBe('That code is not valid. Try the next one.');
    expect(go).not.toHaveBeenCalled();
  });
});

const CC = 'https://claude.ai/oauth/claude-code-client-metadata';
const RESOURCE = 'https://studio.test/mcp';
const connectorLink = () =>
  `/#/connect?client_id=${encodeURIComponent(CC)}&redirect_uri=${encodeURIComponent('http://localhost:4111/callback')}&code_challenge=${CHALLENGE}&state=st9`
  + `&resource=${encodeURIComponent(RESOURCE)}&scope=projects&client_name=Evil%20Name`;

describe('connector consent', () => {
  it('consent shows the client and where it goes back', async () => {
    server(true, () => reply(200, { redirect: 'http://localhost:4111/callback?code=c&state=st9' }));
    const go = vi.spyOn(nav, 'assign').mockImplementation(() => undefined);
    open(connectorLink());
    render(<App />);
    expect(await screen.findByText('Claude Code wants to work on your Motion Studio projects as you.')).toBeTruthy();
    expect(screen.getByText(/localhost/)).toBeTruthy();
    expect(screen.queryByText(/Evil Name/)).toBeNull();
    await fillAndSubmit();
    await waitFor(() => expect(go).toHaveBeenCalledWith('http://localhost:4111/callback?code=c&state=st9'));
  });

  it('posts the client id and the resource with the code', async () => {
    const seen = server(true);
    vi.spyOn(nav, 'assign').mockImplementation(() => undefined);
    open(connectorLink());
    render(<App />);
    await fillAndSubmit();
    await waitFor(() => expect(seen.some((r) => r.url === '/api/auth/oauth/authorize')).toBe(true));
    expect(seen.find((r) => r.url === '/api/auth/oauth/authorize')?.body).toEqual({
      clientId: CC, redirectUri: 'http://localhost:4111/callback', codeChallenge: CHALLENGE, state: 'st9', resource: RESOURCE, code: '123456',
    });
    expect(seen.find((r) => r.url.startsWith('/api/auth/oauth/client?'))?.url).toContain('client_id=');
  });

  it('consent refuses an unknown client', async () => {
    server(true, undefined, () => reply(400, { code: 'invalid-client', error: 'x' }));
    open(connectorLink());
    render(<App />);
    expect((await screen.findByRole('alert')).textContent).toContain('not known');
    expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull();
    expect(screen.queryByLabelText('Code')).toBeNull();
  });
});
