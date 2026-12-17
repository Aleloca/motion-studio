/**
 * Server phase 4, Task 9 (spec §9, §11): locks in the page. A member who opens a creative takes its lock; whoever does not
 * hold it sees the screen read-only and live, with who edits and since when, and may ask to take over; the holder answers
 * Cedi / Tengo io within 2 minutes. A viewer never asks for a lock. The brand screen takes the project's lock. A change
 * refused with 423 names the holder.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DEFAULT_FORMATS, EMPTY_BRAND_KIT, PROJECT_LOCK_SCOPE, type CreativeDetail, type LockView, type VersionEntry } from '@motion-studio/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventsState } from '../src/eventsReducer.ts';
import type { Shell } from '../src/shell/ShellContext.tsx';
import { I18nProvider } from '../src/i18n.tsx';
import { AUTO_PASS_LEAD_MS, LOCK_FLUSH_MS, LiveLocksProvider, LockProvider, TAKEOVER_ANSWER_MS, useCreativeLock, useLockFlush } from '../src/platform/locks.tsx';
import { eventsReducer } from '../src/eventsReducer.ts';
import { editorReducer, initialEditorState } from '../src/screens/subtitles/subtitlesModel.ts';
import { Modal } from '../src/ui/index.ts';
import { useEffect, useReducer, useState } from 'react';
import { RoleProvider, useReadOnly, type WorkspaceRole } from '../src/platform/role.tsx';
import { resetSessionForTests } from '../src/platform/session.ts';
import { __resetToasts, getToasts } from '../src/ui/toast.tsx';

const WS = '11111111-2222-4333-8444-555555555555';
const BOB = { id: 'u-bob', email: 'bob@example.test', name: 'Bob', isAdmin: false, disabled: false, totpEnabled: true };
const MARCO = { userId: 'u-marco', name: 'Marco' };
const LUCA = { userId: 'u-luca', name: 'Luca' };

const at = '2026-10-08T10:00:00.000Z';
const version = (n: number): VersionEntry => ({ n, commit: 'c', sessionId: 's', status: 'complete', createdAt: at, request: 'Dal brief', outputs: [{ format: 'instagram-post-1x1', file: 'post.png', width: 1080, height: 1080, durationSec: null, verified: true, preview: null }], problems: [], tools: [], renderCommand: null, basedOn: null });
const detail: CreativeDetail = {
  slug: 'lancio', jobKey: 'creative:/w:acme:lancio', versions: [version(1)],
  creative: {
    schemaVersion: 1, title: 'Lancio estivo', status: 'ready', error: null, createdAt: at, updatedAt: at, resumeFrom: null, linkedCodebases: [],
    brief: { goal: 'Mostrare la nuova app', message: 'Prenota', formats: ['instagram-post-1x1'], durationSec: 6, assets: [], notes: '' },
  },
};
const overview = {
  kit: EMPTY_BRAND_KIT, kitError: null, guidelines: '# Acme', sourcesError: null, proposals: [], jobKey: 'brand:k', sources: [],
};

// The screens' API (only what they read); the lock calls go through `fetch`, stubbed below.
const api = {
  getFormats: vi.fn(async () => ({ presets: DEFAULT_FORMATS, error: null, path: '/x' })),
  getCreative: vi.fn(async () => detail),
  getConversation: vi.fn(async () => []),
  fileUrl: (s: string, c: string, rel: string) => `/f/${s}/${c}/${rel}`,
  listAssets: vi.fn(async () => ({ assets: [], error: null, unregistered: [] })),
  listReferences: vi.fn(async () => ({ references: [], error: null })),
  getUsage: vi.fn(async () => { throw new Error('offline'); }),
  getPinFrames: vi.fn(async () => ({ n: 1, expiresAt: new Date(Date.now() + 600_000).toISOString(), frames: [] })),
  getBrand: vi.fn(async () => structuredClone(overview)),
  getProject: vi.fn(async () => ({ slug: 'acme', project: { name: 'Acme' }, jobKey: 'k' })),
  projectFileUrl: (s: string, r: string) => `/f/${s}/${r}`,
  getProposalActivity: vi.fn(async () => ({ hasLog: false, truncated: false, entries: [] })),
  subtitleFile: vi.fn(async () => new Blob(['1\n00:00:00,000 --> 00:00:01,000\nCiao\n'])),
  prepareExport: vi.fn(async () => ({})),
  exportPicksJob: vi.fn(async () => ({})),
  saveSubtitleSet: vi.fn(async (..._a: unknown[]) => ({ hash: 'b'.repeat(64) })),
  subtitleSet: vi.fn(async () => ({ set: { cues: [] }, hash: 'a'.repeat(64) })),
  subtitles: vi.fn(async () => ({ sets: [{ lang: 'it', timingChanged: true, origin: 'transcription' }] })),
  startSubtitles: vi.fn(async () => ({})),
  addSubtitleLanguage: vi.fn(async () => ({})),
};
vi.mock('../src/api.ts', () => ({ api, ApiError: class extends Error { status = 0; } }));
const { CreativeCanvas } = await import('../src/screens/CreativeCanvas.tsx');
const { Brand } = await import('../src/screens/Brand.tsx');
const { TopBar } = await import('../src/shell/TopBars.tsx');
const { ShellContext } = await import('../src/shell/ShellContext.tsx');
const { StopMenu } = await import('../src/components/StopMenu.tsx');
const { ApprovalCard } = await import('../src/components/ApprovalCard.tsx');
const { ExportButton } = await import('../src/screens/ExportButton.tsx');
const { SubtitlesReadyCard } = await import('../src/components/SubtitlesReadyCard.tsx');
const realApi = await vi.importActual<typeof import('../src/api.ts')>('../src/api.ts');
const { useSubtitleSave, SAVE_DEBOUNCE_MS } = await import('../src/screens/subtitles/useSubtitleSave.ts');
const { CueList } = await import('../src/screens/subtitles/CueList.tsx');
const { VariantCard } = await import('../src/screens/variants/VariantCard.tsx');
const { ClaudeStatus } = await import('../src/platform/common.tsx');

const lockOf = (holder: { userId: string; name: string }, over: Partial<LockView> = {}): LockView => ({
  project: 'acme', scope: 'lancio', holder, since: Date.now() - 12 * 60_000 - 5_000, lastActiveAt: Date.now(), agentRunning: false, takeover: null, ...over,
});
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

interface Call { method: string; url: string; body: unknown; keepalive: boolean }
let calls: Call[];
/** What the lock routes answer: by default the lock is Marco's (423). */
let onLock: (method: string, path: string, body: Record<string, unknown>) => Response;

