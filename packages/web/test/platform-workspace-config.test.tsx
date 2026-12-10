import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { CodebaseList } from '../src/components/CodebaseList.tsx';
import { I18nProvider } from '../src/i18n.tsx';
import { resetSessionForTests, useSession } from '../src/platform/session.ts';
import { GenerateDialog } from '../src/screens/assets/GenerateDialog.tsx';
import { initialEventsState } from '../src/eventsReducer.ts';
import { browserLanguages } from './setup-locale.ts';

const WS1 = '11111111-2222-4333-8444-555555555555';
const user = { id: 'u1', email: 'ada@example.test', name: 'Ada', isAdmin: false, disabled: false, totpEnabled: false };
const meOf = (role: string) => ({
  user, workspaces: [{ id: WS1, name: 'Acme', role, createdAt: 1, createdBy: 'u1' }], mustEnrollTotp: false, totpPending: false,
});
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
class FakeWebSocket { onmessage: unknown; onclose: unknown; onerror: unknown; close() {} }
const settings = { schemaVersion: 1, maxConcurrentJobs: 2, expertMode: false, theme: 'system', model: null, sandboxMode: 'auto', extraAllowedDomains: [], confirmPaidProviders: true, autoApproveSandboxed: true, exportNamePattern: '{title}-{format}-v{v}', agentLiveInput: false, agentInterrupt: false };

interface Req { method: string; url: string; body: unknown; form?: FormData }
function server(routes: Record<string, (req: Req) => Response>) {
  const seen: Req[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const isForm = init?.body instanceof FormData;
    const req: Req = { method: init?.method ?? 'GET', url: String(input), body: init?.body && !isForm ? JSON.parse(String(init.body)) : undefined, ...(isForm ? { form: init!.body as FormData } : {}) };
    seen.push(req);
    const h = routes[`${req.method} ${req.url}`] ?? routes[`${req.method} ${req.url.split('?')[0]}`];
    if (h) return h(req);
    if (req.url.endsWith('/doctor')) return reply(200, [{ id: 'git', label: 'Git', ok: true, required: true, message: 'ok' }]);
    if (req.url.endsWith('/workspace')) return reply(200, { path: '/w', settings, error: null });
    if (req.url.endsWith('/budget')) return reply(200, budget());
    if (req.url.startsWith('/api/w/')) return reply(200, []);
    return reply(404, { error: 'not found' });
  }));
  return seen;
}
const open = (hash: string) => history.replaceState(null, '', `/w/${WS1}/${hash}`);
const budget = (over: Record<string, unknown> = {}) => ({
  caps: { totalUsd: null, openaiUsd: null, elevenlabsUsd: null }, spent: { total: 0, openai: 0, elevenlabs: 0 }, month: '2026-12', warn: false, blocked: [], claude: { runs: 0, costUsd: 0 }, ...over,
});
const B = `/api/w/${WS1}/budget`;
const CB = `/api/w/${WS1}/codebases`;
const cb = (over: Record<string, unknown> = {}) => ({
  id: 'c1', name: 'App', kind: 'git', url: 'https://github.com/o/app.git', ref: null, status: 'ready', error: null, sizeBytes: 10, syncedAt: 1, createdBy: 'u1', createdAt: 1, folder: `/data/workspaces/${WS1}/codebases/c1`, ...over,
});

beforeEach(() => { browserLanguages(['en-US']); resetSessionForTests(); vi.stubGlobal('WebSocket', FakeWebSocket); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); history.replaceState(null, '', '/'); localStorage.clear(); });

