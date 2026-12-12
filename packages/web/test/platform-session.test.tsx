import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, apiBase } from '../src/api.ts';
import { App } from '../src/App.tsx';
import { ProjectCreatives } from '../src/screens/ProjectCreatives.tsx';
import { I18nProvider } from '../src/i18n.tsx';
import { RoleProvider } from '../src/platform/role.tsx';
import { resetSessionForTests } from '../src/platform/session.ts';
import { browserLanguages } from './setup-locale.ts';

const WS = '11111111-2222-4333-8444-555555555555';
const user = { id: 'u1', email: 'ada@example.test', name: 'Ada', isAdmin: false, disabled: false, totpEnabled: true };
const me = (role: string) => ({ user, workspaces: [{ id: WS, name: 'Acme', role }], mustEnrollTotp: false, totpPending: false });

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
class FakeWebSocket { static urls: string[] = []; static last: FakeWebSocket | null = null; onmessage: unknown; onclose: unknown; onerror: unknown; constructor(url: string) { FakeWebSocket.urls.push(url); FakeWebSocket.last = this; } close() {} }

type Handler = (url: string, init?: RequestInit) => Response | undefined;
function stubFetch(...handlers: Handler[]) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    for (const h of handlers) { const r = h(url, init); if (r) return r; }
    return reply(404, { error: 'not found' });
  }));
  return calls;
}

beforeEach(() => { browserLanguages(['en-US']); resetSessionForTests(); });
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); history.replaceState(null, '', '/'); FakeWebSocket.urls = []; });

describe('apiBase', () => {
  it('is /api outside /w/ and /api/w/<id> inside', () => {
    history.replaceState(null, '', '/');
    expect(apiBase()).toBe('/api');
    history.replaceState(null, '', '/invite/abc');
    expect(apiBase()).toBe('/api');
    history.replaceState(null, '', `/w/${WS}/#/p/acme`);
    expect(apiBase()).toBe(`/api/w/${WS}`);
    history.replaceState(null, '', '/w/not-a-uuid/');
    expect(apiBase()).toBe('/api');
  });
});