beforeEach(() => {
  calls = [];
  __resetToasts();
  resetSessionForTests();
  history.replaceState(null, '', `/w/${WS}/#/p/acme/c/lancio`);
  onLock = (method, path, body) => (method === 'GET' ? reply(200, [lockOf(MARCO)])
    : path === '/locks' && method === 'POST' ? reply(423, { code: 'locked', error: 'locked', lock: lockOf(MARCO, { scope: String(body.scope) }) })
      : reply(200, { ok: true }));
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    calls.push({ method, url, body, keepalive: Boolean(init?.keepalive) });
    if (url === '/api/auth/me') return reply(200, { user: BOB, workspaces: [{ id: WS, name: 'Acme', role: 'member' }], mustEnrollTotp: false, totpPending: false });
    const lock = new RegExp(`^/api/w/${WS}(/locks.*)$`).exec(url);
    if (lock) return onLock(method, lock[1]!, body);
    return reply(404, { error: 'not found' });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
});

const live = (): EventsState => ({ approvals: {}, jobs: {}, events: {}, creativeTicks: {}, projectTicks: {} } as unknown as EventsState);
const lockCalls = () => calls.filter((c) => c.url.includes('/locks'));
function view(node: React.ReactNode, role: WorkspaceRole, locks: Record<string, LockView> = {}) {
  const ui = (l: Record<string, LockView>, snapshots: number, n: React.ReactNode = node) => (
    <I18nProvider locale="it"><RoleProvider role={role}><LiveLocksProvider locks={l} snapshots={snapshots}>{n}</LiveLocksProvider></RoleProvider></I18nProvider>
  );
  let shown = locks;
  let snapshots = 1;
  let current = node;
  const r = render(ui(locks, snapshots));
  return {
    ...r,
    push: (l: Record<string, LockView>) => { shown = l; r.rerender(ui(l, snapshots, current)); },
    /** A reconnection: a new snapshot (the live locks the page kept stay as they were). */
    reconnect: () => { snapshots += 1; r.rerender(ui(shown, snapshots, current)); },
    /** Shows other children under the same providers (a page change). */
    show: (n: React.ReactNode) => { current = n; r.rerender(ui(shown, snapshots, n)); },
  };
}
/** The creative screen with its bar (the title and its rename live there), as the app shell shows it. */
function Canvas() {
  const l = live();
  const shell = {
    route: { name: 'creative', slug: 'acme', creative: 'lancio' }, live: l,
    catalog: { projects: [{ slug: 'acme', name: 'Acme' }], creatives: {}, refresh: () => {} },
    activity: { open: false, tab: null, seq: 0, show: () => {}, hide: () => {}, toggle: () => {} },
    openPalette: () => {},
  } as unknown as Shell;
  return (
    <ShellContext.Provider value={shell}>
      <header className="ms-topbar"><TopBar /></header>
      <CreativeCanvas slug="acme" creative="lancio" live={l} />
    </ShellContext.Provider>
  );
}
const canvas = () => <Canvas />;
/** The lock banner's text (the screen may say the holder elsewhere too, e.g. next to a disabled control). */
const banner = async (text: string) => waitFor(() => expect(document.querySelector('.ms-lock-banner')?.textContent).toContain(text));
/** What could change something: Rinomina, and a text field that takes typing (the chat's composer stays, off: B2-I1 c). */
const editControls = () => [screen.queryByRole('button', { name: /Rinomina/ }),
  ...screen.queryAllByRole('textbox').filter((el) => !el.matches(':disabled') && !(el as HTMLTextAreaElement).readOnly)].filter(Boolean);