describe('budget screen', () => {
  it('an admin edits the caps and saves them (empty = no cap)', async () => {
    open('#/settings/budget');
    const seen = server({
      'GET /api/auth/me': () => reply(200, meOf('admin')),
      [`GET ${B}`]: () => reply(200, budget({ caps: { totalUsd: 50, openaiUsd: null, elevenlabsUsd: null }, spent: { total: 12.5, openai: 10, elevenlabs: 2.5 }, claude: { runs: 3, costUsd: 1.25 } })),
      [`PUT ${B}`]: () => reply(200, budget()),
    });
    render(<App />);
    const total = await screen.findByLabelText('Cap for Total') as HTMLInputElement;
    expect(total.value).toBe('50');
    expect(screen.getByText('$12.50 (25%)')).toBeTruthy();
    expect(screen.getByText(/3 runs this month, \$1\.25\. Not counted against the caps\./)).toBeTruthy();
    await userEvent.type(screen.getByLabelText('Cap for OpenAI'), '20');
    await userEvent.clear(total);
    await userEvent.click(screen.getByRole('button', { name: 'Save caps' }));
    await waitFor(() => expect(seen.find((r) => r.method === 'PUT')?.body).toEqual({ totalUsd: null, openaiUsd: 20, elevenlabsUsd: null }));
  });

  it('a member reads it: no inputs, no save', async () => {
    open('#/settings/budget');
    server({ 'GET /api/auth/me': () => reply(200, meOf('member')), [`GET ${B}`]: () => reply(200, budget({ caps: { totalUsd: 50, openaiUsd: null, elevenlabsUsd: null } })) });
    render(<App />);
    expect(await screen.findByText('$50.00')).toBeTruthy();
    expect(screen.queryByLabelText('Cap for Total')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save caps' })).toBeNull();
    expect(screen.getByText('Only workspace admins can change the caps.')).toBeTruthy();
  });

  it('a cap of 0 reads as Disabled, not as a limit reached', async () => {
    open('#/settings/budget');
    server({ 'GET /api/auth/me': () => reply(200, meOf('member')), [`GET ${B}`]: () => reply(200, budget({ caps: { totalUsd: null, openaiUsd: 0, elevenlabsUsd: null } })) });
    render(<App />);
    const row = (await screen.findByRole('cell', { name: 'OpenAI' })).closest('tr')!;
    expect(within(row).getByText('Disabled')).toBeTruthy();
    expect(within(row).queryByText('Limit reached')).toBeNull();
  });

  it('a bad number is refused before any call', async () => {
    open('#/settings/budget');
    const seen = server({ 'GET /api/auth/me': () => reply(200, meOf('admin')) });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Cap for Total'), 'abc');
    await userEvent.click(screen.getByRole('button', { name: 'Save caps' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/number from 0 to 1,000,000/);
    expect(seen.some((r) => r.method === 'PUT')).toBe(false);
  });
});

describe('budget banner', () => {
  it('warns at 80%', async () => {
    open('#/');
    server({ 'GET /api/auth/me': () => reply(200, meOf('member')), [`GET ${B}`]: () => reply(200, budget({ warn: true })) });
    render(<App />);
    expect((await screen.findByRole('link', { name: /^Budget:/ })).textContent).toBe('Budget: 80% of a monthly cap is used.');
  });
  it('says what is refused at 100%', async () => {
    open('#/');
    server({ 'GET /api/auth/me': () => reply(200, meOf('member')), [`GET ${B}`]: () => reply(200, budget({ warn: true, blocked: ['openai'] })) });
    render(<App />);
    expect((await screen.findByRole('link', { name: /^Budget reached/ })).textContent).toBe('Budget reached (OpenAI): paid actions are refused.');
  });
  it('is absent when a cap of 0 only disables a provider', async () => {
    open('#/');
    const off = budget({ caps: { totalUsd: null, openaiUsd: 0, elevenlabsUsd: null }, blocked: ['openai'] });
    const seen = server({ 'GET /api/auth/me': () => reply(200, meOf('member')), [`GET ${B}`]: () => reply(200, off) });
    render(<App />);
    await waitFor(() => expect(seen.some((r) => r.url === B)).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('link', { name: /^Budget/ })).toBeNull();
  });
  it('is absent under the caps', async () => {
    open('#/');
    const seen = server({ 'GET /api/auth/me': () => reply(200, meOf('member')) });
    render(<App />);
    await waitFor(() => expect(seen.some((r) => r.url === B)).toBe(true));
    expect(screen.queryByRole('link', { name: /^Budget/ })).toBeNull();
  });
});

describe('menu', () => {
  it('Budget and Codebases are there for a member; Members is not', async () => {
    open('#/');
    server({ 'GET /api/auth/me': () => reply(200, meOf('member')) });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Account menu' }));
    expect(screen.getByRole('button', { name: 'Budget' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Codebases' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Members' })).toBeNull();
  });
});

describe('codebases screen', () => {
  const adminRoutes = (rows: unknown[]) => ({
    'GET /api/auth/me': () => reply(200, meOf('admin')),
    [`GET ${CB}`]: () => reply(200, rows),
    [`GET /api/w/${WS1}/git-credentials`]: () => reply(200, [{ host: 'github.com', username: 'ann', setBy: 'u1', setAt: 1 }]),
  });

  it('adds a git codebase with a ref and shows the credential its host uses', async () => {
    open('#/settings/codebases');
    const seen = server({ ...adminRoutes([]), [`POST ${CB}`]: () => reply(202, cb({ status: 'syncing' })) });
    render(<App />);
    const gitSection = within(await screen.findByRole('region', { name: 'Add from git' }));
    await userEvent.type(gitSection.getByLabelText('Name'), 'App');
    await userEvent.type(screen.getByLabelText('Git URL (https)'), 'https://github.com/o/app.git');
    await userEvent.type(screen.getByLabelText('Branch or tag (optional)'), 'main');
    expect(await screen.findByText('Uses the credential saved for github.com (ann).')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Add codebase' }));
    await waitFor(() => expect(seen.find((r) => r.method === 'POST')?.body).toEqual({ kind: 'git', name: 'App', url: 'https://github.com/o/app.git', ref: 'main' }));
  });

  it('uploads a zip as multipart', async () => {
    open('#/settings/codebases');
    const seen = server({ ...adminRoutes([]), [`POST ${CB}`]: () => reply(202, cb({ kind: 'zip', url: null, status: 'syncing' })) });
    render(<App />);
    const zipSection = within(await screen.findByRole('region', { name: 'Upload a zip' }));
    await userEvent.type(zipSection.getByLabelText('Name'), 'Site');
    await userEvent.upload(zipSection.getByLabelText('Zip file'), new File(['PK'], 'site.zip', { type: 'application/zip' }));
    await userEvent.click(zipSection.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(seen.some((r) => r.method === 'POST' && r.form)).toBe(true));
    const form = seen.find((r) => r.form)!.form!;
    expect(form.get('name')).toBe('Site');
    expect((form.get('file') as File).name).toBe('site.zip');
  });

  it('a proxy 413 without JSON says the file is too large', async () => {
    open('#/settings/codebases');
    server({ ...adminRoutes([]), [`POST ${CB}`]: () => new Response('<html>413</html>', { status: 413 }) });
    render(<App />);
    const zipSection = within(await screen.findByRole('region', { name: 'Upload a zip' }));
    expect(zipSection.getByText('A .zip of up to 2 GB.')).toBeTruthy();
    await userEvent.type(zipSection.getByLabelText('Name'), 'Big');
    await userEvent.upload(zipSection.getByLabelText('Zip file'), new File(['PK'], 'big.zip', { type: 'application/zip' }));
    await userEvent.click(zipSection.getByRole('button', { name: 'Upload' }));
    expect((await zipSection.findByRole('alert')).textContent).toBe('The file is too large (max 2 GB).');
  });

  it('shows status and error, refreshes a git codebase, removes after confirmation', async () => {
    open('#/settings/codebases');
    const seen = server({
      ...adminRoutes([cb(), cb({ id: 'c2', name: 'Broken', status: 'error', error: 'Could not clone.' }), cb({ id: 'c3', name: 'Site', kind: 'zip', url: null })]),
      [`POST ${CB}/c1/refresh`]: () => reply(202, cb({ status: 'syncing' })),
      [`DELETE ${CB}/c2`]: () => reply(200, { ok: true }),
    });
    render(<App />);
    expect(await screen.findByText('Could not clone.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Refresh Site' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh App' }));
    await waitFor(() => expect(seen.some((r) => r.method === 'POST' && r.url === `${CB}/c1/refresh`)).toBe(true));
    await userEvent.click(screen.getByRole('button', { name: 'Remove Broken' }));
    expect(seen.some((r) => r.method === 'DELETE')).toBe(false);
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(seen.some((r) => r.method === 'DELETE' && r.url === `${CB}/c2`)).toBe(true));
  });

  it('polls while a codebase syncs', async () => {
    open('#/settings/codebases');
    let n = 0;
    server({ ...adminRoutes([]), [`GET ${CB}`]: () => reply(200, [cb({ status: ++n < 2 ? 'syncing' : 'ready' })]) });
    render(<App />);
    expect(await screen.findByText('Syncing…')).toBeTruthy();
    expect(await screen.findByText('Ready', {}, { timeout: 4000 })).toBeTruthy();
  });

  it('saves a credential with the token as typed, and removes one', async () => {
    open('#/settings/codebases');
    const seen = server({
      ...adminRoutes([]),
      [`PUT /api/w/${WS1}/git-credentials/gitlab.com`]: () => reply(200, { host: 'gitlab.com', username: 'bo', setBy: 'u1', setAt: 2 }),
      [`DELETE /api/w/${WS1}/git-credentials/github.com`]: () => reply(200, { ok: true }),
    });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Host'), 'gitlab.com');
    await userEvent.type(screen.getByLabelText('Username'), 'bo');
    await userEvent.type(screen.getByLabelText('Token'), 'tok-123');
    await userEvent.click(screen.getByRole('button', { name: 'Save credential' }));
    await waitFor(() => expect(seen.find((r) => r.method === 'PUT')?.body).toEqual({ username: 'bo', token: 'tok-123' }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove credential for github.com' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(seen.some((r) => r.method === 'DELETE')).toBe(true));
    expect(JSON.stringify(seen.filter((r) => r.method === 'GET'))).not.toContain('tok-123');
  });

  it('a member only reads', async () => {
    open('#/settings/codebases');
    server({ ...adminRoutes([cb()]), 'GET /api/auth/me': () => reply(200, meOf('member')) });
    render(<App />);
    expect(await screen.findByText('App')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Remove App' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add codebase' })).toBeNull();
    expect(screen.queryByLabelText('Token')).toBeNull();
  });
});

describe('CodebasePicker in the forms', () => {
  function Gate({ children }: { children: React.ReactNode }) { return useSession().platform ? <>{children}</> : null; }

  it('behind the platform it lists the ready codebases and sends their folder', async () => {
    open('#/');
    server({
      'GET /api/auth/me': () => reply(200, meOf('member')),
      [`GET ${CB}`]: () => reply(200, [cb(), cb({ id: 'c2', name: 'Syncing', status: 'syncing', folder: '/x/c2' })]),
    });
    const onChange = vi.fn();
    render(<I18nProvider locale="en"><Gate><CodebaseList value={[]} onChange={onChange} /></Gate></I18nProvider>);
    await userEvent.click(await screen.findByRole('button', { name: 'App' }));
    expect(onChange).toHaveBeenCalledWith([{ path: `/data/workspaces/${WS1}/codebases/c1`, note: 'App' }]);
    expect(screen.queryByRole('button', { name: 'Syncing' })).toBeNull();
    expect(screen.queryByLabelText('Absolute folder path')).toBeNull();
  });

  it('a codebase already linked (its stored, normalised path) shows as taken', async () => {
    open('#/');
    server({
      'GET /api/auth/me': () => reply(200, meOf('member')),
      // The server's folder, exactly as GET codebases sends it.
      [`GET ${CB}`]: () => reply(200, [cb(), cb({ id: 'c2', name: 'Other', folder: `/data/workspaces/${WS1}/codebases/c2` })]),
    });
    // As a project stores it after a reload: normalised, no trailing slash.
    render(<I18nProvider locale="en"><Gate><CodebaseList value={[{ path: `/data/workspaces/${WS1}/codebases/c1`, note: 'App' }]} onChange={() => {}} /></Gate></I18nProvider>);
    expect((await screen.findByRole('button', { name: 'App' })).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('button', { name: 'Other' }).getAttribute('aria-disabled')).toBeNull();
  });

  it('single-user keeps the folder field', () => {
    render(<I18nProvider locale="en"><CodebaseList value={[]} onChange={() => {}} /></I18nProvider>);
    expect(screen.getByLabelText('Absolute folder path')).toBeTruthy();
  });
});

describe('paid keys', () => {
  it('say the keys are stored in the workspace, not in the keychain', async () => {
    open('#/settings/paid');
    server({
      'GET /api/auth/me': () => reply(200, meOf('member')),
      [`GET /api/w/${WS1}/secrets`]: () => reply(200, [{ provider: 'openai', configured: true, source: 'workspace' }]),
    });
    render(<App />);
    expect(await screen.findByText(/Keys are stored in the workspace, encrypted on the server/)).toBeTruthy();
    expect(screen.queryByText(/system keychain/)).toBeNull();
  });
});

describe('paid keys by role', () => {
  const SECRETS = [
    { provider: 'openai', configured: true, source: 'workspace', setBy: 'Grace Hopper', setAt: Date.UTC(2026, 10, 3, 12) },
    { provider: 'elevenlabs', configured: false, source: null },
  ];
  it('show who saved a key and when', async () => {
    open('#/settings/paid');
    server({ 'GET /api/auth/me': () => reply(200, meOf('admin')), [`GET /api/w/${WS1}/secrets`]: () => reply(200, SECRETS) });
    render(<App />);
    expect(await screen.findByText(/Saved by Grace Hopper · .*Nov.*2026|Saved by Grace Hopper · .*3/)).toBeTruthy();
  });

  it('a workspace admin replaces and removes keys', async () => {
    open('#/settings/paid');
    server({ 'GET /api/auth/me': () => reply(200, meOf('admin')), [`GET /api/w/${WS1}/secrets`]: () => reply(200, SECRETS) });
    render(<App />);
    expect(await screen.findByRole('button', { name: 'Replace OpenAI key' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove OpenAI key' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Add key' }).length).toBeGreaterThan(0);
  });

  it('below workspace admin the rows are read-only', async () => {
    open('#/settings/paid');
    server({ 'GET /api/auth/me': () => reply(200, meOf('member')), [`GET /api/w/${WS1}/secrets`]: () => reply(200, SECRETS) });
    render(<App />);
    expect(await screen.findByText(/Saved by Grace Hopper/)).toBeTruthy();
    expect(screen.getByText('Only a workspace administrator can change the keys.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Replace OpenAI key' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove OpenAI key' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add key' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Test the OpenAI key' })).toBeNull();
  });
});

describe('transcription settings by role', () => {
  const TR = {
    settings: { method: 'ask', model: 'small', custom: { program: '/usr/bin/whisper-cli', engine: 'whisper.cpp' } },
    models: [
      { id: 'small', sizeBytes: 487_601_967, installed: true, bytesOnDisk: 487_601_967 },
      { id: 'large-v3-turbo', sizeBytes: 1_624_555_275, installed: false, bytesOnDisk: 0 },
    ],
    whisper: { engine: 'whisper.cpp', program: '/usr/bin/whisper-cli', version: '1.7.6', model: '/data/ggml-small.bin', gpu: false, source: 'settings' },
    detected: [{ engine: 'openai-whisper', program: '/usr/local/bin/whisper', version: null, model: 'small', gpu: null, source: 'detected' }],
    detection: { state: 'done', at: '2026-10-21T10:00:00.000Z' },
    bundled: false,
    download: { state: 'idle', model: null, bytes: 0, total: 0 },
    providers: { openai: true, elevenlabs: false },
    prices: { openai: 0.006, elevenlabs: 0.0037 },
  };
  const ADMIN_CONTROLS = [/^Install/, /^Remove$/, /^Search again$/, /^Use this$/, /^Stop using it$/, /^Test and save$/];

  it('a workspace admin (not a server admin) sees no server controls, and where models are managed', async () => {
    open('#/settings/transcription');
    server({ 'GET /api/auth/me': () => reply(200, meOf('admin')), [`GET /api/w/${WS1}/transcription`]: () => reply(200, TR) });
    render(<App />);
    expect(await screen.findByText(/managed by a server administrator, in Administration \(\/admin\)/)).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: 'Method' })).toBeTruthy();
    for (const name of ADMIN_CONTROLS) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.queryByLabelText('Program')).toBeNull();
  });

  it('a server admin keeps them', async () => {
    open('#/settings/transcription');
    const me = meOf('admin');
    server({ 'GET /api/auth/me': () => reply(200, { ...me, user: { ...me.user, isAdmin: true } }), [`GET /api/w/${WS1}/transcription`]: () => reply(200, TR) });
    render(<App />);
    expect(await screen.findByRole('button', { name: /^Install/ })).toBeTruthy();
    for (const name of ADMIN_CONTROLS) expect(screen.getByRole('button', { name })).toBeTruthy();
    expect(screen.queryByText(/managed by a server administrator/)).toBeNull();
  });
});

describe('budget-exceeded on a paid action', () => {
  it("shows the server's message as it is", async () => {
    open('#/');
    const msg = 'The monthly OpenAI budget of $20.00 is used up.';
    server({
      'GET /api/auth/me': () => reply(200, meOf('member')),
      [`GET /api/w/${WS1}/secrets`]: () => reply(200, [{ provider: 'openai', configured: true, source: 'workspace' }, { provider: 'elevenlabs', configured: false, source: null }]),
      [`POST /api/w/${WS1}/projects/acme/generate`]: () => reply(409, { code: 'budget-exceeded', error: msg }),
    });
    function Gate2() { return useSession().platform ? <GenerateDialog open onClose={() => {}} slug="acme" live={initialEventsState} /> : null; }
    render(<I18nProvider locale="en"><Gate2 /></I18nProvider>);
    await userEvent.type(await screen.findByLabelText('Description'), 'A blue plane');
    await userEvent.click(screen.getByRole('button', { name: 'Generate' }));
    expect((await screen.findByRole('alert')).textContent).toContain(msg);
  });
});
