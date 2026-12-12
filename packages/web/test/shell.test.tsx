import type { ApprovalRequest, DoctorCheck, JobSummary, ServerMessage, WorkspaceInfo } from '@motion-studio/shared';
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api.ts';
import { App } from '../src/App.tsx';
import { NOTIFY_APPROVALS_KEY } from '../src/shell/notify.ts';
import { useAttention } from '../src/shell/useAttention.ts';
import { Toasts } from '../src/ui/index.ts';
import { __resetToasts } from '../src/ui/toast.tsx';
import { setProbeMe, signedInMe, workspacePath } from './fixtures/me.ts';

// Every API call the old screens make resolves to "pending forever" unless a test sets it.
vi.mock('../src/api.ts', () => {
  const base: Record<string, unknown> = {};
  const api = new Proxy(base, {
    get: (t, k: string) => (t[k] ??= vi.fn(() => new Promise(() => {}))),
  });
  return { ApiError: class extends Error {}, api };
});

/* A controllable Web Animations stub (as in ui-overlay.test.tsx): page transitions stay "in flight" until finished. */
class FakeAnim {
  cancelled = false;
  done = false;
  finished: Promise<unknown>;
  private res!: () => void;
  private rej!: () => void;
  constructor(readonly holds: boolean) {
    this.finished = new Promise((r, j) => { this.res = () => r(undefined); this.rej = () => j(new Error('cancelled')); });
    this.finished.catch(() => {});
  }
  cancel() { if (!this.cancelled && !this.done) { this.cancelled = true; this.rej(); } }
  finish() { this.done = true; this.res(); }
}
const live = new Map<Element, FakeAnim[]>();
const origAnimate = Element.prototype.animate;
const origGetAnimations = Element.prototype.getAnimations;
function stubAnimations() {
  Element.prototype.animate = function (this: Element, _f: Keyframe[], opts: KeyframeAnimationOptions) {
    const fake = new FakeAnim(opts.fill === 'forwards');
    live.set(this, [...(live.get(this) ?? []), fake]);
    return fake as unknown as Animation;
  } as never;
  Element.prototype.getAnimations = function (this: Element) {
    return (live.get(this) ?? []).filter((a) => !a.cancelled && (!a.done || a.holds)) as unknown as Animation[];
  } as never;
}
const finishAll = async () => {
  await act(async () => { for (const list of live.values()) for (const a of list) if (!a.cancelled && !a.done) a.finish(); });
};

const okChecks: DoctorCheck[] = [{ id: 'git', label: 'Git', ok: true, required: true, message: 'ok' }];
const settings = { schemaVersion: 1 as const, maxConcurrentJobs: 2, expertMode: false, theme: 'system' as const, model: null, sandboxMode: 'auto' as const, extraAllowedDomains: [] as string[], confirmPaidProviders: true, autoApproveSandboxed: true, exportNamePattern: '{title}-{format}-v{v}', agentLiveInput: false, agentInterrupt: false };
const project = (slug: string, name: string) => ({ slug, ok: true as const, project: { schemaVersion: 1 as const, name, description: '', createdAt: '2026-10-01T10:00:00.000Z', updatedAt: '2026-10-01T10:00:00.000Z', linkedCodebases: [] } });

const approval = (id: string, title = `Richiesta ${id}`): ApprovalRequest => ({
  id, jobId: 'j1', projectSlug: 'acme', creativeSlug: 'lancio', kind: 'tool', title, detail: 'ls -la', toolName: 'Bash', alwaysRule: null, explanation: null, agentReason: null,
  createdAt: '2026-10-08T10:00:00.000Z', expiresAt: '2026-10-08T10:10:00.000Z',
});
const job = (id: string, state: JobSummary['state'], label: string, finishedAt?: string): JobSummary => ({
  id, key: `acme/${id}`, kind: 'creative', label, state, createdAt: '2026-10-08T10:00:00.000Z', ...(finishedAt ? { finishedAt } : {}),
});

let sockets: FakeEventsSocket[] = [];
class FakeEventsSocket {
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: unknown; onerror: unknown;
  constructor() { sockets.push(this); }
  close() {}
}
const send = (msg: ServerMessage) => act(() => sockets.at(-1)!.onmessage!({ data: JSON.stringify(msg) }));

type Bridge = { notify: ReturnType<typeof vi.fn>; setBadge: ReturnType<typeof vi.fn> };
function desktopBridge(): Bridge {
  const b = { isDesktop: true, platform: 'darwin', pickFolder: async () => null, revealPath: async () => {}, notify: vi.fn(async () => {}), setBadge: vi.fn(async () => {}) };
  (window as unknown as { motionStudio: unknown }).motionStudio = b;
  return b;
}

async function startApp() {
  vi.stubGlobal('WebSocket', FakeEventsSocket);
  vi.mocked(api.getDoctor).mockResolvedValue(okChecks);
  vi.mocked(api.getWorkspace).mockResolvedValue({ path: '/w', settings, error: null } as WorkspaceInfo);
  vi.mocked(api.listProjects).mockResolvedValue([project('acme', 'Acme'), project('bravo', 'Bravo Studio')]);
  vi.mocked(api.listCreatives).mockResolvedValue([]);
  render(<App />);
  return screen.findByRole('button', { name: /^Attività/ });
}