describe('the creative screen', () => {
  it('a second member sees "La sta modificando Marco · da 12 min" and no edit controls, and updates arrive live', async () => {
    const v = view(canvas(), 'member');
    await banner('La sta modificando Marco · da 12 min');
    await screen.findByText('Lancio estivo');
    expect(editControls()).toEqual([]);
    expect(screen.getByRole('button', { name: 'Chiedi di subentrare' })).toBeTruthy();
    // Bob asked for it once (and got Marco's lock back).
    expect(lockCalls().filter((c) => c.method === 'POST' && c.url.endsWith('/locks')).map((c) => c.body)).toEqual([{ project: 'acme', scope: 'lancio' }]);

    // Live: Luca holds it now.
    v.push({ 'acme/lancio': lockOf(LUCA, { since: Date.now() - 3 * 60_000 }) });
    await banner('La sta modificando Luca · da 3 min');

    // Live: it is free; Bob takes it and the screen is editable.
    onLock = (method, path, body) => (path === '/locks' && method === 'POST' ? reply(200, lockOf({ userId: 'u-bob', name: 'Bob' }, { scope: String(body.scope), since: Date.now() })) : reply(200, { ok: true }));
    v.push({});
    await waitFor(() => expect(document.querySelector('.ms-lock-banner')).toBeNull());
    expect(await screen.findByRole('button', { name: /Rinomina/ })).toBeTruthy();
  });

  it('a lock held from Claude Code names it on the holder line: "Ada (Claude Code)"', async () => {
    const ADA = { userId: 'u-ada', name: 'Ada' };
    onLock = (method, path, body) => (method === 'GET' ? reply(200, [lockOf(ADA, { via: 'plugin' })])
      : path === '/locks' && method === 'POST' ? reply(423, { code: 'locked', error: 'locked', lock: lockOf(ADA, { scope: String(body.scope), via: 'plugin' }) })
        : reply(200, { ok: true }));
    const v = view(canvas(), 'member');
    await banner('La sta modificando Ada (Claude Code) · da 12 min');
    // Back in the app: the label goes.
    v.push({ 'acme/lancio': lockOf(ADA) });
    await banner('La sta modificando Ada · da 12 min');
  });

  it('a lock held through the remote MCP reads "Ada (via Claude)"', async () => {
    const ADA = { userId: 'u-ada', name: 'Ada' };
    onLock = (method, path, body) => (method === 'GET' ? reply(200, [lockOf(ADA, { via: 'mcp' })])
      : path === '/locks' && method === 'POST' ? reply(423, { code: 'locked', error: 'locked', lock: lockOf(ADA, { scope: String(body.scope), via: 'mcp' }) })
        : reply(200, { ok: true }));
    view(canvas(), 'member');
    await banner('La sta modificando Ada (via Claude) · da 12 min');
  });

  it('an agent at work: no takeover; a member who did not start it waits (final review B2-I3)', async () => {
    onLock = (method, _p, body) => (method === 'POST' ? reply(423, { code: 'locked', error: 'locked', lock: lockOf(MARCO, { scope: String(body.scope), agentRunning: true }) }) : reply(200, {}));
    view(canvas(), 'member');
    expect(await screen.findByText("L'agente ci sta lavorando: aspetta che finisca")).toBeTruthy();
    expect(screen.queryByText("L'agente ci sta lavorando: puoi solo fermarlo")).toBeNull();
    expect(screen.queryByRole('button', { name: 'Chiedi di subentrare' })).toBeNull();
  });

  it('viewer opens a creative: no lock request is sent, no edit controls', async () => {
    const v = view(canvas(), 'viewer');
    await screen.findByText('Lancio estivo');
    // The viewer only reads who holds it.
    await banner('La sta modificando Marco · da 12 min');
    expect(editControls()).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Chiedi di subentrare' })).toBeNull();
    // Server phase 5: behind the platform the creative has a Client tab (a viewer reads it too).
    expect(await screen.findByRole('tab', { name: /Cliente/ })).toBeTruthy();
    // Live updates still arrive.
    v.push({ 'acme/lancio': lockOf(LUCA, { since: Date.now() }) });
    await banner('La sta modificando Luca · da 0 min');
    v.unmount();
    expect(lockCalls().map((c) => c.method)).toEqual(['GET']);
  });
});

/** A screen with the lock and its read-only state, to look at the hook alone. */
function Probe() {
  const readOnly = useReadOnly();
  return <p>{readOnly ? 'read-only' : 'editable'}</p>;
}