describe('platform mode', () => {
  it('the desktop shell is not single-user any more: it asks /api/auth/me like a browser (server phase 6)', async () => {
    (window as unknown as { motionStudio?: unknown }).motionStudio = { isDesktop: true, platform: 'darwin' };
    try {
      const calls = stubFetch((url) => (url === '/api/auth/me' ? reply(401, { code: 'signed-out', error: 'Signed out' }) : undefined));
      const { useSession } = await import('../src/platform/session.ts');
      function Probe() { const s = useSession(); return <p>{s.loading ? 'loading' : s.platform ? 'platform' : 'other'}</p>; }
      render(<Probe />);
      await screen.findByText('platform');
      expect(calls).toContain('GET /api/auth/me');
    } finally { delete (window as unknown as { motionStudio?: unknown }).motionStudio; }
  });

  it('api.listProjects calls /api/w/<id>/projects, with no UI token', async () => {
    history.replaceState(null, '', `/w/${WS}/`);
    const headers: Array<Record<string, string> | undefined> = [];
    const calls = stubFetch(
      (url) => (url === '/api/auth/me' ? reply(200, me('admin')) : undefined),
      (url, init) => { if (url === `/api/w/${WS}/projects`) { headers.push(init?.headers as Record<string, string>); return reply(200, []); } return undefined; },
    );
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const { useSession } = await import('../src/platform/session.ts');
    function Probe() { const s = useSession(); return <p>{s.loading ? 'loading' : s.platform ? 'platform' : 'other'}</p>; }
    render(<Probe />);
    await screen.findByText('platform');
    await api.listProjects();
    expect(calls).toContain(`GET /api/w/${WS}/projects`);
    expect(Object.keys(headers[0] ?? {})).not.toContain('x-motion-studio-ui');
  });

  it('a 401 signed-out from any call shows the sign-in screen', async () => {
    history.replaceState(null, '', `/w/${WS}/`);
    vi.stubGlobal('WebSocket', FakeWebSocket);
    stubFetch(
      (url) => (url === '/api/auth/me' ? reply(200, me('admin')) : undefined),
      (url) => (url.startsWith(`/api/w/${WS}/`) ? reply(401, { code: 'signed-out', error: 'Signed out' }) : undefined),
    );
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Sign in to Motion Studio' })).toBeTruthy();
  });

  it('the events socket is /api/w/<id>/events without a token', async () => {
    history.replaceState(null, '', `/w/${WS}/`);
    vi.stubGlobal('WebSocket', FakeWebSocket);
    stubFetch((url) => (url === '/api/auth/me' ? reply(200, me('admin')) : undefined), (url) => (url.startsWith('/api/w/') ? reply(200, []) : undefined));
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.urls.length).toBeGreaterThan(0));
    expect(FakeWebSocket.urls[0]).toMatch(new RegExp(`/api/w/${WS}/events$`));
  });

  it('a closed events socket asks the session and stops reconnecting once it is signed out', async () => {
    history.replaceState(null, '', `/w/${WS}/`);
    vi.stubGlobal('WebSocket', FakeWebSocket);
    let out = false;
    stubFetch(
      (url) => (url === '/api/auth/me' ? (out ? reply(401, { code: 'signed-out', error: 'x' }) : reply(200, me('admin'))) : undefined),
      (url) => (url.startsWith('/api/w/') ? reply(200, []) : undefined),
    );
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.urls).toHaveLength(1));
    out = true;
    (FakeWebSocket.last!.onclose as () => void)();
    expect(await screen.findByRole('heading', { name: 'Sign in to Motion Studio' })).toBeTruthy();
    await new Promise((r) => setTimeout(r, 1200));
    expect(FakeWebSocket.urls).toHaveLength(1);
  });

  it('a 401 with a code other than signed-out is unreachable', async () => {
    stubFetch((url) => (url === '/api/auth/me' ? reply(401, { code: 'ui-token', error: 'Open Motion Studio from its link' }) : undefined));
    const { useSession } = await import('../src/platform/session.ts');
    function Probe() { const s = useSession(); return <p>{s.loading ? 'loading' : s.unreachable ? 'unreachable' : s.platform ? 'platform' : 'other'}</p>; }
    render(<Probe />);
    expect(await screen.findByText('unreachable')).toBeTruthy();
  });

  it('a 401 without a code is unreachable too', async () => {
    stubFetch((url) => (url === '/api/auth/me' ? reply(401, {}) : undefined));
    const { useSession } = await import('../src/platform/session.ts');
    function Probe() { const s = useSession(); return <p>{s.loading ? 'loading' : s.unreachable ? 'unreachable' : s.platform ? 'platform' : 'other'}</p>; }
    render(<Probe />);
    expect(await screen.findByText('unreachable')).toBeTruthy();
  });

  it('once the platform is known, a later 404 on /api/auth/me changes nothing', async () => {
    let status = 200;
    stubFetch((url) => (url === '/api/auth/me' ? (status === 200 ? reply(200, me('admin')) : reply(status, { error: 'x' })) : undefined));
    const { useSession, sessionAlive } = await import('../src/platform/session.ts');
    function Probe() { const s = useSession(); return <p>{s.loading ? 'loading' : s.unreachable ? 'unreachable' : s.platform ? 'platform' : 'other'}</p>; }
    render(<Probe />);
    await screen.findByText('platform');
    status = 404;
    await sessionAlive();
    expect(screen.getByText('platform')).toBeTruthy();
  });

  it('a 404 on /api/auth/me is unreachable, never a single-user UI', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const calls = stubFetch(() => reply(404, { error: 'not found' }));
    render(<App />);
    expect((await screen.findByRole('alert')).textContent).toBe("Can't reach the server.");
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    // Nothing of the workspace app starts: no events socket, no call but the probe.
    expect(FakeWebSocket.urls).toEqual([]);
    expect(calls).toEqual(['GET /api/auth/me']);
  });

  it('no request carries x-motion-studio-ui', async () => {
    // A token an old single-user build left behind is never sent.
    localStorage.setItem('motion-studio-ui-token', 'ab'.repeat(32));
    history.replaceState(null, '', `/w/${WS}/#/`);
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const sent: Array<{ url: string; headers: Headers }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      sent.push({ url, headers: new Headers(init?.headers) });
      if (url === '/api/auth/me') return reply(200, me('admin'));
      if (url === `/api/w/${WS}/workspace`) return reply(200, { path: '/w', settings: { schemaVersion: 1 }, error: null });
      if (url === `/api/w/${WS}/doctor`) return reply(200, []);
      return reply(200, []);
    }));
    try {
      render(<App />);
      await waitFor(() => expect(sent.some((r) => r.url === `/api/w/${WS}/doctor`)).toBe(true));
      await waitFor(() => expect(sent.length).toBeGreaterThan(3));
      for (const r of sent) expect(r.headers.has('x-motion-studio-ui'), r.url).toBe(false);
    } finally { localStorage.clear(); }
  });
});

describe('viewer', () => {
  const creative = { ok: true, slug: 'crime', title: 'A crime', status: 'ready', formats: ['instagram-reel-9x16'], versions: 1, updatedAt: '2026-10-08T10:00:00.000Z', cover: null };
  const view = (role: string | null) => render(
    <I18nProvider locale="en"><RoleProvider role={role as 'viewer' | null}><ProjectCreatives slug="acme" live={{ approvals: {}, jobs: {}, events: {}, creativeTicks: {}, projectTicks: {} } as never} /></RoleProvider></I18nProvider>,
  );
  beforeEach(() => {
    vi.spyOn(api, 'listCreatives').mockResolvedValue([creative] as never);
    vi.spyOn(api, 'getFormats').mockResolvedValue({ presets: [], error: null, path: '/x' } as never);
    vi.spyOn(api, 'getCreative').mockResolvedValue({} as never);
    vi.spyOn(api, 'getConversation').mockResolvedValue([] as never);
  });
  it('viewer: the New creative button is not rendered', async () => {
    view('viewer');
    await screen.findByText('A crime');
    expect(screen.queryByRole('button', { name: /New creative/i })).toBeNull();
  });
  it('a member still sees it', async () => {
    view('member');
    expect(await screen.findByRole('button', { name: /New creative/i })).toBeTruthy();
  });
});