let platform: ReturnType<typeof vi.spyOn> | null = null;
/** navigator.platform for the ⌘K / Ctrl+K choice. */
function onPlatform(name: 'MacIntel' | 'Win32') { platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(name); }
const snapshot = (approvals: ApprovalRequest[]): ServerMessage => ({ type: 'snapshot', jobs: [], approvals, locale: 'it', languageSetting: 'system', systemLocale: 'it' });

beforeEach(() => {
  sockets = [];
  // A workspace admin: every request calls for their attention, and they see the whole account menu.
  setProbeMe(signedInMe({ role: 'admin' }));
  history.replaceState(null, '', workspacePath('#/'));
  document.title = 'Motion Studio';
});
afterEach(() => {
  platform?.mockRestore();
  platform = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  delete (window as unknown as { motionStudio?: unknown }).motionStudio;
  localStorage.clear();
  __resetToasts();
  Element.prototype.animate = origAnimate;
  Element.prototype.getAnimations = origGetAnimations;
  live.clear();
  history.replaceState(null, '', '/');
});

describe('top bar bell', () => {
  it('counts the pending approvals: 2, then 1 after a decision', async () => {
    const bell = await startApp();
    send({ type: 'approval', approval: approval('a1') });
    send({ type: 'approval', approval: approval('a2') });
    expect(bell.getAttribute('aria-label')).toBe('Attività, 2 in attesa');
    expect(within(bell).getByText('2')).toBeTruthy();
    send({ type: 'approval_resolved', id: 'a1', decision: 'once' });
    expect(bell.getAttribute('aria-label')).toBe('Attività, 1 in attesa');
    expect(within(bell).getByText('1')).toBeTruthy();
    send({ type: 'approval_resolved', id: 'a2', decision: 'once' });
    expect(bell.getAttribute('aria-label')).toBe('Attività');
    expect(within(bell).queryByText(/\d/)).toBeNull();
  });

  it('shows "N running" from the active jobs and no theme switch', async () => {
    await startApp();
    expect(screen.queryByText(/in corso$/)).toBeNull();
    send({ type: 'job', job: job('j1', 'running', 'Lancio') });
    send({ type: 'job', job: job('j2', 'queued', 'Teaser') });
    expect(screen.getByRole('button', { name: '2 in corso' })).toBeTruthy();
    expect(screen.queryByRole('radiogroup', { name: 'Tema' })).toBeNull();
  });

  it("shows today's tokens: \"—\" until the day total arrives, then live, and opens Settings → Usage", async () => {
    vi.mocked(api.getUsage).mockResolvedValue({ from: '', to: '', total: { tokens: { input: 38_000, output: 200, cacheRead: 5_000_000, cacheWrite: 40 }, costUsd: 1 }, byDay: [], byProject: [], byKind: [], paid: { costUsd: 0, calls: 0, byDay: [], byService: [], byKind: [], byProject: [] }, trackedSince: null, billing: 'subscription', utcOffsetMinutes: 0 });
    await startApp();
    const tokens = screen.getByRole('button', { name: 'Token usati oggi: —. Apri Utilizzo' });
    expect(tokens.textContent).toBe('— token');
    await act(async () => { sockets.at(-1)!.onmessage!({ data: JSON.stringify(snapshot([])) }); });
    expect(tokens.textContent).toBe('38,2k token'); // cache reads are not in the total
    send({ type: 'agent', jobId: 'j1', event: { kind: 'usage', live: true, tokens: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: null } });
    expect(tokens.textContent).toBe('39,2k token');
    fireEvent.click(tokens);
    expect(location.hash).toBe('#/settings/usage');
  });

  it('keeps one bell with the right count when an approval arrives while the page changes', async () => {
    stubAnimations();
    const bridge = desktopBridge();
    const bell = await startApp();
    await finishAll();
    act(() => {
      history.replaceState(null, '', workspacePath('#/settings/general'));
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    // Mid-transition: the leaving and the entering page are both on stage.
    expect(document.querySelectorAll('.ms-main > .ms-stage > .ms-page')).toHaveLength(2);
    send({ type: 'approval', approval: approval('a1') });
    send({ type: 'approval', approval: approval('a1') }); // the same event again (e.g. a replay after reconnect)
    expect(screen.getAllByRole('button', { name: /^Attività/ })).toHaveLength(1);
    expect(screen.getByRole('button', { name: /^Attività/ })).toBe(bell);
    expect(bell.getAttribute('aria-label')).toBe('Attività, 1 in attesa');
    // A second navigation before the first one finished.
    act(() => {
      history.replaceState(null, '', workspacePath('#/'));
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    send({ type: 'snapshot', jobs: [], approvals: [approval('a1')], locale: 'it', languageSetting: 'system', systemLocale: 'it' });
    await finishAll();
    expect(document.querySelectorAll('.ms-main > .ms-stage > .ms-page')).toHaveLength(1);
    expect(document.querySelectorAll('.ms-main > .ms-stage > .ms-page[data-page-active]')).toHaveLength(1);
    expect(bell.getAttribute('aria-label')).toBe('Attività, 1 in attesa');
    expect(bridge.notify).toHaveBeenCalledTimes(1);
    expect(document.title).toBe('(1) Motion Studio');
    expect(bridge.setBadge).toHaveBeenLastCalledWith(1);
  });
});

describe('approval toast', () => {
  it('Review opens the creative of the request, or the activity center when there is none', async () => {
    await startApp();
    send({ type: 'approval', approval: approval('a1') });
    await userEvent.click(screen.getByRole('button', { name: 'Rivedi' }));
    expect(location.hash).toBe('#/p/acme/c/lancio');
    send({ type: 'approval', approval: { ...approval('a2', 'Usare un servizio a pagamento'), creativeSlug: null } });
    await userEvent.click(screen.getByRole('button', { name: 'Rivedi' }));
    const tabs = await screen.findByRole('tablist', { name: 'Sezioni attività' });
    expect(within(tabs).getByRole('tab', { selected: true }).textContent).toContain('Serve a te');
  });

  it('goes away when the request is handled elsewhere', async () => {
    await startApp();
    send({ type: 'approval', approval: approval('a1') });
    expect(screen.getByRole('button', { name: 'Rivedi' })).toBeTruthy();
    send({ type: 'approval_resolved', id: 'a1', decision: 'deny' });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Rivedi' })).toBeNull());
  });

  it('bounces the bell badge when the count grows (T8)', async () => {
    stubAnimations();
    const bell = await startApp();
    send({ type: 'approval', approval: approval('a1') });
    const badge = within(bell).getByText('1');
    expect(live.get(badge)?.length).toBe(1);
    send({ type: 'approval_resolved', id: 'a1', decision: 'once' });
    send({ type: 'approval', approval: approval('a2') });
    expect(live.get(within(bell).getByText('1'))?.length).toBe(1);
  });
});

describe('activity center', () => {
  it('opens from the bell with the Needs you, Running and Done tabs', async () => {
    const bell = await startApp();
    send({ type: 'approval', approval: approval('a1', 'Eseguire un comando') });
    send({ type: 'job', job: job('j1', 'running', 'Lancio estivo') });
    send({ type: 'job', job: job('j2', 'succeeded', 'Teaser autunno', '2026-10-08T10:05:00.000Z') });
    send({ type: 'job', job: job('j3', 'failed', 'Spot inverno', '2026-10-08T10:06:00.000Z') });
    await userEvent.click(bell);
    const tabs = screen.getByRole('tablist', { name: 'Sezioni attività' });
    const [needs, running, done] = within(tabs).getAllByRole('tab');
    expect(needs!.textContent).toContain('Serve a te');
    expect(running!.textContent).toContain('In corso');
    expect(done!.textContent).toContain('Finiti');
    expect(needs!.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('group', { name: 'Eseguire un comando' })).toBeTruthy();
    await userEvent.click(running!);
    expect(screen.getByText('Lancio estivo')).toBeTruthy();
    await userEvent.click(done!);
    const doneItems = screen.getAllByRole('listitem').map((li) => li.textContent);
    expect(doneItems[0]).toContain('Spot inverno'); // newest first
    expect(doneItems[1]).toContain('Teaser autunno');
  });

  it('opens on Running when nothing needs the user, with designed empty states', async () => {
    const bell = await startApp();
    await userEvent.click(bell);
    const tabs = screen.getByRole('tablist', { name: 'Sezioni attività' });
    expect(within(tabs).getByRole('tab', { selected: true }).textContent).toContain('In corso');
    expect(screen.getByText('Niente in corso')).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('tablist', { name: 'Sezioni attività' })).toBeNull());
  });

  it('keeps at most the last 20 results', async () => {
    const bell = await startApp();
    for (let i = 0; i < 25; i++) send({ type: 'job', job: job(`d${i}`, 'succeeded', `Lavoro ${i}`, `2026-10-08T10:${String(i).padStart(2, '0')}:00.000Z`) });
    await userEvent.click(bell);
    await userEvent.click(screen.getByRole('tab', { name: /Finiti/ }));
    expect(screen.getAllByRole('listitem')).toHaveLength(20);
    expect(screen.getByText('Lavoro 24')).toBeTruthy();
    expect(screen.queryByText('Lavoro 4')).toBeNull();
  });
});

describe('useAttention', () => {
  const Probe = ({ list }: { list: ApprovalRequest[] }) => { useAttention(list.length, list); return <Toasts />; };

  it('a click on the desktop notification runs the same Review as the toast (D1)', () => {
    const bridge = desktopBridge() as Bridge & { onAttentionClick?: (cb: () => void) => () => void };
    let click: (() => void) | null = null;
    const off = vi.fn();
    bridge.onAttentionClick = (cb) => { click = cb; return off; };
    const onReview = vi.fn();
    const Reviewing = ({ list }: { list: ApprovalRequest[] }) => { useAttention(list.length, list, { onReview }); return null; };
    const { rerender, unmount } = render(<Reviewing list={[]} />);
    expect(click).not.toBeNull();
    // Nothing pending: a click (e.g. on a "creative ready" banner) reviews nothing.
    act(() => click!());
    expect(onReview).not.toHaveBeenCalled();
    const a1 = approval('a1', 'Eseguire un comando');
    const a2 = { ...approval('a2', 'Leggere una pagina'), createdAt: '2026-10-08T10:01:00.000Z' };
    rerender(<Reviewing list={[a1]} />);
    rerender(<Reviewing list={[a1, a2]} />);
    expect(bridge.notify).toHaveBeenCalledTimes(2);
    act(() => click!());
    expect(onReview).toHaveBeenLastCalledWith(a2); // the request the last notification announced
    rerender(<Reviewing list={[a1]} />);
    act(() => click!());
    expect(onReview).toHaveBeenLastCalledWith(a1); // gone: the oldest pending one
    unmount();
    expect(off).toHaveBeenCalled();
  });

  it('updates title and badge, notifies once per new approval and shows a Review toast', () => {
    const bridge = desktopBridge();
    const { rerender } = render(<Probe list={[]} />);
    expect(document.title).toBe('Motion Studio');
    expect(bridge.setBadge).toHaveBeenLastCalledWith(0);
    rerender(<Probe list={[approval('a1', 'Eseguire un comando')]} />);
    expect(document.title).toBe('(1) Motion Studio');
    expect(bridge.setBadge).toHaveBeenLastCalledWith(1);
    expect(bridge.notify).toHaveBeenCalledTimes(1);
    expect(bridge.notify).toHaveBeenCalledWith({ title: 'Motion Studio: serve la tua approvazione', body: 'Eseguire un comando', sound: true });
    expect(screen.getByRole('button', { name: 'Rivedi' })).toBeTruthy();
    // The same id again (a repeated event): no second notification.
    rerender(<Probe list={[{ ...approval('a1', 'Eseguire un comando') }]} />);
    expect(bridge.notify).toHaveBeenCalledTimes(1);
    rerender(<Probe list={[]} />);
    expect(document.title).toBe('Motion Studio');
    expect(bridge.setBadge).toHaveBeenLastCalledWith(0);
  });

  it('clips notification texts to the 200 characters the main process accepts', () => {
    const bridge = desktopBridge();
    const { rerender } = render(<Probe list={[]} />);
    rerender(<Probe list={[approval('a1', 'x'.repeat(300))]} />);
    const sent = bridge.notify.mock.calls[0]![0] as { title: string; body: string };
    expect(sent.body).toHaveLength(200);
    expect(sent.body.endsWith('…')).toBe(true);
    expect(sent.title).toBe('Motion Studio: serve la tua approvazione');
  });

  it('resets the title and clears the badge on unmount', () => {
    const bridge = desktopBridge();
    const { unmount } = render(<Probe list={[approval('a1'), approval('a2')]} />);
    expect(document.title).toBe('(2) Motion Studio');
    unmount();
    expect(document.title).toBe('Motion Studio');
    expect(bridge.setBadge).toHaveBeenLastCalledWith(0);
  });

  it('passes sound: false when the sound setting is off', () => {
    localStorage.setItem('motion-studio.notifySound', 'false');
    const bridge = desktopBridge();
    const { rerender } = render(<Probe list={[]} />);
    rerender(<Probe list={[approval('a1')]} />);
    expect(bridge.notify).toHaveBeenCalledWith({ title: 'Motion Studio: serve la tua approvazione', body: 'Richiesta a1', sound: false });
  });

  it('respects notifyApprovals = false but still updates title and badge', () => {
    localStorage.setItem(NOTIFY_APPROVALS_KEY, 'false');
    const bridge = desktopBridge();
    const { rerender } = render(<Probe list={[]} />);
    rerender(<Probe list={[approval('a1')]} />);
    expect(bridge.notify).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Rivedi' })).toBeNull();
    expect(document.title).toBe('(1) Motion Studio');
    expect(bridge.setBadge).toHaveBeenLastCalledWith(1);
  });

  it('sums several arrivals into one notification', () => {
    const bridge = desktopBridge();
    const { rerender } = render(<Probe list={[]} />);
    rerender(<Probe list={[approval('a1'), approval('a2'), approval('a3')]} />);
    expect(bridge.notify).toHaveBeenCalledTimes(1);
    expect(bridge.notify).toHaveBeenCalledWith({ title: 'Motion Studio: serve la tua approvazione', body: '3 approvazioni in attesa', sound: true });
  });

  it('falls back to the web Notification API when granted and the page is hidden', () => {
    const made: unknown[] = [];
    class FakeNotification { static permission = 'granted'; constructor(title: string, o: { body: string }) { made.push([title, o.body]); } }
    vi.stubGlobal('Notification', FakeNotification);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    try {
      const { rerender } = renderHook(({ list }) => useAttention(list.length, list), { initialProps: { list: [] as ApprovalRequest[] } });
      rerender({ list: [approval('a1', 'Eseguire un comando')] });
      expect(made).toEqual([['Motion Studio: serve la tua approvazione', 'Eseguire un comando']]);
    } finally {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    }
  });

  it('notifies on the web when the page is visible but not focused, not when focused', () => {
    const made: unknown[] = [];
    class FakeNotification { static permission = 'granted'; constructor(title: string) { made.push(title); } }
    vi.stubGlobal('Notification', FakeNotification);
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    try {
      const { rerender } = renderHook(({ list }) => useAttention(list.length, list), { initialProps: { list: [] as ApprovalRequest[] } });
      rerender({ list: [approval('a1')] });
      expect(made).toHaveLength(0);
      focus.mockReturnValue(false);
      rerender({ list: [approval('a1'), approval('a2')] });
      expect(made).toHaveLength(1);
    } finally { focus.mockRestore(); }
  });

  it('survives a desktop bridge that rejects', async () => {
    const bridge = desktopBridge();
    bridge.notify.mockRejectedValue(new Error('denied'));
    bridge.setBadge.mockRejectedValue(new Error('denied'));
    const { rerender } = render(<Probe list={[]} />);
    rerender(<Probe list={[approval('a1')]} />);
    await act(async () => {});
    expect(document.title).toBe('(1) Motion Studio');
  });
});

describe('command palette', () => {
  it('opens with ⌘K on Mac, filters and navigates with Enter', async () => {
    onPlatform('MacIntel');
    await startApp();
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    const dialog = await screen.findByRole('dialog', { name: 'Vai a' });
    const input = within(dialog).getByRole('combobox');
    await waitFor(() => expect(within(dialog).getByRole('option', { name: /Bravo Studio/ })).toBeTruthy());
    await userEvent.type(input, 'brav');
    expect(within(dialog).getAllByRole('option')).toHaveLength(1);
    await userEvent.keyboard('{Enter}');
    expect(location.hash).toBe('#/p/bravo');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Vai a' })).toBeNull());
  });

  it('opens with Ctrl+K off Mac, moves with the arrows and lists pages', async () => {
    onPlatform('Win32');
    await startApp();
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const dialog = await screen.findByRole('dialog', { name: 'Vai a' });
    const all = within(dialog).getAllByRole('option');
    expect(all[0]!.getAttribute('aria-selected')).toBe('true');
    await userEvent.keyboard('{ArrowDown}');
    expect(all[1]!.getAttribute('aria-selected')).toBe('true');
    expect(within(dialog).getByRole('combobox').getAttribute('aria-activedescendant')).toBe(all[1]!.id);
    await userEvent.keyboard('{ArrowUp}{ArrowUp}');
    expect(within(dialog).getAllByRole('option').at(-1)!.getAttribute('aria-selected')).toBe('true'); // wraps
    await userEvent.type(within(dialog).getByRole('combobox'), 'controllo');
    const options = within(dialog).getAllByRole('option');
    expect(options[0]!.textContent).toContain('Controllo di sistema');
    expect(options[0]!.getAttribute('aria-selected')).toBe('true');
    await userEvent.keyboard('{Enter}');
    expect(location.hash).toBe('#/settings/system');
  });

  it('shows a designed empty state and closes with Esc', async () => {
    onPlatform('Win32');
    await startApp();
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const dialog = await screen.findByRole('dialog', { name: 'Vai a' });
    await userEvent.type(within(dialog).getByRole('combobox'), 'zzzz');
    expect(within(dialog).queryAllByRole('option')).toHaveLength(0);
    expect(within(dialog).getByText('Nessun risultato per “zzzz”')).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Vai a' })).toBeNull());
    expect(location.hash).toBe('#/');
  });

  it('ignores Ctrl+K on Mac, Alt/Shift+K, key repeats and IME composition', async () => {
    onPlatform('MacIntel');
    await startApp();
    for (const init of [{ ctrlKey: true }, { metaKey: true, altKey: true }, { metaKey: true, shiftKey: true }, { metaKey: true, repeat: true }, { metaKey: true, isComposing: true }]) {
      fireEvent.keyDown(document, { key: 'k', ...init });
    }
    expect(screen.queryByRole('dialog', { name: 'Vai a' })).toBeNull();
    platform!.mockReturnValue('Win32');
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    expect(screen.queryByRole('dialog', { name: 'Vai a' })).toBeNull();
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(await screen.findByRole('dialog', { name: 'Vai a' })).toBeTruthy();
  });

  it('includes the creatives of visited projects', async () => {
    onPlatform('Win32');
    vi.mocked(api.listCreatives).mockImplementation(async () => []);
    await startApp();
    vi.mocked(api.listCreatives).mockResolvedValue([{ ok: true, slug: 'lancio', title: 'Lancio estivo', status: 'ready', formats: [], versions: 1, updatedAt: '2026-10-08T10:00:00.000Z', cover: null }]);
    act(() => { history.replaceState(null, '', workspacePath('#/p/acme')); window.dispatchEvent(new HashChangeEvent('hashchange')); });
    await waitFor(() => expect(api.listCreatives).toHaveBeenCalledWith('acme'));
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const dialog = await screen.findByRole('dialog', { name: 'Vai a' });
    await userEvent.type(within(dialog).getByRole('combobox'), 'lancio');
    await userEvent.keyboard('{Enter}');
    expect(location.hash).toBe('#/p/acme/c/lancio');
  });
});

describe('project bar', () => {
  it('shows the project switcher and the section tabs', async () => {
    history.replaceState(null, '', workspacePath('#/p/acme/brand'));
    await startApp();
    const switcher = await screen.findByRole('button', { name: 'Progetto Acme, cambia progetto' });
    const nav = screen.getByRole('navigation', { name: 'Sezioni progetto' });
    expect(within(nav).getByRole('link', { name: 'Brand' }).getAttribute('aria-current')).toBe('page');
    await userEvent.click(switcher);
    await userEvent.click(screen.getByRole('button', { name: /Bravo Studio/ }));
    expect(location.hash).toBe('#/p/bravo');
  });

  it('changes from Creatives to Brand in place with T2 (soft fade, 6 px lift)', async () => {
    history.replaceState(null, '', workspacePath('#/p/acme'));
    stubAnimations();
    const frames: string[] = [];
    const stubbed = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, f: Keyframe[], o: KeyframeAnimationOptions) {
      if (this.classList.contains('ms-page')) frames.push(String(f[0]?.transform ?? ''));
      return stubbed.call(this, f, o);
    } as never;
    await startApp();
    expect(await screen.findByText('Ancora nessuna creatività')).toBeTruthy();
    frames.length = 0;
    const nav = screen.getByRole('navigation', { name: 'Sezioni progetto' });
    await userEvent.click(within(nav).getByRole('link', { name: 'Brand' }));
    await waitFor(() => expect(location.hash).toBe('#/p/acme/brand'));
    // The project page stays (no T1 slide); its tab content enters from 6 px below, the old one fades out in place.
    await waitFor(() => expect(frames).toContain('translate(0px,6px) scale(1)'));
    expect(frames.some((t) => /translate\((-?16|24)px/.test(t))).toBe(false);
    await finishAll();
    expect(screen.queryByText('Ancora nessuna creatività')).toBeNull();
  });

  it('explains in the project settings when the project cannot be loaded', async () => {
    history.replaceState(null, '', workspacePath('#/p/acme/settings'));
    vi.mocked(api.getProject).mockRejectedValue(new Error('Progetto non trovato'));
    await startApp();
    expect((await screen.findByText(/Impossibile caricare il progetto/)).textContent).toBe('Impossibile caricare il progetto: Progetto non trovato');
  });

  it('opens the account menu with Settings and System check, and no Replay setup', async () => {
    await startApp();
    await userEvent.click(screen.getByRole('button', { name: 'Menu account' }));
    expect(screen.queryByRole('button', { name: 'Rifai la configurazione' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Controllo di sistema' }));
    expect(location.hash).toBe('#/settings/system');
  });
});

describe('startup policy', () => {
  it('sums the requests already waiting into one toast, without a native notification', async () => {
    const bridge = desktopBridge();
    await startApp();
    send(snapshot([approval('a1'), approval('a2')]));
    expect(bridge.notify).not.toHaveBeenCalled();
    expect(screen.getByText('2 richieste hanno bisogno di te')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Rivedi' })).toHaveLength(1);
    expect(document.title).toBe('(2) Motion Studio');
    expect(bridge.setBadge).toHaveBeenLastCalledWith(2);
    // A later arrival is a real one.
    send({ type: 'approval', approval: approval('a3', 'Scaricare un font') });
    expect(bridge.notify).toHaveBeenCalledTimes(1);
    expect(bridge.notify).toHaveBeenCalledWith({ title: 'Motion Studio: serve la tua approvazione', body: 'Scaricare un font', sound: true });
    // A reconnection while requests were known: the new one in the snapshot is an arrival, the known ones are not.
    send(snapshot([approval('a1'), approval('a2'), approval('a3'), approval('a4', 'Usare internet')]));
    expect(bridge.notify).toHaveBeenCalledTimes(2);
    expect(bridge.notify).toHaveBeenLastCalledWith({ title: 'Motion Studio: serve la tua approvazione', body: 'Usare internet', sound: true });
  });

  it('treats a reconnection with nothing known before as a restore (singular toast)', async () => {
    const bridge = desktopBridge();
    await startApp();
    send(snapshot([]));
    send(snapshot([approval('a1')]));
    expect(bridge.notify).not.toHaveBeenCalled();
    expect(screen.getByText('1 richiesta ha bisogno di te')).toBeTruthy();
    expect(document.title).toBe('(1) Motion Studio');
  });
});

describe('activity center requests', () => {
  it('switches tab when asked while already open', async () => {
    const bell = await startApp();
    send({ type: 'approval', approval: approval('a1') });
    send({ type: 'job', job: job('j1', 'running', 'Lancio estivo') });
    await userEvent.click(bell);
    const tabs = screen.getByRole('tablist', { name: 'Sezioni attività' });
    expect(within(tabs).getByRole('tab', { selected: true }).textContent).toContain('Serve a te');
    // A click without the pointer-down that would close the popover first (as a keyboard activation).
    fireEvent.click(screen.getByRole('button', { name: '1 in corso' }));
    expect(within(screen.getByRole('tablist', { name: 'Sezioni attività' })).getByRole('tab', { selected: true }).textContent).toContain('In corso');
    expect(screen.getByText('Lancio estivo')).toBeTruthy();
  });
});

describe('new project from the switcher', () => {
  it('goes to Projects and focuses the name field', async () => {
    history.replaceState(null, '', workspacePath('#/p/acme'));
    await startApp();
    await userEvent.click(await screen.findByRole('button', { name: 'Progetto Acme, cambia progetto' }));
    await userEvent.click(screen.getByRole('button', { name: 'Nuovo progetto' }));
    expect(location.hash).toBe('#/');
    await waitFor(() => expect(document.activeElement?.id).toBe('new-project'));
  });
});

describe('integrated desktop title bar', () => {
  const css = (file: string) => readFileSync(resolvePath(import.meta.dirname, '../src', file), 'utf8');
  /** The selector list of the rule that sets `-webkit-app-region: <value>` and mentions `anchor`. */
  const regionSelector = (file: string, value: 'drag' | 'no-drag', anchor: string) => {
    const re = new RegExp(`([^{}]+)\\{[^}]*-webkit-app-region:\\s*${value}\\s*;?[^}]*\\}`, 'g');
    for (const m of css(file).matchAll(re)) {
      const sel = m[1]!.replace(/\/\*[^*]*\*\//g, '').trim();
      if (sel.includes(anchor)) return sel;
    }
    throw new Error(`no ${value} rule for ${anchor} in ${file}`);
  };
  type FullscreenBridge = { fullscreen(v: boolean): void; off: ReturnType<typeof vi.fn> };
  function titleBridge(platform: string): FullscreenBridge {
    let cb: ((v: boolean) => void) | null = null;
    const off = vi.fn(() => { cb = null; });
    (window as unknown as { motionStudio: unknown }).motionStudio = {
      isDesktop: true, platform, pickFolder: async () => null, revealPath: async () => {},
      onFullscreenChange: (fn: (v: boolean) => void) => { cb = fn; return off; },
    };
    return { fullscreen: (v) => act(() => cb?.(v)), off };
  }
  const bar = () => document.querySelector('header.ms-topbar')!;

  it('web: no change (no drag region, no padding classes)', async () => {
    await startApp();
    expect(bar().className).toBe('ms-topbar');
  });

  it('macOS: the bar is a drag region with room for the traffic lights, dropped in full screen', async () => {
    const b = titleBridge('darwin');
    await startApp();
    expect(bar().classList).toContain('ms-titlebar');
    expect(bar().classList).toContain('ms-tb-mac');
    expect(bar().classList).not.toContain('ms-tb-overlay');
    b.fullscreen(true);
    expect(bar().classList).toContain('ms-titlebar');
    expect(bar().classList).not.toContain('ms-tb-mac');
    b.fullscreen(false);
    expect(bar().classList).toContain('ms-tb-mac');
  });

  it('Windows and Linux: room on the right for the window controls overlay, dropped in full screen', async () => {
    const b = titleBridge('win32');
    await startApp();
    expect(bar().classList).toContain('ms-titlebar');
    expect(bar().classList).toContain('ms-tb-overlay');
    expect(bar().classList).not.toContain('ms-tb-mac');
    b.fullscreen(true);
    expect(bar().classList).toContain('ms-titlebar');
    expect(bar().classList).not.toContain('ms-tb-overlay');
    b.fullscreen(false);
    expect(bar().classList).toContain('ms-tb-overlay');
  });

  it('a reload in full screen renders its first frame without the padding (seeded synchronously)', async () => {
    const { titleBarClass } = await import('../src/titleBar.ts');
    expect(titleBarClass('darwin', true)).toBe('ms-titlebar');
    expect(titleBarClass('linux', true)).toBe('ms-titlebar');
    (window as unknown as { motionStudio: unknown }).motionStudio = {
      isDesktop: true, platform: 'darwin', pickFolder: async () => null, revealPath: async () => {}, isFullscreen: () => true,
      // The subscription says nothing yet: only the synchronous state can avoid the padding.
      onFullscreenChange: () => () => {},
    };
    const { useTitleBarClass } = await import('../src/titleBar.ts');
    const seen: string[] = [];
    // The very first render (no effect has run).
    function Probe() { seen.push(useTitleBarClass()); return null; }
    render(<Probe />);
    expect(seen[0]).toBe('ms-titlebar');
  });

  it('screens without a top bar (boot) get a drag strip on the desktop only', async () => {
    const { DragStrip } = await import('../src/shell/DragStrip.tsx');
    const web = render(<DragStrip />);
    expect(web.container.innerHTML).toBe('');
    web.unmount();
    titleBridge('win32');
    render(<DragStrip />);
    const strip = document.querySelector('.ms-drag-strip')!;
    expect(strip.classList).toContain('ms-titlebar');
    expect(strip.getAttribute('aria-hidden')).toBe('true');
    expect(css('shell/shell.css')).toMatch(/\.ms-drag-strip \{[^}]*position: fixed;[^}]*height: 52px/);
    const app = css('App.tsx');
    expect(app).not.toContain('Pairing');
    expect(app).toMatch(/<DragStrip \/><div className="ms-boot">/);
  });

  it('the project tabs scroller is no-drag (trackpad scrolling of overflowing tabs)', () => {
    const noDrag = regionSelector('shell/shell.css', 'no-drag', '.ms-titlebar');
    expect(noDrag).toContain('.ms-titlebar .ms-topbar-tabs');
  });

  it('the Welcome bar takes the overlay colour (--panel) and the bar border on the desktop', () => {
    expect(css('screens/welcome.css')).toMatch(/\.ms-welcome-top\.ms-titlebar \{[^}]*background: var\(--panel\);[^}]*border-bottom: 1px solid var\(--line\)/);
  });

  it('CSS: the bar drags, the left padding clears the traffic lights, the right one the overlay', () => {
    expect(regionSelector('shell/shell.css', 'drag', '.ms-titlebar')).toBe('.ms-titlebar');
    expect(css('shell/shell.css')).toMatch(/\.ms-titlebar\.ms-tb-mac \{[^}]*--ms-tb-mac-inset: 94px; padding-left: var\(--ms-tb-mac-inset\)/);
    expect(css('shell/shell.css')).toMatch(/\.ms-titlebar\.ms-tb-overlay \{[^}]*padding-right: [^;]*env\(titlebar-area-width/);
  });

  it('every interactive element of every bar is no-drag (project bar, creative bar with its slots)', async () => {
    titleBridge('darwin');
    const noDrag = regionSelector('shell/shell.css', 'no-drag', '.ms-titlebar');
    history.replaceState(null, '', workspacePath('#/p/acme/brand'));
    await startApp();
    await screen.findByRole('button', { name: 'Progetto Acme, cambia progetto' });
    const check = () => {
      const interactive = bar().querySelectorAll('button, a, input, select, textarea, [tabindex], [role="button"]');
      expect(interactive.length).toBeGreaterThan(4);
      for (const el of interactive) expect(el.matches(noDrag), el.outerHTML.slice(0, 80)).toBe(true);
    };
    check();
    // A page's own controls portalled into the creative bar's slots (version menu, Export) are covered too.
    act(() => {
      history.replaceState(null, '', workspacePath('#/p/acme/c/lancio'));
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(document.querySelector('.ms-bar-end')).toBeTruthy());
    const slotted = document.createElement('button');
    document.querySelector('.ms-bar-end')!.appendChild(slotted);
    expect(slotted.matches(noDrag)).toBe(true);
    check();
  });

  it('popovers and modals are portalled out of the bar and never drag (a drag region swallows clicks)', async () => {
    titleBridge('darwin');
    await startApp();
    await userEvent.click(screen.getByRole('button', { name: 'Menu account' }));
    const pop = document.querySelector('.ms-pop')!;
    expect(pop.closest('.ms-titlebar')).toBeNull();
    const overlays = regionSelector('ui/ui.css', 'no-drag', '.ms-pop');
    for (const cls of ['.ms-pop', '.ms-modal', '.ms-toasts']) expect(overlays).toContain(cls);
    expect(pop.matches(overlays)).toBe(true);
  });

  it('unsubscribes from the full-screen signal when the bar goes away', async () => {
    const b = titleBridge('darwin');
    await startApp();
    cleanup();
    expect(b.off).toHaveBeenCalled();
  });
});

describe('title bar theme (desktop)', () => {
  type MQ = { matches: boolean; listeners: Set<() => void>; addEventListener(t: string, l: () => void): void; removeEventListener(t: string, l: () => void): void };
  let mq: MQ;
  beforeEach(() => {
    mq = { matches: false, listeners: new Set(), addEventListener(_t, l) { this.listeners.add(l); }, removeEventListener(_t, l) { this.listeners.delete(l); } };
    vi.stubGlobal('matchMedia', vi.fn(() => mq));
  });
  afterEach(() => { document.documentElement.removeAttribute('data-theme'); });

  it('reports the resolved theme: system, then forced, deduplicated; stops on unsubscribe', async () => {
    const { watchTitleBarTheme } = await import('../src/titleBar.ts');
    const setTitleBarTheme = vi.fn(async () => {});
    (window as unknown as { motionStudio: unknown }).motionStudio = { isDesktop: true, platform: 'win32', pickFolder: async () => null, revealPath: async () => {}, setTitleBarTheme };
    const stop = watchTitleBarTheme();
    expect(setTitleBarTheme).toHaveBeenLastCalledWith('light');
    mq.matches = true;
    for (const l of mq.listeners) l();
    expect(setTitleBarTheme).toHaveBeenLastCalledWith('dark');
    document.documentElement.setAttribute('data-theme', 'light');
    await waitFor(() => expect(setTitleBarTheme).toHaveBeenLastCalledWith('light'));
    document.documentElement.setAttribute('data-theme', 'dark');
    await waitFor(() => expect(setTitleBarTheme).toHaveBeenLastCalledWith('dark'));
    const n = setTitleBarTheme.mock.calls.length;
    document.documentElement.removeAttribute('data-theme'); // system, and the system is dark: same theme, not sent again
    await new Promise((r) => setTimeout(r, 0));
    expect(setTitleBarTheme).toHaveBeenCalledTimes(n);
    stop();
    expect(mq.listeners.size).toBe(0);
    document.documentElement.setAttribute('data-theme', 'light');
    await new Promise((r) => setTimeout(r, 0));
    expect(setTitleBarTheme).toHaveBeenCalledTimes(n);
  });

  it('does nothing in the browser or with an older desktop build', async () => {
    const { watchTitleBarTheme } = await import('../src/titleBar.ts');
    expect(() => watchTitleBarTheme()()).not.toThrow();
    (window as unknown as { motionStudio: unknown }).motionStudio = { isDesktop: true, platform: 'darwin', pickFolder: async () => null, revealPath: async () => {} };
    expect(() => watchTitleBarTheme()()).not.toThrow();
    expect(mq.listeners.size).toBe(0);
  });

  it('a refused theme call never surfaces as an unhandled rejection', async () => {
    const { watchTitleBarTheme } = await import('../src/titleBar.ts');
    const setTitleBarTheme = vi.fn(() => Promise.reject(new Error('Invalid request')));
    (window as unknown as { motionStudio: unknown }).motionStudio = { isDesktop: true, platform: 'linux', pickFolder: async () => null, revealPath: async () => {}, setTitleBarTheme };
    const stop = watchTitleBarTheme();
    await new Promise((r) => setTimeout(r, 0));
    expect(setTitleBarTheme).toHaveBeenCalledWith('light');
    stop();
  });
});