describe('the holder', () => {
  beforeEach(() => {
    onLock = (method, path, body) => (path === '/locks' && method === 'POST' ? reply(200, lockOf({ userId: 'u-bob', name: 'Bob' }, { scope: String(body.scope), since: Date.now() }))
      : path === '/locks/takeover/answer' ? reply(200, lockOf(MARCO, { since: Date.now() }))
        : reply(200, { ok: true }));
  });

  it('Chiedi di subentrare shows to the holder as a prompt with Cedi / Tengo io and a 2 min countdown', async () => {
    const v = view(<LockProvider project="acme" scope="lancio"><Probe /></LockProvider>, 'member');
    expect(await screen.findByText('editable')).toBeTruthy();
    // Marco asked 30 s ago (the live message carries the request).
    v.push({ 'acme/lancio': lockOf({ userId: 'u-bob', name: 'Bob' }, { since: Date.now(), takeover: { ...MARCO, askedAt: Date.now() - 30_000 } }) });
    const prompt = await screen.findByRole('alertdialog', { name: 'Marco chiede di subentrare' });
    // Re-review: the time shown is the holder's (the page passes it AUTO_PASS_LEAD_MS before the server would).
    expect(prompt.textContent).toMatch(/Se non rispondi, tra 1:(24|23) passa a Marco/);
    expect(screen.getByRole('button', { name: 'Tengo io' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cedi' }));
    await waitFor(() => expect(lockCalls().some((c) => c.url.endsWith('/locks/takeover/answer'))).toBe(true));
    expect(lockCalls().find((c) => c.url.endsWith('/locks/takeover/answer'))!.body).toEqual({ project: 'acme', scope: 'lancio', give: true });
    // Given: Marco holds it, Bob's screen is read-only.
    expect(await screen.findByText('read-only')).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('the requester\'s "Chiedi di subentrare" sends the request', async () => {
    onLock = (method, path, body) => (path === '/locks' && method === 'POST' ? reply(423, { code: 'locked', error: 'x', lock: lockOf(MARCO, { scope: String(body.scope) }) })
      : path === '/locks/takeover' ? reply(200, lockOf(MARCO, { takeover: { userId: 'u-bob', name: 'Bob', askedAt: Date.now() } }))
        : reply(200, {}));
    view(<LockProvider project="acme" scope="lancio"><Probe /></LockProvider>, 'member');
    fireEvent.click(await screen.findByRole('button', { name: 'Chiedi di subentrare' }));
    expect(await screen.findByText('Richiesta inviata: aspetta la risposta.')).toBeTruthy();
    expect(lockCalls().find((c) => c.url.endsWith('/locks/takeover'))!.body).toEqual({ project: 'acme', scope: 'lancio' });
  });

  it('heartbeats every 30 s while it holds the lock, and gives it back on close and on pagehide', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const v = view(<LockProvider project="acme" scope="lancio~b"><Probe /></LockProvider>, 'member');
      await screen.findByText('editable');
      await waitFor(() => expect(lockCalls().some((c) => c.method === 'POST')).toBe(true));
      // A variant asks for its host's lock.
      expect(lockCalls()[0]!.body).toEqual({ project: 'acme', scope: 'lancio' });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      const beat = lockCalls().find((c) => c.url.endsWith('/locks/heartbeat'));
      expect(beat?.body).toMatchObject({ project: 'acme', scope: 'lancio', active: expect.any(Boolean) });
      act(() => { dispatchEvent(new Event('pagehide')); });
      expect(lockCalls().filter((c) => c.method === 'DELETE').map((c) => c.keepalive)).toEqual([true]);
      v.unmount();
      await waitFor(() => expect(lockCalls().filter((c) => c.method === 'DELETE')).toHaveLength(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it('outside the platform nothing is asked and nothing is locked', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      calls.push({ method: 'GET', url: String(input), body: {}, keepalive: false });
      return reply(404, {});
    }));
    function Bare() { const l = useCreativeLock('acme', 'lancio'); return <p>{l.lock ? 'locked' : 'free'}</p>; }
    render(<I18nProvider locale="it"><RoleProvider role={null}><Bare /></RoleProvider></I18nProvider>);
    expect(await screen.findByText('free')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 20));
    expect(lockCalls()).toEqual([]);
  });
});

describe('the brand screen', () => {
  it('the brand screen uses the project lock', async () => {
    view(<Brand slug="acme" live={live()} />, 'member');
    await banner('Sta modificando il brand: Marco · da 12 min');
    expect(lockCalls().find((c) => c.method === 'POST')!.body).toEqual({ project: 'acme', scope: PROJECT_LOCK_SCOPE });
  });
});

describe('a refused change', () => {
  const refuse = () => vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(String(init.body)) : {}, keepalive: false });
    if (url === '/api/auth/me') return reply(200, { user: BOB, workspaces: [{ id: WS, name: 'Acme', role: 'member' }], mustEnrollTotp: false, totpPending: false });
    if (url.endsWith('/locks')) return reply(200, lockOf({ userId: 'u-bob', name: 'Bob' }, { since: Date.now() }));
    // Any change under the creative or the brand: Marco holds it (the server took it meanwhile).
    return reply(423, { code: 'locked', error: 'generic', lock: lockOf(MARCO, { scope: url.includes('/brand') ? PROJECT_LOCK_SCOPE : 'lancio' }) });
  }));

  it('a 423 from any change shows the holder\'s name instead of a generic error', async () => {
    refuse();
    // No screen open: a toast names the holder, and so does the error.
    await expect(realApi.api.updateCreative('acme', 'lancio', { title: 'x' })).rejects.toThrow('La sta modificando Marco · da 12 min. La modifica non è stata salvata.');
    expect(getToasts().map((t) => t.text)).toEqual(['La sta modificando Marco · da 12 min. La modifica non è stata salvata.']);
    await expect(realApi.api.saveGuidelines('acme', '# x')).rejects.toThrow(/Marco/);

    // The open screen's lock learns it: banner and read-only, no toast.
    __resetToasts();
    view(<LockProvider project="acme" scope="lancio"><Probe /></LockProvider>, 'member');
    expect(await screen.findByText('editable')).toBeTruthy();
    await expect(realApi.api.renderVersion('acme', 'lancio', 1, ['instagram-post-1x1'])).rejects.toThrow(/Marco/);
    await banner('La sta modificando Marco · da 12 min');
    expect(screen.getByText('read-only')).toBeTruthy();
    expect(getToasts()).toEqual([]);
  });
});

describe('who may act on a job (spec §10, §11; ruling T8-E)', () => {
  const job = (startedBy: string) => ({ id: 'j1', key: 'creative:/w:acme:lancio', kind: 'creative' as const, label: 'Turno', state: 'running' as const, createdAt: at, startedBy });
  const approval = { id: 'a1', jobId: 'j1', projectSlug: 'acme', creativeSlug: 'lancio', kind: 'tool' as const, toolName: 'Bash', title: 'Esegui un comando', detail: 'ls', createdAt: at, expiresAt: new Date(Date.now() + 600_000).toISOString() };
  const withJob = (role: WorkspaceRole, startedBy: string, node: React.ReactNode) => {
    const l = { ...live(), jobs: { j1: job(startedBy) } } as unknown as EventsState;
    const shell = { route: { name: 'projects' }, live: l, catalog: { projects: [], creatives: {}, refresh: () => {} }, activity: { open: false, tab: null, seq: 0, show() {}, hide() {}, toggle() {} }, openPalette() {} } as unknown as Shell;
    return view(<ShellContext.Provider value={shell}>{node}</ShellContext.Provider>, role);
  };

  it('Stop shows to who started the job and to an admin, never to another member', async () => {
    const mine = withJob('member', 'u-bob', <StopMenu job={job('u-bob')} />);
    expect(await screen.findByRole('button', { name: 'Ferma' })).toBeTruthy();
    mine.unmount();
    const other = withJob('member', 'u-marco', <><p>ready</p><StopMenu job={job('u-marco')} /></>);
    await screen.findByText('ready');
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.queryByRole('button', { name: 'Ferma' })).toBeNull();
    other.unmount();
    withJob('admin', 'u-marco', <StopMenu job={job('u-marco')} />);
    expect(await screen.findByRole('button', { name: 'Ferma' })).toBeTruthy();
  });

  it('an approval someone else started shows with its buttons off and who may answer', async () => {
    withJob('member', 'u-marco', <ApprovalCard approval={approval as never} />);
    expect(await screen.findByText("Può rispondere solo chi ha avviato l'agente, oppure un amministratore dello spazio di lavoro.")).toBeTruthy();
    const fieldset = document.querySelector('fieldset.ms-approval-watch') as HTMLFieldSetElement;
    expect(fieldset.disabled).toBe(true);
  });
});

describe('fix round 1', () => {
  const bobsLock = (scope = 'lancio') => lockOf({ userId: 'u-bob', name: 'Bob' }, { scope, since: Date.now() });

  it('two screens of one creative share its lock: closing one keeps it (no DELETE, still mine, heartbeat goes on); closing both gives it back once', async () => {
    onLock = (method, path, body) => (path === '/locks' && method === 'POST' ? reply(200, bobsLock(String(body.scope))) : path === '/locks/heartbeat' ? reply(200, bobsLock()) : reply(200, { ok: true }));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const both = (canvas: boolean, editor: boolean) => (
        <>
          {canvas ? <LockProvider project="acme" scope="lancio"><Probe /></LockProvider> : null}
          {editor ? <LockProvider project="acme" scope="lancio~b"><Probe /></LockProvider> : null}
        </>
      );
      const v = view(both(true, false), 'member');
      await screen.findByText('editable');
      // The editor opens while the canvas leaves (its exit animation): both mounted, then the canvas goes.
      v.show(both(true, true));
      await waitFor(() => expect(screen.getAllByText('editable')).toHaveLength(2));
      v.show(both(false, true));
      expect(lockCalls().filter((c) => c.method === 'DELETE')).toEqual([]);
      // Bob's own lock is announced (the server's refresh); the editor still holds it and keeps it alive.
      v.push({ 'acme/lancio': bobsLock() });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(lockCalls().filter((c) => c.url.endsWith('/locks/heartbeat')).length).toBeGreaterThan(0);
      expect(screen.getByText('editable')).toBeTruthy();
      v.show(both(false, false));
      await waitFor(() => expect(lockCalls().filter((c) => c.method === 'DELETE')).toHaveLength(1));
    } finally {
      vi.useRealTimers();
    }
  });

  it('a lock of mine freed under an open screen is taken again', async () => {
    onLock = (method, path, body) => (path === '/locks' && method === 'POST' ? reply(200, bobsLock(String(body.scope))) : reply(200, { ok: true }));
    const v = view(<LockProvider project="acme" scope="lancio"><Probe /></LockProvider>, 'member');
    await screen.findByText('editable');
    v.push({ 'acme/lancio': bobsLock() });
    const before = lockCalls().filter((c) => c.method === 'POST' && c.url.endsWith('/locks')).length;
    v.push({});
    await waitFor(() => expect(lockCalls().filter((c) => c.method === 'POST' && c.url.endsWith('/locks')).length).toBe(before + 1));
  });

  it('a reconnect after a missed release clears the banner', async () => {
    // Marco held it; his release was sent while the socket was down (the page never got it).
    const v = view(<LockProvider project="acme" scope="lancio"><Probe /></LockProvider>, 'member', { 'acme/lancio': lockOf(MARCO) });
    await banner('La sta modificando Marco · da 12 min');
    onLock = (method, path, body) => (path === '/locks' && method === 'POST' ? reply(200, bobsLock(String(body.scope))) : reply(200, { ok: true }));
    v.reconnect();
    await waitFor(() => expect(document.querySelector('.ms-lock-banner')).toBeNull());
    expect(screen.getByText('editable')).toBeTruthy();
  });

  it('a viewer reads the locks again on a reconnect', async () => {
    const v = view(<LockProvider project="acme" scope="lancio"><Probe /></LockProvider>, 'viewer');
    await banner('La sta modificando Marco · da 12 min');
    onLock = () => reply(200, []);
    v.reconnect();
    await waitFor(() => expect(document.querySelector('.ms-lock-banner')).toBeNull());
    expect(lockCalls().every((c) => c.method === 'GET')).toBe(true);
  });

  it('read-only: no Export (nothing can start a render), and the subtitles already made still download (ruling T9-B)', async () => {
    const onClick = vi.fn();
    view(<LockProvider project="acme" scope="lancio">
      <ExportButton jobs={[]} jobKey="creative:/w:acme:lancio" onClick={onClick} />
      <SubtitlesReadyCard slug="acme" creative="lancio" entry={{ type: 'system', at, level: 'info', text: 'Sottotitoli pronti.', subtitles: { state: 'ready', lang: 'it' } } as never} />
    </LockProvider>, 'member');
    await banner('La sta modificando Marco');
    expect(screen.getByText('Può esportare solo chi in questo momento può modificare la creatività.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Esporta/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Scarica .srt' }));
    await waitFor(() => expect(api.subtitleFile).toHaveBeenCalledWith('acme', 'lancio', 'it', 'srt'));
    expect(onClick).not.toHaveBeenCalled();
    expect(api.prepareExport).not.toHaveBeenCalled();
    expect(api.exportPicksJob).not.toHaveBeenCalled();
  });

  it('a member holding the lock still has Export', async () => {
    onLock = (method, path, body) => (path === '/locks' && method === 'POST' ? reply(200, bobsLock(String(body.scope))) : reply(200, { ok: true }));
    const onClick = vi.fn();
    view(<LockProvider project="acme" scope="lancio"><Probe /><ExportButton jobs={[]} jobKey="creative:/w:acme:lancio" onClick={onClick} /></LockProvider>, 'member');
    await screen.findByText('editable');
    fireEvent.click(screen.getByRole('button', { name: /Esporta/ }));
    expect(onClick).toHaveBeenCalled();
  });
});

describe('final review, part 2 (web)', () => {
  const bobsLock = (scope = 'lancio', over: Partial<LockView> = {}) => lockOf({ userId: 'u-bob', name: 'Bob' }, { scope, since: Date.now(), ...over });
  const bobHolds = () => {
    onLock = (method, path, body) => (path === '/locks' && method === 'POST' ? reply(200, bobsLock(String(body.scope)))
      : path === '/locks/takeover/answer' ? reply(200, lockOf(MARCO, { since: Date.now() }))
        : reply(200, { ok: true }));
  };
  const deletes = () => lockCalls().filter((c) => c.method === 'DELETE');
  /** A screen part that owes the server something until `done` is called. */
  function Owes({ log, done }: { log: string[]; done: Promise<void> }) {
    useLockFlush(() => { log.push('flush'); return done.then(() => { log.push('saved'); }); });
    return <p>owes</p>;
  }
  let release: () => void;
  const owed = () => new Promise<void>((r) => { release = r; });

  it('B2-I1 a: leaving the last screen sends the subtitles waiting for their save first, then gives the lock back', async () => {
    bobHolds();
    const order: string[] = [];
    let land!: () => void;
    api.saveSubtitleSet.mockImplementation(async () => { order.push('PUT'); await new Promise<void>((r) => { land = r; }); order.push('PUT done'); return { hash: 'b'.repeat(64) }; });
    const cues = [{ id: 'c1', start: 0, end: 1500, text: 'Ciao a tutti' }];
    function Subs() {
      const [state, dispatch] = useReducer(editorReducer, undefined, () => editorReducer(initialEditorState(), { type: 'load', cues, durationMs: 6000, lang: 'it' }));
      const save = useSubtitleSave('acme', 'lancio', 'it', state, { hash: 'a'.repeat(64), dispatch });
      useLockFlush(() => save.flush());
      return <button type="button" onClick={() => dispatch({ type: 'text', id: 'c1', text: 'Ciao a tutte' })}>edit</button>;
    }
    const v = view(<LockProvider project="acme" scope="lancio"><Probe /><Subs /></LockProvider>, 'member');
    await screen.findByText('editable');
    fireEvent.click(screen.getByRole('button', { name: 'edit' }));
    // Gone before the 800 ms debounce: the edit is still owed.
    v.show(<p>altrove</p>);
    await waitFor(() => expect(order).toContain('PUT'));
    expect(api.saveSubtitleSet.mock.calls[0]![3]).toMatchObject({ cues: [{ id: 'c1', text: 'Ciao a tutte' }] });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    // The lock is still Bob's while the save travels.
    expect(deletes()).toEqual([]);
    act(() => { land(); });
    await waitFor(() => expect(deletes()).toHaveLength(1));
    expect(order).toEqual(['PUT', 'PUT done']);
    expect(SAVE_DEBOUNCE_MS).toBe(800);
    api.saveSubtitleSet.mockReset();
    api.saveSubtitleSet.mockImplementation(async () => ({ hash: 'b'.repeat(64) }));
  });

  it('B2-I1 a: a save that never ends holds the lock at most LOCK_FLUSH_MS; pagehide starts the saves and gives it back at once', async () => {
    bobHolds();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const log: string[] = [];
      const v = view(<LockProvider project="acme" scope="lancio"><Probe /><Owes log={log} done={new Promise(() => {})} /></LockProvider>, 'member');
      await screen.findByText('editable');
      await waitFor(() => expect(lockCalls().some((c) => c.method === 'POST')).toBe(true));
      act(() => { dispatchEvent(new Event('pagehide')); });
      expect(log).toEqual(['flush']);
      expect(deletes().map((c) => c.keepalive)).toEqual([true]);
      log.length = 0;
      v.show(<p>altrove</p>);
      await act(async () => { await vi.advanceTimersByTimeAsync(LOCK_FLUSH_MS - 500); });
      expect(log).toEqual(['flush']);
      expect(deletes()).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      expect(deletes()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('B2-I1 b: "Cedi" sends what is owed before giving the lock', async () => {
    bobHolds();
    const log: string[] = [];
    const v = view(<LockProvider project="acme" scope="lancio"><Probe /><Owes log={log} done={owed()} /></LockProvider>, 'member');
    await screen.findByText('editable');
    v.push({ 'acme/lancio': bobsLock('lancio', { takeover: { ...MARCO, askedAt: Date.now() } }) });
    fireEvent.click(await screen.findByRole('button', { name: 'Cedi' }));
    await waitFor(() => expect(log).toEqual(['flush']));
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(lockCalls().some((c) => c.url.endsWith('/locks/takeover/answer'))).toBe(false);
    act(() => { release(); });
    await waitFor(() => expect(lockCalls().find((c) => c.url.endsWith('/locks/takeover/answer'))?.body).toEqual({ project: 'acme', scope: 'lancio', give: true }));
    expect(log).toEqual(['flush', 'saved']);
  });

  it('B2-I1 b: the automatic pass: shortly before the server would, the page saves and gives the lock', async () => {
    bobHolds();
    const log: string[] = [];
    const v = view(<LockProvider project="acme" scope="lancio"><Probe /><Owes log={log} done={Promise.resolve()} /></LockProvider>, 'member');
    await screen.findByText('editable');
    // Marco asked almost 2 minutes ago: the pass is due now.
    v.push({ 'acme/lancio': bobsLock('lancio', { takeover: { ...MARCO, askedAt: Date.now() - TAKEOVER_ANSWER_MS + AUTO_PASS_LEAD_MS - 10 } }) });
    await waitFor(() => expect(lockCalls().find((c) => c.url.endsWith('/locks/takeover/answer'))?.body).toEqual({ project: 'acme', scope: 'lancio', give: true }));
    expect(log).toEqual(['flush', 'saved']);
  });

  it('B2-I1 c: the composer stays when the lock passes, off, with what was being written', async () => {
    bobHolds();
    const v = view(canvas(), 'member');
    const box = await screen.findByPlaceholderText(/Descrivi cosa cambiare/);
    fireEvent.change(box, { target: { value: 'Titolo più grande' } });
    v.push({ 'acme/lancio': lockOf(MARCO, { since: Date.now() }) });
    await banner('La sta modificando Marco');
    const after = screen.getByPlaceholderText(/Descrivi cosa cambiare/) as HTMLTextAreaElement;
    expect(after).toBe(box);
    expect(after.value).toBe('Titolo più grande');
    expect(after.matches(':disabled')).toBe(true);
  });

  it('B2-I1 d: a 423 the open screen claims still says the change was not saved', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ method: init?.method ?? 'GET', url, body: {}, keepalive: false });
      if (url === '/api/auth/me') return reply(200, { user: BOB, workspaces: [{ id: WS, name: 'Acme', role: 'member' }], mustEnrollTotp: false, totpPending: false });
      if (url.endsWith('/locks')) return reply(200, bobsLock());
      return reply(423, { code: 'locked', error: 'generic', lock: lockOf(MARCO) });
    }));
    view(<LockProvider project="acme" scope="lancio"><Probe /></LockProvider>, 'member');
    await screen.findByText('editable');
    // Bob holds it (his own lock is known), then the server refuses a change: Marco took it meanwhile.
    await waitFor(() => expect(lockCalls().some((c) => c.method === 'POST')).toBe(true));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    await expect(realApi.api.renderVersion('acme', 'lancio', 1, ['instagram-post-1x1'])).rejects.toThrow(/Marco/);
    await banner('La tua ultima modifica non è stata salvata.');
    expect(getToasts()).toEqual([]);
  });

  it('B2-I2: read-only, the lines cannot be typed into and the ready card starts nothing', async () => {
    const cues = [{ id: 'c1', start: 0, end: 1500, text: 'Ciao' }, { id: 'c2', start: 2000, end: 3000, text: 'Prenota', source: { text: 'Book' } }];
    view(<LockProvider project="acme" scope="lancio">
      <CueList cues={cues as never} lang="it" warnings={new Map()} selected={null} now={null} dispatch={() => {}} onPick={() => {}}
        sources={new Map([['c2', { state: 'changed' as const, text: 'Book now' }]])} onRetranslate={() => {}} />
      <SubtitlesReadyCard slug="acme" creative="lancio" entry={{ type: 'system', at, level: 'info', text: 'Pronti.', subtitles: { state: 'ready', lang: 'en', briefLang: 'it' } } as never} />
      <SubtitlesReadyCard slug="acme" creative="lancio" entry={{ type: 'system', at, level: 'info', text: 'Tempi.', subtitles: { state: 'timing-changed', lang: 'it' } } as never} />
    </LockProvider>, 'member');
    await banner('La sta modificando Marco');
    const text = screen.getAllByRole('textbox').find((el) => el.tagName === 'TEXTAREA') as HTMLTextAreaElement;
    await waitFor(() => expect(text.readOnly).toBe(true));
    for (const input of screen.getAllByRole('textbox')) expect((input as HTMLInputElement).readOnly).toBe(true);
    expect(screen.queryByRole('button', { name: /Dividi/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Ritraduci/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Traduci in/ })).toBeNull();
    await waitFor(() => expect(api.subtitles).toHaveBeenCalled());
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.queryByRole('button', { name: /Rifai i tempi/ })).toBeNull();
    // The downloads stay (ruling T9-B).
    expect(screen.getByRole('button', { name: 'Scarica .srt' })).toBeTruthy();
  });

  it('B2-I3: "puoi solo fermarlo" only to who started the agent (or an admin)', async () => {
    onLock = (method, _p, body) => (method === 'POST' ? reply(423, { code: 'locked', error: 'locked', lock: lockOf(MARCO, { scope: String(body.scope), agentRunning: true }) }) : reply(200, {}));
    const withJob = (role: WorkspaceRole, startedBy: string) => {
      const l = { ...live(), jobs: { j1: { id: 'j1', key: 'creative:/w:acme:lancio~b', kind: 'creative', label: 'Turno', state: 'running', createdAt: at, startedBy } } } as unknown as EventsState;
      const shell = { route: { name: 'projects' }, live: l, catalog: { projects: [], creatives: {}, refresh() {} }, activity: { open: false, tab: null, seq: 0, show() {}, hide() {}, toggle() {} }, openPalette() {} } as unknown as Shell;
      return view(<ShellContext.Provider value={shell}><LockProvider project="acme" scope="lancio"><Probe /></LockProvider></ShellContext.Provider>, role);
    };
    const mine = withJob('member', 'u-bob');
    expect(await screen.findByText("L'agente ci sta lavorando: puoi solo fermarlo")).toBeTruthy();
    mine.unmount();
    const other = withJob('member', 'u-marco');
    expect(await screen.findByText("L'agente ci sta lavorando: aspetta che finisca")).toBeTruthy();
    other.unmount();
    withJob('admin', 'u-marco');
    expect(await screen.findByText("L'agente ci sta lavorando: puoi solo fermarlo")).toBeTruthy();
  });

  it('B2-I4: the prompt takes focus to "Tengo io" (not from a text field: it is announced then); Escape keeps the lock', async () => {
    bobHolds();
    const v = view(<LockProvider project="acme" scope="lancio"><Probe /><input aria-label="titolo" /></LockProvider>, 'member');
    await screen.findByText('editable');
    // Typing: focus stays, an assertive live region says it.
    const field = screen.getByRole('textbox', { name: 'titolo' });
    field.focus();
    v.push({ 'acme/lancio': bobsLock('lancio', { takeover: { ...MARCO, askedAt: Date.now() } }) });
    const prompt = await screen.findByRole('alertdialog', { name: 'Marco chiede di subentrare' });
    expect(prompt.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(prompt.getAttribute('aria-describedby')!)?.textContent).toMatch(/Se non rispondi, tra/);
    expect(document.activeElement).toBe(field);
    await waitFor(() => expect(prompt.querySelector('[aria-live="assertive"]')?.textContent).toBe('Marco chiede di subentrare'));
    // Not typing: focus goes to "Tengo io".
    v.push({ 'acme/lancio': bobsLock('lancio') });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    field.blur();
    v.push({ 'acme/lancio': bobsLock('lancio', { takeover: { ...MARCO, askedAt: Date.now() } }) });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Tengo io' })));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(lockCalls().find((c) => c.url.endsWith('/locks/takeover/answer'))?.body).toEqual({ project: 'acme', scope: 'lancio', give: false }));
  });

  it('B2-I4: reachable while a modal traps focus: focus, Tab and Escape reach the prompt, not the modal', async () => {
    bobHolds();
    const onClose = vi.fn();
    function WithModal() { return <Modal open label="Esporta" onClose={onClose}><button type="button">Dentro</button></Modal>; }
    const v = view(<LockProvider project="acme" scope="lancio"><Probe /><WithModal /></LockProvider>, 'member');
    await screen.findByText('editable');
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Dentro'));
    v.push({ 'acme/lancio': bobsLock('lancio', { takeover: { ...MARCO, askedAt: Date.now() } }) });
    const keep = await screen.findByRole('button', { name: 'Tengo io' });
    await waitFor(() => expect(document.activeElement).toBe(keep));
    // Tab from the last control of the prompt goes on into the dialog, and from the dialog's last back to the prompt.
    const give = screen.getByRole('button', { name: 'Cedi' });
    give.focus();
    fireEvent.keyDown(give, { key: 'Tab' });
    expect(document.activeElement?.textContent).toBe('Dentro');
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    expect(document.activeElement).toBe(keep);
    // Escape in the prompt is "Tengo io", and the modal stays.
    fireEvent.keyDown(keep, { key: 'Escape' });
    await waitFor(() => expect(lockCalls().some((c) => c.url.endsWith('/locks/takeover/answer'))).toBe(true));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('re-review: focus goes back where it was when the prompt closes, or into the open modal when that is gone', async () => {
    bobHolds();
    const v = view(<LockProvider project="acme" scope="lancio"><Probe /><button type="button">Prima</button></LockProvider>, 'member');
    await screen.findByText('editable');
    const before = screen.getByRole('button', { name: 'Prima' });
    before.focus();
    v.push({ 'acme/lancio': bobsLock('lancio', { takeover: { ...MARCO, askedAt: Date.now() } }) });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Tengo io' })));
    // Marco's request withdrawn (the prompt closes, its focused button goes): focus back on "Prima".
    v.push({ 'acme/lancio': bobsLock('lancio') });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(document.activeElement).toBe(before);

    // With a modal open, the element focused before is gone when the prompt closes: the modal's dialog takes focus.
    function WithModal({ inner }: { inner: boolean }) { return <Modal open label="Esporta" onClose={() => {}}>{inner ? <button type="button">Dentro</button> : <p>vuoto</p>}</Modal>; }
    v.show(<LockProvider project="acme" scope="lancio"><Probe /><WithModal inner /></LockProvider>);
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Dentro'));
    v.push({ 'acme/lancio': bobsLock('lancio', { takeover: { ...MARCO, askedAt: Date.now() } }) });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Tengo io' })));
    v.show(<LockProvider project="acme" scope="lancio"><Probe /><WithModal inner={false} /></LockProvider>);
    v.push({ 'acme/lancio': bobsLock('lancio') });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(document.activeElement).toBe(document.querySelector('.ms-dialog'));
  });

  it('minors: an account in error with no reason, the locks after a snapshot, and the read-only variant card', () => {
    render(<I18nProvider locale="it"><ClaudeStatus status="error" limitedUntil={null} /> <ClaudeStatus status="error" limitedUntil={null} lastError="token scaduto" /></I18nProvider>);
    expect(screen.getByText('In errore')).toBeTruthy();
    expect(screen.getByText('Errore: token scaduto')).toBeTruthy();
    cleanup();

    const before = { ...live(), locks: { 'acme/lancio': lockOf(MARCO) } } as EventsState;
    expect(eventsReducer(before, { type: 'snapshot', jobs: [] } as never).locks).toEqual({});

    const actions = { onFocus() {}, onUseForAll() {}, onDiscard() {}, onRestore() {}, onExport() {}, onEditDirection() {}, onRetry() {} };
    const member = { slug: 'lancio~b', letter: 'b', direction: 'Più calda', directionSource: 'agent', status: 'active', createdAt: at } as const;
    const card = (role: WorkspaceRole) => render(<I18nProvider locale="it"><RoleProvider role={role}>
      <VariantCard member={member} state={{ kind: 'ready' }} focused={false} discardBlock={null} hasVersions actions={actions} width={300} hero={false} />
    </RoleProvider></I18nProvider>);
    card('viewer');
    expect(document.querySelector('.ms-vrow-more')).toBeNull();
    cleanup();
    card('member');
    expect(document.querySelector('.ms-vrow-more')).not.toBeNull();
  });
});
