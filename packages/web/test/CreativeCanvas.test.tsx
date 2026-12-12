import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DEFAULT_FORMATS, type ConversationEntry, type CreativeDetail, type JobSummary, type OutputFileInfo, type UsageReport, type VersionEntry } from '@motion-studio/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventsState } from '../src/eventsReducer.ts';
import type { Route } from '../src/routes.ts';
import type { Shell } from '../src/shell/ShellContext.tsx';

const at = '2026-10-08T10:00:00.000Z';
const out = (format: string, file: string, preview: string | null = null): OutputFileInfo => ({ format, file, width: 1080, height: 1080, durationSec: null, verified: true, preview });
const version = (n: number, request = '', outputs: OutputFileInfo[] = [out('instagram-post-1x1', 'post.png'), out('tiktok-9x16', 'tiktok.mp4', '.previews/tiktok.mp4.jpg')]): VersionEntry =>
  ({ n, commit: 'c', sessionId: 's', status: 'complete', createdAt: at, request, outputs, problems: [], tools: [], renderCommand: null, basedOn: null });
const makeDetail = (versions: VersionEntry[], over: Partial<CreativeDetail['creative']> = {}): CreativeDetail => ({
  slug: 'lancio', jobKey: 'creative:/w:acme:lancio', versions,
  creative: {
    schemaVersion: 1, title: 'Lancio estivo', status: versions.length ? 'ready' : 'draft', error: null, createdAt: at, updatedAt: at, resumeFrom: null, linkedCodebases: [],
    brief: { goal: 'Mostrare la nuova app', message: 'Prenota in un tocco', formats: ['instagram-post-1x1', 'tiktok-9x16'], durationSec: 6, assets: [], notes: '' },
    ...over,
  },
});

let detail = makeDetail([version(1, 'Dal brief')]);
let conversation: ConversationEntry[] = [];
const api = {
  getFormats: vi.fn(async (): Promise<{ presets: typeof DEFAULT_FORMATS; error: string | null; path: string }> => ({ presets: DEFAULT_FORMATS, error: null, path: '/x' })),
  getCreative: vi.fn(async () => detail),
  getConversation: vi.fn(async () => conversation),
  fileUrl: (s: string, c: string, rel: string) => `/f/${s}/${c}/${rel}`,
  sendCreativeTurn: vi.fn(async () => ({ id: 'j9', key: 'creative:/w:acme:lancio', kind: 'creative', label: 'x', state: 'queued', createdAt: at })),
  updateCreative: vi.fn(async () => detail.creative),
  restoreVersion: vi.fn(async () => detail.creative),
  // Report 62: the brief's own references (files from the computer) and "Salva negli Asset".
  listAssets: vi.fn(async (_s: string): Promise<{ assets: unknown[]; error: null; unregistered: string[]; creativeReferences?: Array<{ file: string }> }> => ({ assets: [], error: null, unregistered: [] })),
  setAssetReference: vi.fn(async (_s: string, file: string, _r: boolean) => ({ file })),
  exportVersion: vi.fn(async () => ({ files: ['a.mp4'], skipped: [], download: { id: 'a1b2c3d4e5f60718', files: ['a.mp4'], zipBytes: 10, expiresAt: Date.now() + 60_000 } })),
  exportStorePack: vi.fn(async (..._a: unknown[]) => ({ folder: 'tasky-store-pack', download: { id: 'a1b2c3d4e5f60718', files: ['tasky-store-pack/AppStore/en/iphone-69/01-a.png'], zipBytes: 10, expiresAt: Date.now() + 60_000 }, written: ['AppStore/en/iphone-69/01-a.png'], failed: [] as Array<{ file: string; reason: string }> })),
  exportPicksJob: vi.fn(async (_s: string, _c: string, _body: { picks: Record<string, number> }) => ({ job: exportJob({ state: 'queued' }) })),
  cancelJob: vi.fn(async () => ({ cancelled: true })),
  setExportPick: vi.fn(async (..._a: unknown[]) => detail),
  setFormatLink: vi.fn(async (..._a: unknown[]) => detail),
  // The creative's ledger total; by default unavailable (the panel then falls back to its versions).
  getUsage: vi.fn(async (_q?: unknown): Promise<UsageReport> => { throw new Error('offline'); }),
  // Task 8: v2 versions (compositions).
  renderVersion: vi.fn(async (_s: string, _c: string, n: number, _f?: string[]) => ({ id: `r${n}`, key: `render:/w:acme:lancio:v${n}`, kind: 'render', label: 'Render', state: 'queued', createdAt: at })),
  revokePreview: vi.fn(async (..._a: unknown[]) => ({ revoked: true })),
  previewSession: vi.fn(async (_s: string, _c: string, _n: number, format: string, _o: string) => ({
    url: `http://127.0.0.1:61234/tok-${format}/runtime/index.html?mode=preview&parentOrigin=x`, token: `tok-${format}`, origin: 'http://127.0.0.1:61234',
    expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(), format, hash: 'b'.repeat(64), width: 1080, height: 1920, duration: 6, fps: 30,
  })),
  getStoryboard: vi.fn(async (_s: string, _c: string, n: number, format: string) => ({
    format, hash: 'b'.repeat(64), width: 270, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    frames: [{ t: 0, kind: 'scene', scene: 'intro', width: 270, height: 480, url: `/sb/${format}/v${n}/f-0.jpg?s=1` }, { t: 1, kind: 'poster', width: 270, height: 480, url: `/sb/${format}/v${n}/f-1.jpg?s=1` }],
  })),
  getPinFrames: vi.fn(async (_s: string, _c: string, n: number) => ({ n, expiresAt: new Date(Date.now() + 600_000).toISOString(), frames: [{ file: `${n}-1.jpg`, url: `/pf/${n}-1.jpg?s=1` }] })),
};
vi.mock('../src/api.ts', () => ({ api, ApiError: class extends Error { status = 0; } }));
// Decision 1419: the arrival from the brief panel is checked through these two helpers (they still run for real).
vi.mock('../src/motion/motion.ts', async (orig) => {
  const m = await orig<typeof import('../src/motion/motion.ts')>();
  return { ...m, flip: vi.fn(m.flip), stagger: vi.fn(m.stagger) };
});
const motion = await import('../src/motion/motion.ts');
const { CreativeCanvas } = await import('../src/screens/CreativeCanvas.tsx');
const { __resetPreviewSessions, RELEASE_GRACE_MS } = await import('../src/components/compositionPreview.ts');
const { TopBar } = await import('../src/shell/TopBars.tsx');
const { ShellContext } = await import('../src/shell/ShellContext.tsx');
const { __resetPendingPins } = await import('../src/screens/pendingPins.ts');
const { setFrameOrigin, takeFrameOrigin } = await import('../src/shell/intents.ts');
const { getToasts } = await import('../src/ui/toast.tsx');

/** The export job the core answers with (decision 974). */
const exportJob = (over: Partial<JobSummary> = {}): JobSummary => ({ id: 'e1', key: 'export:/w:acme:lancio:0a1b2c3d', kind: 'export', label: 'Export · Lancio estivo', state: 'running', createdAt: '2026-10-08T10:00:00.000Z', ...over });
const emptyLive = (): EventsState => ({ approvals: {}, jobs: {}, events: {}, creativeTicks: {}, projectTicks: {} } as unknown as EventsState);
const route: Route = { name: 'creative', slug: 'acme', creative: 'lancio' };

function Harness({ live }: { live: EventsState }) {
  const shell = {
    route, live,
    catalog: { projects: [{ slug: 'acme', name: 'Acme' }], creatives: {}, refresh: () => {} },
    activity: { open: false, tab: null, seq: 0, show: () => {}, hide: () => {}, toggle: () => {} },
    openPalette: () => {},
  } as unknown as Shell;
  return (
    <ShellContext.Provider value={shell}>
      <header className="ms-topbar"><TopBar /></header>
      <CreativeCanvas slug="acme" creative="lancio" live={live} />
    </ShellContext.Provider>
  );
}

const ready = () => screen.findByRole('img', { name: /Post 1:1 v\d/ });
/** Decision 973: a board's own Comment button starts placing a comment on it (the tool bar and its C key are gone). */
const commentOn = (label: string) => fireEvent.click(screen.getByRole('button', { name: `Commenta un punto di ${label}` }));
/** ⌘ + a key on the page (the platform is a Mac in these tests). */
const cmd = (key: string) => fireEvent.keyDown(window, { key, metaKey: true });
const zoomOf = (el: Element | null) => (el as HTMLElement).style.zoom;
let platform: ReturnType<typeof vi.spyOn> | null = null;
beforeEach(() => {
  __resetPreviewSessions();
  vi.clearAllMocks();
  api.getUsage.mockImplementation(async () => { throw new Error('offline'); });
  detail = makeDetail([version(1, 'Dal brief')]);
  conversation = [];
  __resetPendingPins();
  localStorage.clear();
  location.hash = '#/p/acme/c/lancio';
  platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
});
afterEach(() => {
  platform?.mockRestore();
  platform = null;
  delete (window as unknown as { motionStudio?: unknown }).motionStudio;
});

describe('CreativeCanvas · arrives from the brief panel (decision 1419)', () => {
  it('the chat panel moves from the brief panel, its tabs come after it, the boards rise one after the other', async () => {
    setFrameOrigin('brief-panel:acme/lancio', { left: 12, top: 64, width: 448, height: 800, right: 460, bottom: 864, x: 12, y: 64, toJSON: () => ({}) } as DOMRect);
    // The panel flies only when the boards show up within FLIP_WINDOW_MS (400 ms) of the mount; later ones cascade in (by
    // design). Under a loaded full run the mocked load alone took longer (decision 1754): `performance.now` stands still
    // here, so the test checks the arrival, not the machine's speed. Timers stay real.
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      render(<Harness live={emptyLive()} />);
      await ready();
      await waitFor(() => expect(motion.flip).toHaveBeenCalled());
    } finally {
      vi.useRealTimers();
    }
    const [el, from, ms] = vi.mocked(motion.flip).mock.calls[0]!;
    expect((el as Element).classList.contains('ms-cv-panel')).toBe(true);
    expect(from).toMatchObject({ left: 12, width: 448 });
    expect(ms).toBe(motion.D.l);
    const [, opts, step] = vi.mocked(motion.stagger).mock.calls[0]!;
    expect(opts).toMatchObject({ y: 16, scale: 0.97 });
    expect(step).toBe(70);
    expect(takeFrameOrigin('brief-panel:acme/lancio')).toBeNull();
  });

  it('boards that show up after the window (a slow load) cascade in instead of flying from a stale spot', async () => {
    setFrameOrigin('brief-panel:acme/lancio', { left: 12, top: 64, width: 448, height: 800, right: 460, bottom: 864, x: 12, y: 64, toJSON: () => ({}) } as DOMRect);
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      render(<Harness live={emptyLive()} />);
      vi.advanceTimersByTime(401); // the load took longer than FLIP_WINDOW_MS
      await ready();
      await waitFor(() => expect(motion.stagger).toHaveBeenCalled());
    } finally {
      vi.useRealTimers();
    }
    expect(vi.mocked(motion.stagger).mock.calls[0]!.slice(1)).toEqual([{ y: 12 }, 40]);
    expect(motion.flip).not.toHaveBeenCalled();
  });

  it('without it the boards cascade in as always', async () => {
    render(<Harness live={emptyLive()} />);
    await ready();
    await waitFor(() => expect(motion.stagger).toHaveBeenCalled());
    expect(vi.mocked(motion.stagger).mock.calls[0]!.slice(1)).toEqual([{ y: 12 }, 40]);
    expect(motion.flip).not.toHaveBeenCalled();
  });
});

describe('CreativeCanvas · the subtitles entry (Task 26, report 72)', () => {
  it('has no "Sottotitoli" button in the chat panel: it moved to the editor', async () => {
    const timing = { version: 1, format: 'tiktok-9x16', fingerprint: 'f'.repeat(64) };
    const set = { cues: 3, edited: 0, hash: 'a'.repeat(64), timing, timingChanged: false, staleCues: 0 };
    detail = { ...makeDetail([version(1, 'Dal brief')]), subtitles: [
      { ...set, lang: 'en', origin: 'translation', sourceLang: 'it' },
      { ...set, lang: 'de', origin: 'speech', timing: { ...timing, locale: 'de' } },
      { ...set, lang: 'it', origin: 'speech' },
    ] };
    render(<Harness live={emptyLive()} />);
    await ready();
    expect(screen.queryByRole('button', { name: 'Sottotitoli' })).toBeNull();
  });
});

describe('CreativeCanvas · fit to view', () => {
  it('opens fitted so every board is visible (CV1); ⌘+ / ⌘− step the zoom and ⌘0 fits again (decision 973)', async () => {
    const size = (dim: 'clientWidth' | 'clientHeight', v: number) => vi.spyOn(HTMLElement.prototype, dim, 'get')
      .mockImplementation(function (this: HTMLElement) { return this.classList.contains('ms-cv-viewport') ? v : 0; });
    const w = size('clientWidth', 484);
    const h = size('clientHeight', 700);
    try {
      const { container } = render(<Harness live={emptyLive()} />);
      await ready();
      // The boards (frames and media) scale; the world's spacing follows the same zoom.
      expect(zoomOf(container.querySelector('.ms-cv-frame'))).toBe('0.55');
      expect((container.querySelector('.ms-cv-world') as HTMLElement).style.getPropertyValue('--cv-z')).toBe('0.55');
      cmd('=');
      await waitFor(() => expect(zoomOf(container.querySelector('.ms-cv-frame'))).toBe('0.65'));
      cmd('+');
      await waitFor(() => expect(zoomOf(container.querySelector('.ms-cv-frame'))).toBe('0.75'));
      cmd('-');
      await waitFor(() => expect(zoomOf(container.querySelector('.ms-cv-frame'))).toBe('0.65'));
      cmd('0');
      await waitFor(() => expect(zoomOf(container.querySelector('.ms-cv-frame'))).toBe('0.55'));
      // Without ⌘ (or with Ctrl on a Mac) the keys are not the canvas's.
      fireEvent.keyDown(window, { key: '=', ctrlKey: true });
      fireEvent.keyDown(window, { key: '=' });
      expect(zoomOf(container.querySelector('.ms-cv-frame'))).toBe('0.55');
    } finally { w.mockRestore(); h.mockRestore(); }
  });

  it('the desktop View menu\'s zoom (⌘+ / ⌘− / ⌘0 over the bridge) zooms the canvas, not the window (decision 1055)', async () => {
    let menu: ((kind: 'in' | 'out' | 'reset') => void) | null = null;
    const zoomWindow = vi.fn(async () => {});
    (window as unknown as { motionStudio?: unknown }).motionStudio = { isDesktop: true, platform: 'darwin', pickFolder: vi.fn(), revealPath: vi.fn(),
      onZoom: (cb: (kind: 'in' | 'out' | 'reset') => void) => { menu = cb; return () => { menu = null; }; }, zoomWindow };
    const { installMenuZoom } = await import('../src/shell/menuZoom.ts');
    const off = installMenuZoom();
    const size = (dim: 'clientWidth' | 'clientHeight', v: number) => vi.spyOn(HTMLElement.prototype, dim, 'get')
      .mockImplementation(function (this: HTMLElement) { return this.classList.contains('ms-cv-viewport') ? v : 0; });
    const w = size('clientWidth', 484);
    const h = size('clientHeight', 700);
    try {
      const { container, unmount } = render(<Harness live={emptyLive()} />);
      await ready();
      const fitted = zoomOf(container.querySelector('.ms-cv-frame'));
      act(() => menu!('in'));
      await waitFor(() => expect(parseFloat(zoomOf(container.querySelector('.ms-cv-frame')))).toBeCloseTo(parseFloat(fitted) + 0.1));
      act(() => menu!('reset'));
      await waitFor(() => expect(zoomOf(container.querySelector('.ms-cv-frame'))).toBe(fitted));
      expect(zoomWindow).not.toHaveBeenCalled();
      // Off the canvas the window zooms as the menu always did.
      unmount();
      act(() => menu!('out'));
      expect(zoomWindow).toHaveBeenCalledWith('out');
    } finally { off(); w.mockRestore(); h.mockRestore(); }
  });

  it('a trackpad pinch (ctrl+wheel) zooms the canvas and never the page; a plain wheel scrolls (decision 973)', async () => {
    const { container } = render(<Harness live={emptyLive()} />);
    await ready();
    const viewport = container.querySelector('.ms-cv-viewport') as HTMLElement;
    const before = parseFloat(zoomOf(container.querySelector('.ms-cv-frame')));
    const pinch = new WheelEvent('wheel', { deltaY: -30, ctrlKey: true, bubbles: true, cancelable: true });
    act(() => { viewport.dispatchEvent(pinch); });
    expect(pinch.defaultPrevented).toBe(true);
    await waitFor(() => expect(parseFloat(zoomOf(container.querySelector('.ms-cv-frame')))).toBeGreaterThan(before));
    const zoomed = zoomOf(container.querySelector('.ms-cv-frame'));
    const scroll = new WheelEvent('wheel', { deltaY: 30, bubbles: true, cancelable: true });
    act(() => { viewport.dispatchEvent(scroll); });
    expect(scroll.defaultPrevented).toBe(false);
    expect(zoomOf(container.querySelector('.ms-cv-frame'))).toBe(zoomed);
    // Fingers together: out again.
    act(() => { viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, ctrlKey: true, bubbles: true, cancelable: true })); });
    await waitFor(() => expect(parseFloat(zoomOf(container.querySelector('.ms-cv-frame')))).toBeLessThan(parseFloat(zoomed)));
  });

  it('has no tool bar: no Select / Comment / Hand, no zoom buttons, no safe zones, and V / C / H do nothing', async () => {
    render(<Harness live={emptyLive()} />);
    await ready();
    expect(screen.queryByRole('toolbar', { name: /Strumenti/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Seleziona \(V\)|Commenta \(C\)|Mano \(H\)|Aumenta lo zoom|Riduci lo zoom/ })).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Zone sicure' })).toBeNull();
    for (const key of ['v', 'c', 'h']) fireEvent.keyDown(window, { key });
    expect(screen.queryByText('Clicca una tavola per commentare · Esc per uscire')).toBeNull();
  });
});

/** The product of every zoom and scale() on `el` and its ancestors (inline styles: jsdom has no layout). */
function netScale(el: Element): number {
  let k = 1;
  for (let e: Element | null = el.parentElement; e; e = e.parentElement) {
    const st = (e as HTMLElement).style;
    if (!st) continue;
    const z = parseFloat(st.zoom);
    if (Number.isFinite(z) && z > 0) k *= z;
    const m = /scale\(([^)]+)\)/.exec(st.transform);
    if (m) k *= parseFloat(m[1]!);
  }
  return k;
}

describe('CreativeCanvas · overlays stay screen-sized at any zoom', () => {
  it('at 50% the bubble, the pins and the board labels are not scaled, and sit at world point × zoom', async () => {
    const size = (dim: 'clientWidth' | 'clientHeight', v: number) => vi.spyOn(HTMLElement.prototype, dim, 'get')
      .mockImplementation(function (this: HTMLElement) { return this.classList.contains('ms-cv-viewport') ? v : 0; });
    // Report 40: 412 × 660 fits at exactly 50%, the two boards wrapped one under the other (654 px high; 55% would be 709).
    const w = size('clientWidth', 412);
    const h = size('clientHeight', 660);
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      // The 1:1 board (344×344 at 100%) on screen at 50%: 172×172 at the origin.
      const r = this.classList.contains('ms-cv-hit') ? { left: 0, top: 0, width: 172, height: 172 } : { left: 0, top: 0, width: 0, height: 0 };
      return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => r } as DOMRect;
    });
    try {
      const { container } = render(<Harness live={emptyLive()} />);
      await ready();
      const post = container.querySelector('[data-board="instagram-post-1x1"]') as HTMLElement;
      // The media keeps scaling…
      const frame = post.querySelector('.ms-cv-frame') as HTMLElement;
      expect(frame.style.zoom).toBe('0.5');
      expect(netScale(frame.querySelector('img')!)).toBe(0.5);
      // …the label does not.
      const head = post.querySelector('.ms-cv-board-head') as HTMLElement;
      // Only the format's name; the channel is its mark (accessible name), the full label the tooltip.
      expect(head.querySelector('.ms-cv-board-name')!.textContent).toBe('Post 1:1');
      expect(head.textContent).not.toContain('Instagram · ');
      expect(head.querySelector('.ms-ch[role="img"]')!.getAttribute('aria-label')).toBe('Instagram');
      expect(netScale(head)).toBe(1);
      expect(head.closest('[style*="zoom"]')).toBeNull();
      // The ellipsized name says itself in full on hover.
      expect(head.querySelector('.ms-cv-board-name')!.getAttribute('title')).toBe('Instagram · Post 1:1');
      // "Open editor" is screen-sized too, over the board, outside the zoomed frame; it still opens with the frame's rect.
      const open = within(post).getByRole('button', { name: 'Apri l’editor di Instagram · Post 1:1' });
      expect(netScale(open)).toBe(1);
      expect(open.closest('.ms-cv-frame')).toBeNull();
      expect(open.parentElement!.classList.contains('ms-cv-frame-wrap')).toBe(true);
      // Narrow boards on screen (< 170 px) switch Open editor to its icon alone: 9:16 is 152 px at 50%, 1:1 is 172 px.
      const tiktok = container.querySelector('[data-board="tiktok-9x16"]') as HTMLElement;
      expect(tiktok.querySelector('.ms-cv-frame-wrap')!.classList.contains('ms-narrow')).toBe(true);
      expect(post.querySelector('.ms-cv-frame-wrap')!.classList.contains('ms-narrow')).toBe(false);
      expect(post.classList.contains('ms-drafting')).toBe(false);

      // A comment at 25% / 50% of the board (click at 43,86 on the 172 px frame).
      commentOn('Instagram · Post 1:1');
      fireEvent.click(within(post).getByRole('button', { name: /^Commenta Instagram · Post 1:1/ }), { clientX: 43, clientY: 86, detail: 1 });
      const field = await screen.findByLabelText('Testo del commento');
      const bubble = field.closest('.ms-cv-bubble') as HTMLElement;
      // The board holding the open bubble paints above its neighbours (a bubble past its edge stays on top).
      expect(post.classList.contains('ms-drafting')).toBe(true);
      expect(tiktok.classList.contains('ms-drafting')).toBe(false);
      expect(netScale(bubble)).toBe(1);
      expect(netScale(field)).toBe(1);
      expect(bubble.closest('.ms-cv-frame')).toBeNull();
      // Anchor: the world point (0.25 × 344, 0.5 × 344) × zoom, from the board's screen origin (the pan is the layout's).
      const anchor = bubble.parentElement as HTMLElement;
      expect(anchor.classList.contains('ms-cv-frame-wrap')).toBe(true);
      expect(parseFloat(anchor.style.width)).toBeCloseTo(172);
      expect(parseFloat(bubble.style.left)).toBeCloseTo(0.25 * 344 * 0.5);
      expect(parseFloat(bubble.style.top)).toBeCloseTo(0.5 * 344 * 0.5);
      expect(bubble.style.left.endsWith('px')).toBe(true);

      await userEvent.type(field, 'Logo');
      await userEvent.click(screen.getByRole('button', { name: 'Commenta' }));
      const pin = within(post).getByRole('button', { name: 'Modifica il commento 1' });
      expect(netScale(pin)).toBe(1);
      expect(parseFloat(pin.style.left)).toBeCloseTo(0.25 * 344 * 0.5);
      expect(parseFloat(pin.style.top)).toBeCloseTo(0.5 * 344 * 0.5);

      // Zooming in moves the anchors with the board; the markers keep their size.
      cmd('=');
      await waitFor(() => expect(frame.style.zoom).toBe('0.6'));
      const moved = within(post).getByRole('button', { name: 'Modifica il commento 1' });
      expect(parseFloat(moved.style.left)).toBeCloseTo(0.25 * 344 * 0.6);
      expect(netScale(moved)).toBe(1);
    } finally { w.mockRestore(); h.mockRestore(); rect.mockRestore(); }
  });
});

describe('CreativeCanvas · overlays (round 2)', () => {
  it('Open editor, outside the zoomed frame, still hands the frame rect to T3', async () => {
    const { container } = render(<Harness live={emptyLive()} />);
    await ready();
    const post = container.querySelector('[data-board="instagram-post-1x1"]') as HTMLElement;
    const frame = post.querySelector('.ms-cv-frame') as HTMLElement;
    const rect = vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue({ left: 11, top: 22, width: 172, height: 172, x: 11, y: 22, right: 183, bottom: 194, toJSON: () => ({}) } as DOMRect);
    await userEvent.click(within(post).getByRole('button', { name: 'Apri l’editor di Instagram · Post 1:1' }));
    expect(rect).toHaveBeenCalled();
    expect(takeFrameOrigin('format:acme/lancio/instagram-post-1x1')).toMatchObject({ left: 11, top: 22, width: 172 });
  });

  it('the bubble re-measures its side when the zoom changes while it is open', async () => {
    const size = (dim: 'clientWidth' | 'clientHeight', v: number) => vi.spyOn(HTMLElement.prototype, dim, 'get')
      .mockImplementation(function (this: HTMLElement) { return this.classList.contains('ms-cv-viewport') ? v : 0; });
    const w = size('clientWidth', 412);
    const h = size('clientHeight', 660);
    const ow = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('ms-cv-bubble') ? 260 : 0; });
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const r = this.classList.contains('ms-cv-viewport') ? { left: 0, top: 0, width: 500, height: 800 }
        : this.classList.contains('ms-cv-frame-wrap') ? { left: 0, top: 0, width: parseFloat(this.style.width) || 0, height: parseFloat(this.style.height) || 0 }
          : this.classList.contains('ms-cv-hit') ? { left: 0, top: 0, width: 172, height: 172 } : { left: 0, top: 0, width: 0, height: 0 };
      return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => r } as DOMRect;
    });
    try {
      const { container } = render(<Harness live={emptyLive()} />);
      await ready();
      const post = container.querySelector('[data-board="instagram-post-1x1"]') as HTMLElement;
      expect(zoomOf(post.querySelector('.ms-cv-frame'))).toBe('0.5');
      commentOn('Instagram · Post 1:1');
      // At 90% of the board: 155 px from the left at 50% (room on the right), 310 px at 100% (no room: opens left).
      fireEvent.click(within(post).getByRole('button', { name: /^Commenta Instagram · Post 1:1/ }), { clientX: 155, clientY: 86, detail: 1 });
      await userEvent.type(await screen.findByLabelText('Testo del commento'), 'Più luce');
      const bubble = () => container.querySelector('.ms-cv-bubble') as HTMLElement;
      expect(bubble().classList.contains('ms-left')).toBe(false);
      // ⌘+ five times: 100%. The bubble's text field has the focus: the zoom still answers (it is not a typing key).
      for (let i = 0; i < 5; i++) cmd('=');
      await waitFor(() => expect(zoomOf(post.querySelector('.ms-cv-frame'))).toBe('1'));
      expect(bubble().classList.contains('ms-left')).toBe(true);
    } finally { w.mockRestore(); h.mockRestore(); ow.mockRestore(); rect.mockRestore(); }
  });
});

describe('CreativeCanvas · comments', () => {
  it('a click in comment mode opens a bubble whose text becomes a pin chip that can be edited and deleted', async () => {
    render(<Harness live={emptyLive()} />);
    await ready();
    // The board's own Comment button switches to comment mode on that board.
    commentOn('Instagram · Post 1:1');
    expect(screen.getByText('Clicca una tavola per commentare · Esc per uscire')).toBeTruthy();
    // Only that board takes the click.
    expect(screen.queryByRole('button', { name: /^Commenta TikTok/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Commenta Instagram · Post 1:1/ }), { clientX: 10, clientY: 10 });
    const field = await screen.findByLabelText('Testo del commento');
    expect(document.activeElement).toBe(field);
    await userEvent.type(field, 'Logo più piccolo, via');
    expect(screen.getByText('Clicca una tavola per commentare · Esc per uscire')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Commenta' }));
    expect(screen.queryByLabelText('Testo del commento')).toBeNull();
    // The pin is a numbered marker on the board and a chip in the composer, with its text.
    expect(screen.getByRole('button', { name: 'Modifica il commento 1' })).toBeTruthy();
    const chip = screen.getByRole('button', { name: /^Modifica il commento 1 ·/ });
    expect(chip.textContent).toContain('Logo più piccolo, via');
    // Edit from the chip.
    await userEvent.click(chip);
    const again = await screen.findByLabelText('Testo del commento');
    expect((again as HTMLTextAreaElement).value).toBe('Logo più piccolo, via');
    await userEvent.clear(again);
    await userEvent.type(again, 'Logo al 80%');
    await userEvent.click(screen.getByRole('button', { name: 'Salva' }));
    expect(screen.getByRole('button', { name: /^Modifica il commento 1 ·/ }).textContent).toContain('Logo al 80%');
    // Delete from the chip.
    await userEvent.click(screen.getByRole('button', { name: 'Rimuovi commento 1' }));
    expect(screen.queryByRole('button', { name: /Modifica il commento 1/ })).toBeNull();
  });

  it('sends the text with the pin through sendCreativeTurn', async () => {
    render(<Harness live={emptyLive()} />);
    await ready();
    commentOn('TikTok · Video 9:16');
    fireEvent.click(screen.getByRole('button', { name: /^Commenta TikTok/ }));
    await userEvent.type(await screen.findByLabelText('Testo del commento'), 'Titolo più in alto');
    // ⌘↵ in the bubble adds the comment.
    fireEvent.keyDown(screen.getByLabelText('Testo del commento'), { key: 'Enter', metaKey: true });
    expect(screen.queryByLabelText('Testo del commento')).toBeNull();
    await userEvent.type(screen.getByLabelText('Chiedi una modifica'), 'Ritmo più veloce');
    await userEvent.click(screen.getByRole('button', { name: 'Invia' }));
    await waitFor(() => expect(api.sendCreativeTurn).toHaveBeenCalledOnce());
    expect(api.sendCreativeTurn).toHaveBeenCalledWith('acme', 'lancio', {
      text: 'Ritmo più veloce',
      // A video board on the canvas comments at 0 s (frame-accurate pins come with the format view).
      pins: [{ format: 'tiktok-9x16', x: 0.5, y: 0.5, timeSec: 0, note: 'Titolo più in alto' }],
      // "Applies to" defaults to the formats of the comments (spec §2.5).
      formats: ['tiktok-9x16'],
    });
    // Sent: the chips are gone.
    await waitFor(() => expect(screen.queryByRole('button', { name: /Modifica il commento 1/ })).toBeNull());
  });

  it('Escape drops the open bubble, then leaves comment mode', async () => {
    render(<Harness live={emptyLive()} />);
    await ready();
    commentOn('Instagram · Post 1:1');
    fireEvent.click(screen.getByRole('button', { name: /^Commenta Instagram/ }));
    const field = await screen.findByLabelText('Testo del commento');
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.queryByLabelText('Testo del commento')).toBeNull();
    expect(screen.getByText('Clicca una tavola per commentare · Esc per uscire')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText('Clicca una tavola per commentare · Esc per uscire')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Commenta Instagram/ })).toBeNull();
  });

  it('"Inizia a commentare" in the Comments tab takes a comment on any board', async () => {
    render(<Harness live={emptyLive()} />);
    await ready();
    // Server phase 5: the Client tab exists only behind the platform.
    expect(screen.queryByRole('tab', { name: /Cliente/ })).toBeNull();
    await userEvent.click(screen.getByRole('tab', { name: /Commenti/ }));
    expect(screen.getByText('Passa sopra un formato, scegli Commenta e clicca il punto.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /^Inizia a commentare/ }));
    expect(screen.getByRole('button', { name: /^Commenta Instagram/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Commenta TikTok/ })).toBeTruthy();
  });
});

/** Opens the ★ badge of a board (its versions popover). */
const openBadge = async (label: RegExp) => {
  await userEvent.click(screen.getByRole('button', { name: label }));
  return screen.findByRole('dialog', { name: /^Versioni di / });
};
/** Views version `n` on the post board (its badge popover). */
const viewOnPost = async (n: number) => {
  const pop = await openBadge(/^Instagram · Post 1:1: si esporta la v\d/);
  await userEvent.click(within(pop).getByRole('button', { name: new RegExp(`^Guarda la v${n} `) }));
};

describe('CreativeCanvas · versions', () => {
  it('follows new versions with a toast, and viewing v1 on a board changes only that board, also when a new version lands', async () => {
    detail = makeDetail([version(1, 'Dal brief')]);
    const { rerender } = render(<Harness live={emptyLive()} />);
    expect(((await ready()) as HTMLImageElement).getAttribute('src')).toBe('/f/acme/lancio/outputs/v1/post.png');
    detail = makeDetail([version(1, 'Dal brief'), version(2, 'Logo più piccolo')]);
    await act(async () => { rerender(<Harness live={{ ...emptyLive(), creativeTicks: { 'acme/lancio': 1 } } as unknown as EventsState} />); });
    await waitFor(() => expect(screen.getByRole('img', { name: /Post 1:1 v2/ }).getAttribute('src')).toBe('/f/acme/lancio/outputs/v2/post.png'));
    // The video board shows its poster.
    expect(screen.getByRole('img', { name: /TikTok.* v2/ }).getAttribute('src')).toBe('/f/acme/lancio/outputs/v2/.previews/tiktok.mp4.jpg');

    // Back to v1 on the post board, from its history.
    const pop = await openBadge(/^Instagram · Post 1:1: si esporta la v2/);
    expect(within(pop).getByText('Logo più piccolo')).toBeTruthy();
    await userEvent.click(within(pop).getByRole('button', { name: /^Guarda la v1 / }));
    await waitFor(() => expect(screen.getByRole('img', { name: /Post 1:1 v1/ }).getAttribute('src')).toBe('/f/acme/lancio/outputs/v1/post.png'));
    expect(screen.getByRole('img', { name: /TikTok.* v2/ })).toBeTruthy();
    // A new version moves the ★ but does not steal the view.
    detail = makeDetail([version(1), version(2), version(3)]);
    await act(async () => { rerender(<Harness live={{ ...emptyLive(), creativeTicks: { 'acme/lancio': 2 } } as unknown as EventsState} />); });
    await waitFor(() => expect(screen.getByRole('img', { name: /TikTok.* v3/ })).toBeTruthy());
    expect(screen.getByRole('img', { name: /Post 1:1 v1/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Instagram · Post 1:1: si esporta la v3/ })).toBeTruthy();
    expect(screen.getByText('stai guardando la v1')).toBeTruthy();
  });

  it('Restart from here (a board’s version) and Scarica (the timeline) call the API for the version', async () => {
    detail = makeDetail([version(1), version(2)]);
    render(<Harness live={emptyLive()} />);
    await ready();
    await viewOnPost(1);
    const pop = await openBadge(/^Instagram · Post 1:1: si esporta la v2/);
    expect(within(pop).getByText('La prossima modifica parte dalla v1. Le versioni successive restano nella cronologia.')).toBeTruthy();
    await userEvent.click(within(pop).getByRole('button', { name: 'Riparti da qui' }));
    expect(api.restoreVersion).toHaveBeenCalledWith('acme', 'lancio', 1);
    await userEvent.click(screen.getByRole('button', { name: 'Altre azioni' }));
    await userEvent.click(within(await screen.findByRole('menu', { name: 'Altre azioni' })).getByRole('menuitem', { name: 'Cronologia delle versioni' }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await userEvent.click(within(await screen.findByRole('dialog', { name: 'Versioni' })).getByRole('button', { name: 'Scarica' }));
    await waitFor(() => expect(api.exportVersion).toHaveBeenCalledWith('acme', 'lancio', 2));
    click.mockRestore();
  });

  it('Compare (a board’s versions) opens the slider between two versions of that format', async () => {
    detail = makeDetail([version(1), version(2)]);
    render(<Harness live={emptyLive()} />);
    await ready();
    await userEvent.click(within(await openBadge(/^Instagram · Post 1:1: si esporta la v2/)).getByRole('button', { name: 'Confronta' }));
    const dialog = await screen.findByRole('dialog', { name: 'Confronta le versioni' });
    const slider = within(dialog).getByRole('slider', { name: 'Posizione del divisore' });
    expect(slider.getAttribute('aria-valuenow')).toBe('50');
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(slider.getAttribute('aria-valuenow')).toBe('55');
    // Previous version on the left, the shown one on the right.
    expect(within(dialog).getByRole('img', { name: /v1$/ }).getAttribute('src')).toBe('/f/acme/lancio/outputs/v1/post.png');
    expect(within(dialog).getByRole('img', { name: /v2$/ }).getAttribute('src')).toBe('/f/acme/lancio/outputs/v2/post.png');
  });
});

describe('CreativeCanvas · store pack export', () => {
  const pack = { app: { name: 'Fotonica', tagline: '' }, stores: ['appstore' as const], devices: { appstore: ['iphone-69' as const] }, screenshots: [{ caption: 'Uno', screen: null }], preview: false };

  it('has no pack export without brief.storePack', async () => {
    render(<Harness live={emptyLive()} />);
    await ready();
    expect(screen.queryByRole('button', { name: 'Esporta pacchetto' })).toBeNull();
  });

  it('report 46: with brief.storePack the top bar Export (not the pack group) offers the pack export for the version on screen', async () => {
    const base = makeDetail([version(1, 'Dal brief')]);
    // Report 48: the pack's own screenshot is in the brief (the dialog lists the pack's files), next to formats outside the pack.
    detail = makeDetail([version(1, 'Dal brief')], { brief: { ...base.creative.brief, formats: [...base.creative.brief.formats, 'appstore-iphone-69'], storePack: pack } });
    render(<Harness live={emptyLive()} />);
    await ready();
    expect(screen.queryByRole('button', { name: 'Esporta pacchetto' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Esporta' }));
    // The brief's formats are outside the pack: Export asks first.
    await userEvent.click(within(await screen.findByRole('dialog', { name: 'Cosa vuoi esportare?' })).getByRole('button', { name: /^Pacchetto store/ }));
    const dialog = await screen.findByRole('dialog', { name: /pacchetto store/ });
    await userEvent.click(within(dialog).getByRole('button', { name: /^Esporta \d+ file$/ }));
    await waitFor(() => expect(api.exportStorePack).toHaveBeenCalledWith('acme', 'lancio', 1, {}));
    expect(await within(dialog).findByText('tasky-store-pack/AppStore/en/iphone-69/01-a.png')).toBeTruthy();
  });
});

describe('CreativeCanvas · export', () => {
  it('exports only the chosen formats into a download (no folder) and offers it once the job is done', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const { rerender } = render(<Harness live={emptyLive()} />);
    await ready();
    await userEvent.click(screen.getByRole('button', { name: 'Esporta' }));
    const dialog = await screen.findByRole('dialog', { name: 'Esporta le versioni ★ di “Lancio estivo”' });
    // One row per format with its final name.
    expect(within(dialog).getByText('lancio-estivo-instagram-post-1x1-v1.png', { selector: '.ms-exp-row .ms-exp-file' })).toBeTruthy();
    expect(within(dialog).getByText('lancio-estivo-tiktok-9x16-v1.mp4')).toBeTruthy();
    expect(within(dialog).queryByLabelText('Cartella di destinazione')).toBeNull();
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /^Esporta TikTok/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Esporta 1 file' }));
    await waitFor(() => expect(api.exportPicksJob).toHaveBeenCalledOnce());
    expect(api.exportPicksJob).toHaveBeenCalledWith('acme', 'lancio', { picks: { 'instagram-post-1x1': 1 }, pattern: '{title}-{format}-v{v}', date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), quality: 'high' });
    await within(dialog).findByRole('button', { name: 'Annulla export' });
    const name = 'lancio-estivo-instagram-post-1x1-v1.png';
    const done = exportJob({ state: 'succeeded', export: { stage: 'done', pct: 100, files: [name], download: { id: 'a1b2c3d4e5f60718', files: [name], zipBytes: 100, expiresAt: Date.now() + 60_000 } } });
    rerender(<Harness live={{ ...emptyLive(), jobs: { e1: done } } as unknown as EventsState} />);
    expect(await within(dialog).findByText('1 file esportato')).toBeTruthy();
    // One file: «Scarica» on it.
    await userEvent.click(within(dialog).getByRole('button', { name: `Scarica ${name}` }));
    expect(click).toHaveBeenCalledOnce();
    // No second export from the success screen.
    expect(within(dialog).queryByRole('button', { name: /^Esporta \d/ })).toBeNull();
    click.mockRestore();
  });

  it('shows a refused export in place', async () => {
    api.exportPicksJob.mockRejectedValueOnce(new Error('Non è stato possibile scrivere l’export: riprova'));
    render(<Harness live={emptyLive()} />);
    await ready();
    await userEvent.click(screen.getByRole('button', { name: 'Esporta' }));
    const dialog = await screen.findByRole('dialog', { name: 'Esporta le versioni ★ di “Lancio estivo”' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Esporta 2 file' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Non è stato possibile scrivere');
    expect(api.exportPicksJob).toHaveBeenCalledWith('acme', 'lancio', { picks: { 'instagram-post-1x1': 1, 'tiktok-9x16': 1 }, pattern: '{title}-{format}-v{v}', date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), quality: 'high' });
  });
});

describe('CreativeCanvas · the export toast\'s «Scarica» (server phase 6)', () => {
  const name = 'lancio-estivo-instagram-post-1x1-v1.png';
  const finished = () => exportJob({ state: 'succeeded', export: { stage: 'done', pct: 100, files: [name, 'b.mp4'],
    download: { id: 'a1b2c3d4e5f60718', files: [name, 'b.mp4'], zipBytes: 2048, expiresAt: Date.now() + 60_000 } } });
  const dialog = () => screen.findByRole('dialog', { name: 'Esporta le versioni ★ di “Lancio estivo”' });

  it('requestExportResult opens the dialog on the finished job\'s download', async () => {
    const { requestExportResult } = await import('../src/shell/intents.ts');
    render(<Harness live={{ ...emptyLive(), jobs: { e1: finished() } } as unknown as EventsState} />);
    await ready();
    act(() => requestExportResult('acme', 'lancio', 'e1'));
    const d = await dialog();
    expect(await within(d).findByRole('button', { name: /^Scarica lo zip \(2(,0)? KB\)$/ })).toBeTruthy();
    expect(within(d).getByText(name)).toBeTruthy();
  });

  it('a job the live jobs no longer have says the export is not available (never the running state)', async () => {
    const { requestExportResult } = await import('../src/shell/intents.ts');
    render(<Harness live={emptyLive()} />);
    await ready();
    act(() => requestExportResult('acme', 'lancio', 'gone'));
    const d = await dialog();
    expect(await within(d).findByText('Questo export non è più disponibile: esporta di nuovo')).toBeTruthy();
    expect(within(d).queryByRole('button', { name: 'Annulla export' })).toBeNull();
  });

  it('a request nobody took in time never opens the dialog later', async () => {
    const { requestExportResult, EXPORT_RESULT_TTL_MS } = await import('../src/shell/intents.ts');
    requestExportResult('acme', 'lancio', 'e1');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + EXPORT_RESULT_TTL_MS + 1);
    try {
      render(<Harness live={{ ...emptyLive(), jobs: { e1: finished() } } as unknown as EventsState} />);
      await ready();
      expect(screen.queryByRole('dialog', { name: 'Esporta le versioni ★ di “Lancio estivo”' })).toBeNull();
    } finally { clock.mockRestore(); }
  });
});

describe('CreativeCanvas · bar and states', () => {
  it('renames the creative from the bar with F2', async () => {
    render(<Harness live={emptyLive()} />);
    await ready();
    expect(screen.getByRole('button', { name: 'Rinomina “Lancio estivo” (F2)' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'F2' });
    const field = screen.getByLabelText('Titolo della creatività') as HTMLInputElement;
    expect(document.activeElement).toBe(field);
    await userEvent.clear(field);
    await userEvent.type(field, 'Estate 2026{Enter}');
    expect(api.updateCreative).toHaveBeenCalledWith('acme', 'lancio', { title: 'Estate 2026' });
  });

  it('opens the editor of a board on double click, keeping its rect for the shared-element transition', async () => {
    render(<Harness live={emptyLive()} />);
    await ready();
    const frame = screen.getByRole('img', { name: /Post 1:1 v1/ }).closest('[data-frame]')!;
    fireEvent.doubleClick(frame);
    expect(location.hash).toBe('#/p/acme/c/lancio/f/instagram-post-1x1');
    expect(takeFrameOrigin('format:acme/lancio/instagram-post-1x1')).not.toBeNull();
    // Taken once.
    expect(takeFrameOrigin('format:acme/lancio/instagram-post-1x1')).toBeNull();
  });

  it('without a version shows the boards waiting and offers Generate', async () => {
    detail = makeDetail([]);
    render(<Harness live={emptyLive()} />);
    expect(await screen.findByText('Ancora niente di generato')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Esporta' }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(screen.getAllByRole('button', { name: 'Genera' })[0]!);
    expect(api.sendCreativeTurn).toHaveBeenCalledWith('acme', 'lancio', {});
  });

  it('explains a load failure with Try again', async () => {
    api.getCreative.mockRejectedValueOnce(new Error('rete assente'));
    render(<Harness live={emptyLive()} />);
    expect((await screen.findByRole('alert')).textContent).toContain('rete assente');
    await userEvent.click(screen.getByRole('button', { name: 'Riprova' }));
    expect(await ready()).toBeTruthy();
  });

  it('shows no safe zones: they are in the format view only (decision 973)', async () => {
    detail = makeDetail([version(1)]);
    const { container } = render(<Harness live={emptyLive()} />);
    await ready();
    expect(container.querySelector('.ms-cv-safe')).toBeNull();
    expect(screen.queryByText('Didascalia e pulsanti')).toBeNull();
  });
});

describe('CreativeCanvas · ported checks', () => {
  it('shows an alert, not unknown presets, when the catalog fails to load', async () => {
    api.getFormats.mockRejectedValueOnce(new Error('catalogo irraggiungibile'));
    render(<Harness live={emptyLive()} />);
    expect((await screen.findByRole('alert')).textContent).toContain('catalogo irraggiungibile');
    expect(screen.queryByText(/preset sconosciuto/)).toBeNull();
  });

  it('shows the catalog fallback error as a note, and marks missing and unverified outputs', async () => {
    api.getFormats.mockResolvedValueOnce({ presets: DEFAULT_FORMATS, error: 'catalogo non valido', path: '/x' });
    detail = makeDetail([version(1, '', [{ ...out('instagram-post-1x1', 'post.png'), verified: false }])]);
    render(<Harness live={emptyLive()} />);
    expect(await screen.findByText('catalogo non valido')).toBeTruthy();
    expect(screen.getByText('Mancante in v1')).toBeTruthy();
    expect(screen.getByText('non verificato')).toBeTruthy();
  });

  it('shows the ★ of every board again after the user sends a message', async () => {
    detail = makeDetail([version(1), version(2)]);
    const { rerender } = render(<Harness live={emptyLive()} />);
    await ready();
    await viewOnPost(1);
    await waitFor(() => expect(screen.getByRole('img', { name: /Post 1:1 v1/ })).toBeTruthy());
    await userEvent.type(screen.getByLabelText('Chiedi una modifica'), 'Più luce');
    await userEvent.click(screen.getByRole('button', { name: 'Invia' }));
    detail = makeDetail([version(1), version(2), version(3)]);
    await act(async () => { rerender(<Harness live={{ ...emptyLive(), creativeTicks: { 'acme/lancio': 5 } } as unknown as EventsState} />); });
    await waitFor(() => expect(screen.getByRole('img', { name: /Post 1:1 v3/ })).toBeTruthy());
  });

  it('keeps the export on the version it was opened for when a new version arrives', async () => {
    const { rerender } = render(<Harness live={emptyLive()} />);
    await ready();
    await userEvent.click(screen.getByRole('button', { name: 'Esporta' }));
    const dialog = await screen.findByRole('dialog', { name: 'Esporta le versioni ★ di “Lancio estivo”' });
    detail = makeDetail([version(1), version(2)]);
    await act(async () => { rerender(<Harness live={{ ...emptyLive(), creativeTicks: { 'acme/lancio': 1 } } as unknown as EventsState} />); });
    await waitFor(() => expect(screen.getByRole('img', { name: /Post 1:1 v2/ })).toBeTruthy());
    // The rows keep the ★ the dialog opened with (v1), not the new version.
    expect(within(dialog).getAllByText('★ v1', { selector: '.ms-exp-ver' })).toHaveLength(2);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Esporta 2 file' }));
    await waitFor(() => expect(api.exportPicksJob).toHaveBeenCalledWith('acme', 'lancio', { picks: { 'instagram-post-1x1': 1, 'tiktok-9x16': 1 }, pattern: '{title}-{format}-v{v}', date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), quality: 'high' }));
  });

  it('ignores canvas shortcuts from a page that is leaving', async () => {
    const { container } = render(<div className="ms-page"><Harness live={emptyLive()} /></div>);
    await ready();
    // No data-page-active: PageHost keeps this page mounted only for its exit.
    const zoom = zoomOf(container.querySelector('.ms-cv-frame'));
    cmd('=');
    fireEvent.keyDown(window, { key: 'F2' });
    expect(zoomOf(container.querySelector('.ms-cv-frame'))).toBe(zoom);
    expect(screen.queryByLabelText('Titolo della creatività')).toBeNull();
    container.querySelector('.ms-page')!.setAttribute('data-page-active', '');
    fireEvent.keyDown(window, { key: 'F2' });
    expect(await screen.findByLabelText('Titolo della creatività')).toBeTruthy();
  });
});

describe('CreativeCanvas · review round 1', () => {
  const pinOnPost = async (text: string) => {
    commentOn('Instagram · Post 1:1');
    fireEvent.click(screen.getByRole('button', { name: /^Commenta Instagram · Post 1:1/ }));
    await userEvent.type(await screen.findByLabelText('Testo del commento'), text);
    await userEvent.click(screen.getByRole('button', { name: 'Commenta' }));
  };
  const pickVersion = viewOnPost;

  it('comments only on the core pin source (the latest): a board viewing another version takes none and hides its pins', async () => {
    detail = makeDetail([version(1), version(2)]);
    render(<Harness live={emptyLive()} />);
    await ready();
    await pinOnPost('Più contrasto');
    expect(screen.getByRole('button', { name: 'Modifica il commento 1' })).toBeTruthy();
    await pickVersion(1);
    await waitFor(() => expect(screen.getByRole('img', { name: /Post 1:1 v1/ })).toBeTruthy());
    // A compact pill at the bottom, not the floating banner over the boards' headers.
    expect(screen.getByText('I commenti valgono per la v2: usa Riparti da qui per commentare questa versione.').classList.contains('ms-cv-lockpill')).toBe(true);
    expect(document.querySelector('.ms-cv-hint.ms-lock')).toBeNull();
    // The TikTok board still shows v2: it keeps its Comment, but the post board has none and takes no comment.
    expect(screen.queryByRole('button', { name: 'Commenta un punto di Instagram · Post 1:1' })).toBeNull();
    commentOn('TikTok · Video 9:16');
    expect(screen.queryByRole('button', { name: /^Commenta Instagram · Post 1:1/ })).toBeNull();
    expect(screen.getByRole('button', { name: /^Commenta TikTok/ })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    // The v2 pin is not drawn on the v1 board, but it is still pending for v2 (its chip stays).
    expect(screen.queryByRole('button', { name: 'Modifica il commento 1' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Modifica il commento 1 ·/ })).toBeTruthy();
    // Its chip brings the board back to the file the comment is on.
    await userEvent.click(screen.getByRole('button', { name: /^Modifica il commento 1 ·/ }));
    await waitFor(() => expect(screen.getByRole('img', { name: /Post 1:1 v2/ })).toBeTruthy());
    expect(within(screen.getByRole('group', { name: 'Commento 1' })).getByRole('textbox')).toBeTruthy();
  });

  it('with a resume point, comments go on that version and not on the latest', async () => {
    detail = makeDetail([version(1), version(2)], { resumeFrom: { version: 1, sessionId: 's' } });
    render(<Harness live={emptyLive()} />);
    await ready();
    // The ★ (the latest, v2) is on every board: not the pin source, so no board offers Comment.
    expect(screen.queryByRole('button', { name: /^Commenta un punto di/ })).toBeNull();
    expect(screen.getByText('I commenti valgono per la v1: usa Riparti da qui per commentare questa versione.')).toBeTruthy();
    await pickVersion(1);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Commenta un punto di Instagram · Post 1:1' })).toBeTruthy());
    await pinOnPost('Tieni questo');
    await userEvent.click(screen.getByRole('button', { name: 'Invia' }));
    await waitFor(() => expect(api.sendCreativeTurn).toHaveBeenCalledWith('acme', 'lancio', {
      text: '', pins: [expect.objectContaining({ note: 'Tieni questo', format: 'instagram-post-1x1' })], formats: ['instagram-post-1x1'],
    }));
  });

  it('a failed send keeps the pins', async () => {
    api.sendCreativeTurn.mockRejectedValueOnce(new Error('rete'));
    render(<Harness live={emptyLive()} />);
    await ready();
    await pinOnPost('Logo');
    await userEvent.click(screen.getByRole('button', { name: 'Invia' }));
    await waitFor(() => expect(api.sendCreativeTurn).toHaveBeenCalledOnce());
    expect(await screen.findByText(/Impossibile inviare|Non è stato possibile|riprova/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Modifica il commento 1 ·/ })).toBeTruthy();
  });

  it('a pin added while the send is in flight stays pending', async () => {
    let finish!: () => void;
    api.sendCreativeTurn.mockImplementationOnce(() => new Promise((r) => { finish = () => r({ id: 'j9', key: 'k', kind: 'creative', label: 'x', state: 'queued', createdAt: at }); }));
    render(<Harness live={emptyLive()} />);
    await ready();
    await pinOnPost('Primo');
    await userEvent.click(screen.getByRole('button', { name: 'Invia' }));
    await pinOnPost('Secondo');
    await act(async () => { finish(); });
    await waitFor(() => expect(screen.queryByText('Primo')).toBeNull());
    expect(screen.getByRole('button', { name: /^Modifica il commento 1 ·/ }).textContent).toContain('Secondo');
  });

  it('double click opens the editor, but not while placing a comment', async () => {
    render(<Harness live={emptyLive()} />);
    await ready();
    commentOn('TikTok · Video 9:16');
    fireEvent.doubleClick(screen.getByRole('img', { name: /Post 1:1 v1/ }).closest('[data-frame]')!);
    expect(location.hash).toBe('#/p/acme/c/lancio');
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.doubleClick(screen.getByRole('img', { name: /Post 1:1 v1/ }).closest('[data-frame]')!);
    expect(location.hash).toBe('#/p/acme/c/lancio/f/instagram-post-1x1');
  });

  it('a click on the canvas keeps a bubble with text, and closes an empty one', async () => {
    render(<Harness live={emptyLive()} />);
    await ready();
    commentOn('Instagram · Post 1:1');
    fireEvent.click(screen.getByRole('button', { name: /^Commenta Instagram · Post 1:1/ }));
    await screen.findByLabelText('Testo del commento');
    const viewport = document.querySelector('.ms-cv-viewport')!;
    fireEvent.click(viewport);
    expect(screen.queryByLabelText('Testo del commento')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Commenta Instagram · Post 1:1/ }));
    await userEvent.type(await screen.findByLabelText('Testo del commento'), 'Non perdermi');
    fireEvent.click(viewport);
    expect((screen.getByLabelText('Testo del commento') as HTMLTextAreaElement).value).toBe('Non perdermi');
  });

  it('the export may be closed while it runs: it goes on, and the bar\'s Export shows its progress (user reports 19, 20)', async () => {
    const { rerender } = render(<Harness live={emptyLive()} />);
    await ready();
    await userEvent.click(screen.getByRole('button', { name: 'Esporta' }));
    const dialog = await screen.findByRole('dialog', { name: 'Esporta le versioni ★ di “Lancio estivo”' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Esporta 2 file' }));
    await within(dialog).findByRole('button', { name: 'Annulla export' });
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Esporta le versioni ★ di “Lancio estivo”' })).toBeNull());
    expect(api.cancelJob).not.toHaveBeenCalled();
    rerender(<Harness live={{ ...emptyLive(), jobs: { e1: exportJob({ export: { stage: 'rendering', pct: 26, renders: ['r1'] } }) } } as unknown as EventsState} />);
    const button = await screen.findByRole('button', { name: 'Esportazione 26%' });
    expect(button.classList.contains('ms-cv-export')).toBe(true);
    // The progress is inside the control: no pill or bar next to it.
    expect(document.querySelector('.ms-fv-render, .ms-fv-render-bar')).toBeNull();
  });

  it('Restart from here: Undo only when there was a resume point, restoring exactly that version', async () => {
    const { __resetToasts, getToasts } = await import('../src/ui/toast.tsx');
    const restart = async (pick: number) => {
      await pickVersion(pick);
      await userEvent.click(within(await openBadge(/^Instagram · Post 1:1: si esporta/)).getByRole('button', { name: 'Riparti da qui' }));
      await waitFor(() => expect(getToasts().some((x) => x.text === `Le prossime modifiche partono dalla v${pick}`)).toBe(true));
      return getToasts().find((x) => x.text === `Le prossime modifiche partono dalla v${pick}`)!;
    };
    // No resume point before: no exact undo exists, so no Undo.
    __resetToasts();
    detail = makeDetail([version(1), version(2)]);
    const first = render(<Harness live={emptyLive()} />);
    await ready();
    expect((await restart(1)).action).toBeUndefined();
    first.unmount();
    // With a resume point (v2 of 3), Undo restores exactly v2.
    __resetToasts();
    detail = makeDetail([version(1), version(2), version(3)], { resumeFrom: { version: 2, sessionId: 's' } });
    render(<Harness live={emptyLive()} />);
    await ready();
    const item = await restart(1);
    expect(item.action?.label).toBe('Annulla');
    act(() => item.action!.run());
    await waitFor(() => expect(api.restoreVersion).toHaveBeenLastCalledWith('acme', 'lancio', 2));
    __resetToasts();
  });

  it('while a resume point is set, the latest version offers Restart from here as the way back', async () => {
    detail = makeDetail([version(1), version(2)], { resumeFrom: { version: 1, sessionId: 's' } });
    render(<Harness live={emptyLive()} />);
    await ready();
    // v2 (the latest, the ★) is on screen.
    await userEvent.click(within(await openBadge(/^Instagram · Post 1:1: si esporta la v2/)).getByRole('button', { name: 'Riparti da qui' }));
    expect(api.restoreVersion).toHaveBeenCalledWith('acme', 'lancio', 2);
    // On the resume version itself there is nothing to restart.
    await pickVersion(1);
    expect(within(await openBadge(/^Instagram · Post 1:1: si esporta/)).queryByRole('button', { name: 'Riparti da qui' })).toBeNull();
  });

  it('the brief tab says which assets are only for this creative and saves one in Assets (report 62)', async () => {
    detail = makeDetail([version(1, 'Dal brief')], { brief: { ...detail.creative.brief, assets: ['assets/mood.png', 'assets/logo.png'] } });
    api.listAssets.mockResolvedValueOnce({ assets: [], error: null, unregistered: [], creativeReferences: [{ file: 'mood.png' }] });
    render(<Harness live={emptyLive()} />);
    await ready();
    await userEvent.click(screen.getByRole('tab', { name: 'Brief' }));
    const save = await screen.findByRole('button', { name: 'Salva negli Asset: mood.png' });
    expect(screen.getByText('Solo per questa creatività')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Salva negli Asset: logo.png' })).toBeNull();
    await userEvent.click(save);
    expect(api.setAssetReference).toHaveBeenCalledWith('acme', 'mood.png', false);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Salva negli Asset: mood.png' })).toBeNull());
  });

  it('a legacy creative: adding a non-linked format warns before "Save and regenerate" that it converts with the agent; a linked one does not (I4)', async () => {
    render(<Harness live={emptyLive()} />);
    await ready();
    await userEvent.click(screen.getByRole('tab', { name: 'Brief' }));
    await userEvent.click(screen.getByRole('button', { name: 'Modifica il brief' }));
    const form = document.querySelector('.ms-brief-form') as HTMLElement;
    const notice = () => within(form).queryByText(/Rigenerare converte ogni formato in una composizione con l’agente/);
    // Unchanged formats: regenerating a legacy creative converts it.
    expect(notice()).toBeTruthy();
    // Shorts is linked to TikTok (9:16) by the save: copied without the agent, no conversion.
    await userEvent.click(within(within(form).getByRole('group', { name: 'YouTube' })).getByRole('button', { name: /Shorts/ }));
    expect(notice()).toBeNull();
    // A 16:9 format has no primary: everything converts.
    await userEvent.click(within(within(form).getByRole('group', { name: 'YouTube' })).getAllByRole('button', { name: /^Video/ })[0]!);
    expect(notice()).toBeTruthy();
  });

  it('a v2 creative shows no conversion notice', async () => {
    detail = makeDetail([{ ...version(1, 'Dal brief', []), compositions: [{ format: 'instagram-post-1x1', dir: 'compositions/instagram-post-1x1', hash: 'c'.repeat(64) }, { format: 'tiktok-9x16', dir: 'compositions/tiktok-9x16', hash: 'b'.repeat(64) }] }]);
    render(<Harness live={emptyLive()} />);
    await ready();
    await userEvent.click(screen.getByRole('tab', { name: 'Brief' }));
    await userEvent.click(screen.getByRole('button', { name: 'Modifica il brief' }));
    expect(within(document.querySelector('.ms-brief-form') as HTMLElement).queryByText(/converte ogni formato/)).toBeNull();
  });

  it('edits the brief with ui controls: length segments, format chips, same save semantics', async () => {
    render(<Harness live={emptyLive()} />);
    await ready();
    await userEvent.click(screen.getByRole('tab', { name: 'Brief' }));
    await userEvent.click(screen.getByRole('button', { name: 'Modifica il brief' }));
    const form = document.querySelector('.ms-brief-form') as HTMLElement;
    // No native select, checkbox or number field.
    expect(form.querySelector('select, input[type="checkbox"], input[type="number"]')).toBeNull();
    await userEvent.click(within(form).getByRole('radio', { name: '15 s' }));
    await userEvent.click(within(within(form).getByRole('group', { name: 'YouTube' })).getByRole('button', { name: /Shorts/ }));
    await userEvent.click(within(form).getByRole('button', { name: 'Salva e rigenera' }));
    await waitFor(() => expect(api.sendCreativeTurn).toHaveBeenCalledWith('acme', 'lancio', {}));
    expect(api.updateCreative).toHaveBeenCalledWith('acme', 'lancio', expect.objectContaining({
      title: 'Lancio estivo',
      brief: expect.objectContaining({ durationSec: 15, formats: ['instagram-post-1x1', 'tiktok-9x16', 'youtube-shorts-9x16'] }),
    }));
  });
});


describe('CreativeCanvas · tokens (Phase 8)', () => {
  const used = { tokens: { input: 30_000, output: 8_000, cacheRead: 900_000, cacheWrite: 400 }, costUsd: 0.42 };
  const withUsage = (v: VersionEntry, usage = used): VersionEntry => ({ ...v, usage });

  it('the version card shows tokens and cost with a breakdown and the billing note; a version without usage shows none', async () => {
    detail = makeDetail([version(1, 'Dal brief'), withUsage(version(2, 'Più caldo'))]);
    conversation = [
      { type: 'version', at, n: 1, status: 'complete' },
      { type: 'user', at, text: 'Più caldo', pins: [], attachments: [] },
      { type: 'version', at, n: 2, status: 'complete' },
    ];
    const live = { ...emptyLive(), today: { day: '2026-10-09', tokens: 0, billing: 'subscription', jobs: {} } } as unknown as EventsState;
    render(<Harness live={live} />);
    await ready();
    const cards = await waitFor(() => { const c = [...document.querySelectorAll('.ms-convo-version')]; expect(c).toHaveLength(2); return c as HTMLElement[]; });
    expect(cards[0]!.textContent).not.toMatch(/token/);
    const badge = within(cards[1]!).getByRole('button', { name: /^38,4k token · 0,42/ });
    await userEvent.click(badge);
    const pop = await screen.findByRole('dialog', { name: 'Dettaglio dei token' });
    expect(within(pop).getByText('30.000')).toBeTruthy();
    expect(within(pop).getByText('900.000')).toBeTruthy(); // cache reads only here
    expect(pop.textContent).toContain('Rientra nel tuo piano Claude');
  });

  const ledger = (tokens: Partial<UsageReport['total']['tokens']>, costUsd: number | null, estimated?: boolean): UsageReport => ({
    from: at, to: at, total: { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...tokens }, costUsd, ...(estimated ? { estimated } : {}) },
    byDay: [], byProject: [], byKind: [], paid: { costUsd: 0, calls: 0, byDay: [], byService: [], byKind: [], byProject: [] }, trackedSince: at, billing: 'subscription', utcOffsetMinutes: 0,
  });

  it('the Brief panel shows the ledger total of the creative (failed and cancelled runs included), asked for this creative only', async () => {
    detail = makeDetail([withUsage(version(1, 'Dal brief')), withUsage(version(2))]);
    // The versions sum to 76.8k; the ledger also has a failed run.
    api.getUsage.mockResolvedValue(ledger({ input: 100_000, output: 20_000, cacheWrite: 30_000, cacheRead: 999_999 }, 0.5));
    render(<Harness live={emptyLive()} />);
    await ready();
    await userEvent.click(screen.getByRole('tab', { name: 'Brief' }));
    const value = (await screen.findByText('150,0k token', { exact: false })).closest('.ms-cv-brief-row')!;
    expect(value.textContent).toContain('150,0k token · 0,50');
    expect(value.textContent).not.toContain('≥');
    expect(value.textContent).not.toContain('non sono incluse');
    expect(api.getUsage).toHaveBeenCalledWith({ project: 'acme', creative: 'lancio' });
  });

  it('versions made before tracking, or a partial ledger, make the total a lower bound (≥)', async () => {
    detail = makeDetail([version(1, 'Dal brief'), withUsage(version(2))]);
    api.getUsage.mockResolvedValue(ledger({ input: 50_000 }, 0.2));
    render(<Harness live={emptyLive()} />);
    await ready();
    await userEvent.click(screen.getByRole('tab', { name: 'Brief' }));
    const value = (await screen.findByText(/≥ 50,0k token/)).closest('.ms-cv-brief-row')!;
    expect(value.textContent).toContain('non sono incluse');
  });

  it('when the ledger cannot be read: the versions\' sum as a lower bound; older versions are said not to be counted', async () => {
    detail = makeDetail([version(1, 'Dal brief'), withUsage(version(2)), withUsage(version(3), { ...used, costUsd: null } as never)]);
    render(<Harness live={emptyLive()} />);
    await ready();
    await userEvent.click(screen.getByRole('tab', { name: 'Brief' }));
    const value = (await screen.findByText('Token')).closest('.ms-cv-brief-row')!;
    expect(value.textContent).toContain('≥ 76,8k token · ≥');
    expect(value.textContent).toContain('non sono incluse');
  });

  it('a ledger with nothing for the creative and no version usage: no total row (no invented 0)', async () => {
    api.getUsage.mockResolvedValue(ledger({}, null));
    render(<Harness live={emptyLive()} />);
    await ready();
    await userEvent.click(screen.getByRole('tab', { name: 'Brief' }));
    await waitFor(() => expect(api.getUsage).toHaveBeenCalled());
    expect(screen.queryByText('Token')).toBeNull();
  });

  it('no version with usage: no total row', async () => {
    render(<Harness live={emptyLive()} />);
    await ready();
    await userEvent.click(screen.getByRole('tab', { name: 'Brief' }));
    expect(screen.queryByText('Token')).toBeNull();
  });

  it('a live counter sits beside the status pill while the job runs, and nothing before its first usage event', async () => {
    const job = { id: 'j1', key: 'creative:/w:acme:lancio', kind: 'creative', label: 'x', state: 'running', createdAt: at };
    const base = { ...emptyLive(), jobs: { j1: job } } as unknown as EventsState;
    const { rerender } = render(<Harness live={base} />);
    await ready();
    const bar = document.querySelector('.ms-topbar')!;
    expect(bar.querySelector('.ms-cv-tokens')).toBeNull();
    await act(async () => { rerender(<Harness live={{ ...base, jobUsage: { j1: { done: 1000, runs: 1, peak: 1500 } } } as unknown as EventsState} />); });
    expect(bar.querySelector('.ms-cv-tokens')?.textContent).toBe('1,5k token finora'); // "finora" is screen-reader text
  });
});

describe('CreativeCanvas · large-file warnings (Phase 8)', () => {
  const heavy = (): OutputFileInfo => ({ ...out('tiktok-9x16', 'tiktok.mp4', '.previews/tiktok.mp4.jpg'), warnings: [{ key: 'outputs.largeFile', params: { sizeMB: 78.4, mbps: 24, targetMbps: 8, channel: 'TikTok' } }] });
  const full = 'File pesante: 78.4 MB a 24 Mbps (circa 8 Mbps bastano per TikTok)';

  it('the board shows a warning chip whose popover gives the recommendation as text; the version card says it too', async () => {
    detail = makeDetail([version(1, 'Dal brief', [out('instagram-post-1x1', 'post.png'), heavy()])]);
    conversation = [{ type: 'version', at, n: 1, status: 'complete' }];
    render(<Harness live={emptyLive()} />);
    await ready();
    const board = document.querySelector<HTMLElement>('[data-board="tiktok-9x16"]')!;
    const chip = within(board).getByRole('button', { name: 'File pesante, 78 MB: mostra il consiglio' });
    expect(chip.textContent).toBe('78 MB · pesante');
    expect(within(document.querySelector<HTMLElement>('[data-board="instagram-post-1x1"]')!).queryByText(/pesante/)).toBeNull();
    await userEvent.click(chip);
    const pop = await screen.findByRole('dialog', { name: 'File pesante' });
    // The title says "File pesante" once; the text below gives the figures without repeating it.
    expect(pop.textContent).toContain('78,4 MB a 24 Mbps. Circa 8 Mbps bastano per TikTok.');
    expect(pop.textContent!.match(/File pesante/g)).toHaveLength(1);
    const card = await waitFor(() => { const c = document.querySelector<HTMLElement>('.ms-convo-version'); expect(c).toBeTruthy(); return c!; });
    expect(card.textContent).toContain(full);
  });

  it('renders the parameters as text, never as markup', async () => {
    const evil = { ...heavy(), warnings: [{ key: 'outputs.largeFile', params: { sizeMB: 78.4, mbps: 24, targetMbps: 8, channel: '<img src=x onerror=alert(1)>' } }] };
    detail = makeDetail([version(1, 'Dal brief', [evil])]);
    conversation = [{ type: 'version', at, n: 1, status: 'complete' }];
    render(<Harness live={emptyLive()} />);
    const card = await waitFor(() => { const c = document.querySelector<HTMLElement>('.ms-convo-version'); expect(c?.textContent).toContain('<img src=x'); return c!; });
    expect(card.querySelector('img')).toBeNull();
  });

  it('a version without warnings shows no chip and no line', async () => {
    conversation = [{ type: 'version', at, n: 1, status: 'complete' }];
    render(<Harness live={emptyLive()} />);
    await ready();
    expect(screen.queryByText(/pesante/)).toBeNull();
  });
});

describe('CreativeCanvas · two-line board headers', () => {
  it('every board header has a title row and a muted subtitle row with ratio and state; Ready when idle', async () => {
    detail = makeDetail([version(1, 'Dal brief')]);
    render(<Harness live={emptyLive()} />);
    await ready();
    for (const id of ['instagram-post-1x1', 'tiktok-9x16']) {
      const head = document.querySelector<HTMLElement>(`[data-board="${id}"] .ms-cv-board-head`)!;
      const rows = head.querySelectorAll(':scope > .ms-cv-board-line');
      expect(rows.length).toBe(2);
      expect(rows[0]!.querySelector('.ms-cv-board-name')).not.toBeNull();
      expect(rows[0]!.querySelector('.ms-cv-board-slot')).not.toBeNull();
      expect(rows[1]!.classList.contains('ms-cv-board-sub')).toBe(true);
      expect(rows[1]!.textContent).toContain('Pronto');
    }
    const head = document.querySelector<HTMLElement>('[data-board="instagram-post-1x1"] .ms-cv-board-head')!;
    expect(head.querySelector('.ms-cv-board-sub')!.textContent).toContain('1:1');
  });

  it('while a job runs every board says it renders, and no progress bar sits inside a board', async () => {
    const job = { id: 'j1', key: 'creative:/w:acme:lancio', kind: 'creative', label: 'x', state: 'running', createdAt: at };
    detail = makeDetail([version(1, 'Dal brief')]);
    render(<Harness live={{ ...emptyLive(), jobs: { j1: job } } as unknown as EventsState} />);
    await ready();
    const boards = document.querySelectorAll<HTMLElement>('[data-board]');
    expect(boards.length).toBe(2);
    for (const b of boards) {
      expect(b.querySelector('[role="progressbar"]')).toBeNull();
      expect(b.querySelector('.ms-cv-board-sub')!.textContent).toContain('In render…');
      expect(b.querySelector('.ms-cv-board-sub')!.textContent).not.toContain('Pronto');
    }
  });
});

describe('CreativeCanvas · per-format versions (Phase 9)', () => {
  const REEL = 'instagram-reel-9x16';
  const POST = 'instagram-post-1x1';
  const TIKTOK = 'tiktok-9x16';
  const REEL_LABEL = 'Instagram · Story/Reel 9:16';
  const hx = (c: string) => c.repeat(64);
  const vout = (format: string, sha: string): OutputFileInfo => ({ format, file: `${format}.mp4`, width: 1080, height: format === POST ? 1080 : 1920, durationSec: 6, verified: true, preview: `.previews/${format}.jpg`, sha256: hx(sha) });
  const pv = (n: number, request: string, outs: OutputFileInfo[]): VersionEntry => ({ ...version(n, request, outs) });
  // The reel changes in v1 and v3; the post only in v1; TikTok follows the reel.
  const history = () => [
    pv(1, 'Dal brief', [vout(REEL, 'a'), vout(POST, 'b'), vout(TIKTOK, 'a')]),
    pv(2, 'Solo il post', [vout(REEL, 'a'), vout(POST, 'b'), vout(TIKTOK, 'a')]),
    pv(3, 'Logo più grande', [vout(REEL, 'c'), vout(POST, 'b'), vout(TIKTOK, 'c')]),
  ];
  const linked = (over: Partial<CreativeDetail['creative']> = {}, links: Record<string, string> = { [TIKTOK]: REEL }): CreativeDetail => {
    const d = makeDetail(history(), { brief: { goal: 'g', message: '', formats: [REEL, POST, TIKTOK], durationSec: 6, assets: [], notes: '', links }, ...over });
    return d;
  };
  const head = (id: string) => document.querySelector<HTMLElement>(`[data-board="${id}"] .ms-cv-board-head`)!;
  const boardImg = (id: string) => document.querySelector<HTMLImageElement>(`[data-board="${id}"] .ms-cv-frame img`)!;
  const loaded = () => screen.findByRole('img', { name: /Story\/Reel 9:16 v\d/ });
  const badge = (label: string) => screen.getByRole('button', { name: new RegExp(`^${label.replace(/[/.*+?^${}()|[\]\\]/g, '\\$&')}: si esporta la v\\d`) });

  it('every board has its own ★ badge; its popover lists only that format’s history', async () => {
    detail = linked();
    render(<Harness live={emptyLive()} />);
    await loaded();
    expect(within(head(REEL)).getByRole('button', { name: `${REEL_LABEL}: si esporta la v3. Apri le sue versioni` }).textContent).toContain('★ v3');
    expect(within(head(POST)).getByRole('button', { name: /si esporta la v1/ }).textContent).toContain('★ v1');
    await userEvent.click(badge(REEL_LABEL));
    const pop = await screen.findByRole('dialog', { name: `Versioni di ${REEL_LABEL}` });
    const rows = within(pop).getAllByRole('button', { name: /^Guarda la v/ });
    expect(rows.map((r) => r.getAttribute('aria-label')!.slice(0, 13))).toEqual(['Guarda la v3 ', 'Guarda la v1 ']);
    expect(within(pop).getByRole('button', { name: 'Si esporta la v3' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(pop).getByRole('button', { name: 'Usa la v1 per l’export' }).getAttribute('aria-pressed')).toBe('false');
    expect(within(pop).getByRole('button', { name: 'Confronta' })).toBeTruthy();
  });

  it('a ★ click calls the API for that format and says which version will be exported', async () => {
    const { __resetToasts, getToasts } = await import('../src/ui/toast.tsx');
    __resetToasts();
    detail = linked();
    render(<Harness live={emptyLive()} />);
    await loaded();
    const loads = api.getCreative.mock.calls.length;
    await userEvent.click(badge(REEL_LABEL));
    await userEvent.click(within(await screen.findByRole('dialog', { name: `Versioni di ${REEL_LABEL}` })).getByRole('button', { name: 'Usa la v1 per l’export' }));
    await waitFor(() => expect(api.setExportPick).toHaveBeenCalledWith('acme', 'lancio', REEL, 1));
    await waitFor(() => expect(getToasts().some((x) => x.text === `Per ${REEL_LABEL} si esporterà la v1`)).toBe(true));
    await waitFor(() => expect(api.getCreative.mock.calls.length).toBeGreaterThan(loads));
  });

  it('viewing another version changes only that board and says "viewing", the ★ stays', async () => {
    detail = linked();
    render(<Harness live={emptyLive()} />);
    await loaded();
    expect(boardImg(REEL).getAttribute('src')).toBe(`/f/acme/lancio/outputs/v3/.previews/${REEL}.jpg`);
    await userEvent.click(badge(REEL_LABEL));
    await userEvent.click(within(await screen.findByRole('dialog', { name: `Versioni di ${REEL_LABEL}` })).getByRole('button', { name: /^Guarda la v1/ }));
    await waitFor(() => expect(boardImg(REEL).getAttribute('src')).toBe(`/f/acme/lancio/outputs/v1/.previews/${REEL}.jpg`));
    expect(head(REEL).textContent).toContain('stai guardando la v1');
    expect(within(head(REEL)).getByRole('button', { name: /si esporta la v3/ })).toBeTruthy();
    // The follower shows its primary's file, so it follows the view; the post is untouched.
    expect(boardImg(TIKTOK).getAttribute('src')).toBe(`/f/acme/lancio/outputs/v1/.previews/${REEL}.jpg`);
    expect(boardImg(POST).getAttribute('src')).toBe(`/f/acme/lancio/outputs/v1/.previews/${POST}.jpg`);
    expect(head(POST).textContent).not.toContain('stai guardando');
  });

  it('a follower board shows its primary’s file, "follows … ★ vN", and the chip unlinks it', async () => {
    const { __resetToasts, getToasts } = await import('../src/ui/toast.tsx');
    __resetToasts();
    detail = linked();
    render(<Harness live={emptyLive()} />);
    await loaded();
    expect(boardImg(TIKTOK).getAttribute('src')).toBe(`/f/acme/lancio/outputs/v3/.previews/${REEL}.jpg`);
    expect(head(TIKTOK).textContent).toContain('segue Story/Reel 9:16 ★ v3');
    expect(head(TIKTOK).querySelector('.ms-fv-linkchip')!.textContent).toBe('Collegato a Story/Reel 9:16');
    // The format column says it too.
    const column = screen.getByRole('complementary', { name: 'Formati di questa creatività' });
    const follower = within(column).getByRole('button', { name: /^Video 9:16/ });
    expect(follower.textContent).toContain('segue Story/Reel 9:16');
    // The name first and whole; "follows …" on its own muted second line.
    expect(follower.querySelector('.ms-cv-fmt-text .ms-navitem-label')!.textContent).toBe('Video 9:16');
    expect(follower.querySelector('.ms-cv-fmt-follows')!.textContent).toBe('segue Story/Reel 9:16');
    expect(follower.querySelector('.ms-cv-fmt-side')).toBeNull();
    expect(within(column).getByRole('button', { name: /^Story\/Reel/ }).textContent).toContain('★ v3');
    await userEvent.click(within(head(TIKTOK)).getByRole('button', { name: `Collegato a ${REEL_LABEL}: apri il menu del collegamento` }));
    await userEvent.click(await screen.findByRole('button', { name: 'Scollega: crea una versione dedicata' }));
    await waitFor(() => expect(api.setFormatLink).toHaveBeenCalledWith('acme', 'lancio', TIKTOK, null));
    await waitFor(() => expect(getToasts().some((x) => /TikTok · Video 9:16 è scollegato/.test(x.text))).toBe(true));
  });

  it('a follower with no identical copy of its primary’s ★ says so on its chip and in its menu (M6)', async () => {
    // v3's TikTok is a dedicated render, not a copy of the Reel ★ (v3): nothing to export for it.
    const vs = history();
    vs[2] = pv(3, 'Logo più grande', [vout(REEL, 'c'), vout(POST, 'b'), vout(TIKTOK, 'd')]);
    detail = { ...linked(), versions: vs };
    render(<Harness live={emptyLive()} />);
    await loaded();
    const chip = within(head(TIKTOK)).getByRole('button', { name: `Collegato a ${REEL_LABEL}: apri il menu del collegamento · Non esportabile` });
    await userEvent.click(chip);
    expect((await screen.findByRole('note')).textContent).toBe(`Nessuna copia identica di ${REEL_LABEL} ★ v3 da esportare. Metti la ★ su una versione di ${REEL_LABEL} che ce l’ha, oppure Scollega.`);
  });

  it('a follower that can be exported shows no warning', async () => {
    detail = linked();
    render(<Harness live={emptyLive()} />);
    await loaded();
    await userEvent.click(within(head(TIKTOK)).getByRole('button', { name: `Collegato a ${REEL_LABEL}: apri il menu del collegamento` }));
    await screen.findByRole('button', { name: 'Scollega: crea una versione dedicata' });
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('an unlinked compatible format offers "Link to …"', async () => {
    detail = { ...linked({}, {}), formats: [
      { id: REEL, history: [1, 3], star: { version: 3, manual: false, newer: null, follows: null }, starFileMissing: false, linkable: [{ primary: TIKTOK, ok: true }, { primary: POST, ok: false, reason: 'size' }] },
      { id: POST, history: [1], star: { version: 1, manual: false, newer: null, follows: null }, starFileMissing: false, linkable: [] },
      { id: TIKTOK, history: [1, 3], star: { version: 3, manual: false, newer: null, follows: null }, starFileMissing: false, linkable: [{ primary: REEL, ok: true }, { primary: POST, ok: false, reason: 'size' }] },
    ] };
    render(<Harness live={emptyLive()} />);
    await loaded();
    await userEvent.click(badge('TikTok · Video 9:16'));
    const pop = await screen.findByRole('dialog', { name: 'Versioni di TikTok · Video 9:16' });
    // Request notes: two lines at most, the full text as the tooltip; the time stays on one line.
    for (const note of pop.querySelectorAll('.ms-vmenu-note')) {
      expect(note.classList.contains('ms-clamp2')).toBe(true);
      expect(note.getAttribute('title')).toBe(note.textContent);
    }
    expect(pop.querySelectorAll('.ms-vmenu-note').length).toBeGreaterThan(0);
    expect(within(pop).queryByRole('button', { name: /Collega a Instagram · Post/ })).toBeNull();
    await userEvent.click(within(pop).getByRole('button', { name: `Collega a ${REEL_LABEL}` }));
    await waitFor(() => expect(api.setFormatLink).toHaveBeenCalledWith('acme', 'lancio', TIKTOK, REEL));
  });

  it('maps a refused ★ to a clear message', async () => {
    detail = linked();
    api.setExportPick.mockRejectedValueOnce(Object.assign(new Error('raw'), { code: 'pick-file-missing' }));
    render(<Harness live={emptyLive()} />);
    await loaded();
    await userEvent.click(badge(REEL_LABEL));
    await userEvent.click(within(await screen.findByRole('dialog', { name: `Versioni di ${REEL_LABEL}` })).getByRole('button', { name: 'Usa la v1 per l’export' }));
    expect((await screen.findByText(new RegExp(`Il file ${REEL_LABEL.replace('/', '\\/')} della v1 manca sul disco`))).closest('[role="alert"]')).not.toBeNull();
  });

  it('retries a ★ while the versions are being hashed, then says so calmly', async () => {
    const { __resetToasts, getToasts } = await import('../src/ui/toast.tsx');
    __resetToasts();
    detail = linked();
    api.setExportPick.mockRejectedValue(Object.assign(new Error('raw'), { code: 'hashes-pending', retryAfterSec: 0 }));
    try {
      render(<Harness live={emptyLive()} />);
      await loaded();
      await userEvent.click(badge(REEL_LABEL));
      await userEvent.click(within(await screen.findByRole('dialog', { name: `Versioni di ${REEL_LABEL}` })).getByRole('button', { name: 'Usa la v1 per l’export' }));
      await waitFor(() => expect(getToasts().some((x) => x.text === 'Sto ancora calcolando le versioni: riprova fra un momento')).toBe(true));
      expect(api.setExportPick).toHaveBeenCalledTimes(3);
      expect(screen.queryByRole('alert')).toBeNull();
    } finally { api.setExportPick.mockReset(); api.setExportPick.mockImplementation(async () => detail); }
  });

  it('hashes finished in the background arrive with the creative broadcast: the history is refetched', async () => {
    const unhashed = linked();
    unhashed.versions = unhashed.versions.map((v) => ({ ...v, outputs: v.outputs.map(({ sha256: _s, ...o }) => o) }));
    detail = unhashed;
    const { rerender } = render(<Harness live={emptyLive()} />);
    await loaded();
    await userEvent.click(badge(REEL_LABEL));
    // Without hashes every version counts as a change.
    expect(within(await screen.findByRole('dialog', { name: `Versioni di ${REEL_LABEL}` })).getAllByRole('button', { name: /^Guarda la v/ })).toHaveLength(3);
    await userEvent.keyboard('{Escape}');
    detail = linked();
    await act(async () => { rerender(<Harness live={{ ...emptyLive(), creativeTicks: { 'acme/lancio': 1 } } as unknown as EventsState} />); });
    await waitFor(() => expect(api.getCreative.mock.calls.length).toBeGreaterThanOrEqual(2));
    await userEvent.click(badge(REEL_LABEL));
    await waitFor(async () => expect(within(await screen.findByRole('dialog', { name: `Versioni di ${REEL_LABEL}` })).getAllByRole('button', { name: /^Guarda la v/ })).toHaveLength(2));
  });

  it('marks the default-rule entry "Automatica" with its tooltip; a manual pick offers Reset to Auto', async () => {
    const { __resetToasts, getToasts } = await import('../src/ui/toast.tsx');
    __resetToasts();
    detail = { ...linked({ exportPicks: { [REEL]: 1 } }), formats: [
      { id: REEL, history: [1, 3], star: { version: 1, manual: true, newer: 3, follows: null }, starFileMissing: false, linkable: [] },
    ] };
    render(<Harness live={emptyLive()} />);
    await loaded();
    await userEvent.click(badge(REEL_LABEL));
    const pop = await screen.findByRole('dialog', { name: `Versioni di ${REEL_LABEL}` });
    const auto = within(pop).getByText('Automatica').closest('[title]')!;
    expect(auto.getAttribute('title')).toBe('Stella automatica: la versione più recente senza problemi');
    expect(auto.closest('.ms-fvpop-row')!.textContent).toContain('v3');
    expect(within(pop).getByRole('button', { name: /^Guarda la v3 .*Stella automatica/ })).toBeTruthy();
    await userEvent.click(within(pop).getByRole('button', { name: 'Torna ad Auto' }));
    await waitFor(() => expect(api.setExportPick).toHaveBeenCalledWith('acme', 'lancio', REEL, null));
    await waitFor(() => expect(getToasts().some((x) => x.text === `${REEL_LABEL} torna ad avere la stella automatica`)).toBe(true));
  });

  it('without a manual pick there is no Reset to Auto', async () => {
    detail = linked();
    render(<Harness live={emptyLive()} />);
    await loaded();
    await userEvent.click(badge(REEL_LABEL));
    const pop = await screen.findByRole('dialog', { name: `Versioni di ${REEL_LABEL}` });
    expect(within(pop).queryByRole('button', { name: 'Torna ad Auto' })).toBeNull();
    expect(within(pop).getByText('Automatica')).toBeTruthy();
  });

  it('a carried format (unchanged since v1, latest v3) offers no Restart from here', async () => {
    detail = linked();
    render(<Harness live={emptyLive()} />);
    await loaded();
    await userEvent.click(badge('Instagram · Post 1:1'));
    const pop = await screen.findByRole('dialog', { name: 'Versioni di Instagram · Post 1:1' });
    expect(within(pop).queryByRole('button', { name: 'Riparti da qui' })).toBeNull();
    expect(within(pop).queryByText(/La prossima modifica parte dalla v1/)).toBeNull();
  });

  it('under StrictMode (mount, cleanup, mount) a ★ pick still toasts and refreshes', async () => {
    const { StrictMode } = await import('react');
    const { __resetToasts, getToasts } = await import('../src/ui/toast.tsx');
    __resetToasts();
    detail = linked();
    render(<StrictMode><Harness live={emptyLive()} /></StrictMode>);
    await loaded();
    const loads = api.getCreative.mock.calls.length;
    await userEvent.click(badge(REEL_LABEL));
    const pop = await screen.findByRole('dialog', { name: `Versioni di ${REEL_LABEL}` });
    await userEvent.click(within(pop).getByRole('button', { name: 'Usa la v1 per l’export' }));
    await waitFor(() => expect(getToasts().some((x) => x.text === `Per ${REEL_LABEL} si esporterà la v1`)).toBe(true));
    await waitFor(() => expect(api.getCreative.mock.calls.length).toBeGreaterThan(loads));
    expect((within(pop).getByRole('button', { name: 'Usa la v1 per l’export' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('a ★ in flight disables the ★ buttons: a double click makes one request', async () => {
    detail = linked();
    let release!: () => void;
    api.setExportPick.mockImplementationOnce(() => new Promise((r) => { release = () => r(detail); }));
    render(<Harness live={emptyLive()} />);
    await loaded();
    await userEvent.click(badge(REEL_LABEL));
    const pop = await screen.findByRole('dialog', { name: `Versioni di ${REEL_LABEL}` });
    const star = within(pop).getByRole('button', { name: 'Usa la v1 per l’export' }) as HTMLButtonElement;
    fireEvent.click(star);
    fireEvent.click(star);
    await waitFor(() => expect(star.disabled).toBe(true));
    fireEvent.click(star);
    expect(api.setExportPick).toHaveBeenCalledTimes(1);
    await act(async () => { release(); });
    await waitFor(() => expect(star.disabled).toBe(false));
  });

  it('leaving the page during a hashes-pending retry stops it: no more requests, no late toast', async () => {
    const { __resetToasts, getToasts } = await import('../src/ui/toast.tsx');
    __resetToasts();
    detail = linked();
    api.setExportPick.mockRejectedValue(Object.assign(new Error('raw'), { code: 'hashes-pending', retryAfterSec: 1 }));
    try {
      const { unmount } = render(<Harness live={emptyLive()} />);
      await loaded();
      await userEvent.click(badge(REEL_LABEL));
      await userEvent.click(within(await screen.findByRole('dialog', { name: `Versioni di ${REEL_LABEL}` })).getByRole('button', { name: 'Usa la v1 per l’export' }));
      await waitFor(() => expect(api.setExportPick).toHaveBeenCalledTimes(1));
      unmount();
      await new Promise((r) => setTimeout(r, 1300));
      expect(api.setExportPick).toHaveBeenCalledTimes(1);
      expect(getToasts().some((x) => /calcolando|esporterà/.test(x.text))).toBe(false);
    } finally { api.setExportPick.mockReset(); api.setExportPick.mockImplementation(async () => detail); }
  });

  it('"View vN" on a version card shows every board as it was in vN', async () => {
    detail = linked();
    conversation = [{ type: 'version', at, n: 1, status: 'complete' }];
    render(<Harness live={emptyLive()} />);
    await loaded();
    await userEvent.click(screen.getByRole('button', { name: 'Vedi v1' }));
    await waitFor(() => expect(boardImg(REEL).getAttribute('src')).toBe(`/f/acme/lancio/outputs/v1/.previews/${REEL}.jpg`));
    expect(boardImg(TIKTOK).getAttribute('src')).toBe(`/f/acme/lancio/outputs/v1/.previews/${REEL}.jpg`);
    // The post's v1 file is its ★: nothing to say.
    expect(boardImg(POST).getAttribute('src')).toBe(`/f/acme/lancio/outputs/v1/.previews/${POST}.jpg`);
    expect(head(REEL).textContent).toContain('stai guardando la v1');
    expect(head(POST).textContent).not.toContain('stai guardando');
  });

  it('a targeted job renders only its formats and their followers', async () => {
    detail = linked();
    const job = { id: 'j1', key: 'creative:/w:acme:lancio', kind: 'creative', label: 'x', state: 'running', createdAt: at, formats: [REEL] };
    render(<Harness live={{ ...emptyLive(), jobs: { j1: job } } as unknown as EventsState} />);
    await loaded();
    expect(head(REEL).textContent).toContain('In render…');
    expect(head(TIKTOK).textContent).toContain('In render…');
    expect(head(POST).textContent).not.toContain('In render…');
    expect(document.querySelector(`[data-board="${POST}"] .ms-shimmer`)).toBeNull();
    expect(document.querySelector(`[data-board="${REEL}"] .ms-shimmer`)).not.toBeNull();
    // The canvas says it is busy while a board renders (M13).
    expect(document.querySelector('.ms-cv-world')!.getAttribute('aria-busy')).toBe('true');
  });

  it('the canvas is not busy when nothing renders (M13)', async () => {
    detail = linked();
    render(<Harness live={emptyLive()} />);
    await loaded();
    expect(document.querySelector('.ms-cv-world')!.hasAttribute('aria-busy')).toBe(false);
  });

  it('the bar’s "…" opens the creative timeline (decision 972: no "Versions" button) with Restart from here and Scarica', async () => {
    detail = linked();
    render(<Harness live={emptyLive()} />);
    await loaded();
    expect(screen.queryByRole('button', { name: /apri la cronologia/ })).toBeNull();
    const button = screen.getByRole('button', { name: 'Altre azioni' });
    // Clickable inside the title bar's drag region (desktop): a control in a bar slot; its popover is portalled.
    expect(button.closest('.ms-bar-slot')).not.toBeNull();
    const open = async () => {
      await userEvent.click(button);
      await userEvent.click(within(await screen.findByRole('menu', { name: 'Altre azioni' })).getByRole('menuitem', { name: 'Cronologia delle versioni' }));
    };
    await open();
    const menu = await screen.findByRole('dialog', { name: 'Versioni' });
    expect(within(menu).getByText('Solo il post')).toBeTruthy();
    await userEvent.click(within(menu).getByRole('button', { name: /^Versione 1 ·/ }));
    expect(within(menu).getByText('La prossima modifica parte dalla v1. Le versioni successive restano nella cronologia.')).toBeTruthy();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await userEvent.click(within(menu).getByRole('button', { name: 'Scarica' }));
    await waitFor(() => expect(api.exportVersion).toHaveBeenCalledWith('acme', 'lancio', 1));
    click.mockRestore();
    await open();
    const again = await screen.findByRole('dialog', { name: 'Versioni' });
    await userEvent.click(within(again).getByRole('button', { name: /^Versione 2 ·/ }));
    await userEvent.click(within(again).getByRole('button', { name: 'Riparti da qui' }));
    expect(api.restoreVersion).toHaveBeenCalledWith('acme', 'lancio', 2);
  });
});

describe('CreativeCanvas · board header styles', () => {
  it('a control in a clipped header line draws its focus ring inside itself', async () => {
    const { readFileSync } = await import('node:fs');
    const { dirname, join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/screens/canvas.css'), 'utf8');
    expect(css).toMatch(/\.ms-cv-board-line \{[^}]*overflow: hidden/);
    expect(css).toMatch(/\.ms-cv-board-line :focus-visible \{ outline-offset: -2px; \}/);
  });
});


describe('CreativeCanvas · compositions (Task 8)', () => {
  const HASH = { 'tiktok-9x16': 'b'.repeat(64), 'instagram-post-1x1': 'c'.repeat(64) } as const;
  const v2 = (n: number, outputs: OutputFileInfo[] = []): VersionEntry => ({
    ...version(n, 'Dal brief', outputs),
    compositions: [
      { format: 'instagram-post-1x1', dir: 'compositions/instagram-post-1x1', hash: HASH['instagram-post-1x1'] },
      { format: 'tiktok-9x16', dir: 'compositions/tiktok-9x16', hash: HASH['tiktok-9x16'] },
    ],
  });
  const renderJob = (over: Partial<JobSummary>): JobSummary => ({ id: 'r1', key: 'render:/w:acme:lancio:v1', kind: 'render', label: 'Render · Lancio estivo v1', state: 'running', createdAt: at, formats: ['tiktok-9x16'], ...over });
  const liveWith = (...jobs: JobSummary[]): EventsState => ({ ...emptyLive(), jobs: Object.fromEntries(jobs.map((j) => [j.id, j])) } as EventsState);
  const board = (id: string) => document.querySelector(`[data-board="${id}"]`) as HTMLElement;
  /** The board's picture once the canvas has loaded. */
  const picture = (id: string) => waitFor(() => { const img = board(id)?.querySelector('.ms-cv-frame img'); expect(img).toBeTruthy(); return img as HTMLImageElement; });

  it('a board shows its storyboard poster and no render label (report 43: no "Not rendered"); no live preview on first render', async () => {
    detail = makeDetail([v2(1)]);
    render(<Harness live={emptyLive()} />);
    const poster = await picture('tiktok-9x16');
    expect(poster.getAttribute('src')).toBe('/sb/tiktok-9x16/v1/f-1.jpg?s=1');
    expect(within(board('tiktok-9x16')).queryByText('Non renderizzato')).toBeNull();
    expect(board('tiktok-9x16')!.querySelector('.ms-cv-board-state')).toBeNull();
    expect(api.previewSession).not.toHaveBeenCalled();
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('report 41: a board goes from "In render…" to its in-progress picture on formatReady ("In lavorazione", hover plays it), and to the recorded version at the end', async () => {
    detail = makeDetail([v2(1)]);
    const turn: JobSummary = { id: 'j1', key: 'creative:/w:acme:lancio', kind: 'creative', label: 'x', state: 'running', createdAt: at };
    const withReady = (l: EventsState, ready: EventsState['ready']) => ({ ...l, ready } as EventsState);
    const { rerender } = render(<Harness live={liveWith(turn)} />);
    await picture('tiktok-9x16');
    const sub = (id: string) => board(id).querySelector('.ms-cv-board-sub')!.textContent;
    expect(sub('tiktok-9x16')).toContain('In render…');
    // The core says the TikTok of v2 (being written) passed the agent's check.
    rerender(<Harness live={withReady(liveWith(turn), { j1: { 'tiktok-9x16': { n: 2, hash: 'd'.repeat(64) } } })} />);
    await waitFor(() => expect(sub('tiktok-9x16')).toContain('In lavorazione'));
    expect(sub('tiktok-9x16')).not.toContain('In render…');
    expect(sub('instagram-post-1x1')).toContain('In render…');
    await waitFor(() => expect(api.getStoryboard).toHaveBeenCalledWith('acme', 'lancio', 2, 'tiktok-9x16'));
    await waitFor(() => expect(board('tiktok-9x16').querySelector('.ms-cv-frame img')!.getAttribute('src')).toBe('/sb/tiktok-9x16/v2/f-1.jpg?s=1'));
    expect(board('tiktok-9x16').querySelector('.ms-shimmer')).toBeNull();
    // Hover plays it, like a recorded board (never all of them at once).
    fireEvent.pointerOver(board('tiktok-9x16').querySelector('.ms-cv-frame-wrap')!);
    await waitFor(() => expect(api.previewSession).toHaveBeenCalledWith('acme', 'lancio', 2, 'tiktok-9x16', location.origin));
    // A later check failed: taken back.
    rerender(<Harness live={withReady(liveWith(turn), { j1: {} })} />);
    await waitFor(() => expect(sub('tiktok-9x16')).toContain('In render…'));
    // The turn ends with v2 recorded: the board shows v2 as any recorded version, nothing "in progress" any more.
    rerender(<Harness live={withReady(liveWith(turn), { j1: { 'tiktok-9x16': { n: 2, hash: 'd'.repeat(64) } } })} />);
    await waitFor(() => expect(sub('tiktok-9x16')).toContain('In lavorazione'));
    detail = makeDetail([v2(1), v2(2)]);
    const done = { ...liveWith({ ...turn, state: 'succeeded' }), creativeTicks: { 'acme/lancio': 1 } } as EventsState;
    rerender(<Harness live={withReady(done, { j1: { 'tiktok-9x16': { n: 2, hash: 'd'.repeat(64) } } })} />);
    await waitFor(() => expect(sub('tiktok-9x16')).not.toContain('In lavorazione'));
    expect(sub('tiktok-9x16')).not.toContain('In render…');
  });

  it('report 41: a stopped turn clears its in-progress boards', async () => {
    detail = makeDetail([v2(1)]);
    const turn: JobSummary = { id: 'j1', key: 'creative:/w:acme:lancio', kind: 'creative', label: 'x', state: 'running', createdAt: at };
    const ready = { j1: { 'tiktok-9x16': { n: 2, hash: 'd'.repeat(64) } } };
    const { rerender } = render(<Harness live={{ ...liveWith(turn), ready } as EventsState} />);
    await waitFor(() => expect(board('tiktok-9x16').querySelector('.ms-cv-board-sub')!.textContent).toContain('In lavorazione'));
    rerender(<Harness live={{ ...liveWith({ ...turn, state: 'cancelled' }), ready } as EventsState} />);
    await waitFor(() => expect(board('tiktok-9x16').querySelector('.ms-cv-board-sub')?.textContent ?? '').not.toContain('In lavorazione'));
    await waitFor(() => expect(board('tiktok-9x16').querySelector('.ms-cv-frame img')!.getAttribute('src')).toBe('/sb/tiktok-9x16/v1/f-1.jpg?s=1'));
  });

  it('plays live on hover intent (a sandboxed frame), and stops when the pointer leaves', async () => {
    detail = makeDetail([v2(1)]);
    render(<Harness live={emptyLive()} />);
    await picture('tiktok-9x16');
    const wrap = board('tiktok-9x16').querySelector('.ms-cv-frame-wrap') as HTMLElement;
    fireEvent.pointerOver(wrap);
    await waitFor(() => expect(api.previewSession).toHaveBeenCalledWith('acme', 'lancio', 1, 'tiktok-9x16', location.origin));
    const frame = await waitFor(() => { const f = board('tiktok-9x16').querySelector('iframe'); expect(f).not.toBeNull(); return f!; });
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    fireEvent.pointerOut(wrap, { relatedTarget: document.body });
    await waitFor(() => expect(board('tiktok-9x16').querySelector('iframe')).toBeNull());
  });

  it('an image format (favicon) never starts the live player on hover and has no play control', async () => {
    detail = makeDetail([{ ...v2(1), compositions: [{ format: 'identity-favicon', dir: 'compositions/identity-favicon', hash: 'd'.repeat(64) }] }],
      { brief: { ...makeDetail([]).creative.brief, formats: ['identity-favicon', 'tiktok-9x16'] } });
    render(<Harness live={emptyLive()} />);
    await picture('identity-favicon');
    const wrap = board('identity-favicon').querySelector('.ms-cv-frame-wrap') as HTMLElement;
    fireEvent.pointerOver(wrap);
    await new Promise((r) => setTimeout(r, 600));
    expect(api.previewSession).not.toHaveBeenCalled();
    expect(board('identity-favicon').querySelector('iframe')).toBeNull();
    expect(within(board('identity-favicon')).queryByRole('button', { name: /^Riproduci l’anteprima dal vivo di/ })).toBeNull();
  });

  it('hover sessions are ended on the core after the pointer leaves; a pinned preview keeps its own (fix round 1, I2)', async () => {
    detail = makeDetail([v2(1)]);
    render(<Harness live={emptyLive()} />);
    await picture('tiktok-9x16');
    await userEvent.click(within(board('instagram-post-1x1')).getByRole('button', { name: /^Riproduci l’anteprima dal vivo di/ }));
    await waitFor(() => expect(board('instagram-post-1x1').querySelector('iframe')).not.toBeNull());
    const wrap = board('tiktok-9x16').querySelector('.ms-cv-frame-wrap') as HTMLElement;
    fireEvent.pointerOver(wrap);
    await waitFor(() => expect(board('tiktok-9x16').querySelector('iframe')).not.toBeNull());
    fireEvent.pointerOut(wrap, { relatedTarget: document.body });
    await waitFor(() => expect(api.revokePreview).toHaveBeenCalledWith('acme', 'lancio', 1, 'tok-tiktok-9x16'), { timeout: RELEASE_GRACE_MS + 3000 });
    expect(api.revokePreview).not.toHaveBeenCalledWith('acme', 'lancio', 1, 'tok-instagram-post-1x1');
    expect(board('instagram-post-1x1').querySelector('iframe')).not.toBeNull();
  }, 20_000);

  it('decision 974: no "Render ★" in the bar; a render of the creative shows inside Export', async () => {
    detail = makeDetail([v2(1)]);
    render(<Harness live={liveWith(renderJob({ progress: { format: 'tiktok-9x16', phase: 'frames', done: 90, total: 180 } }))} />);
    await picture('tiktok-9x16');
    expect(screen.queryByRole('button', { name: 'Render ★' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Render 50%' }).classList.contains('ms-cv-export')).toBe(true);
  });

  it('the play button starts the live preview by click', async () => {
    detail = makeDetail([v2(1)]);
    render(<Harness live={emptyLive()} />);
    await picture('tiktok-9x16');
    await userEvent.click(within(board('instagram-post-1x1')).getByRole('button', { name: /^Riproduci l’anteprima dal vivo di/ }));
    await waitFor(() => expect(api.previewSession).toHaveBeenCalledWith('acme', 'lancio', 1, 'instagram-post-1x1', location.origin));
    expect(within(board('instagram-post-1x1')).getByRole('button', { name: /^Ferma l’anteprima dal vivo di/ }).getAttribute('aria-pressed')).toBe('true');
  });

  it('render states: queued with renders ahead, rendering with its percent, rendered', async () => {
    const rendered = { ...out('instagram-post-1x1', 'instagram-post-1x1.png'), sha256: 'd'.repeat(64), fromComposition: HASH['instagram-post-1x1'] };
    detail = makeDetail([v2(1, [rendered])]);
    const { rerender } = render(<Harness live={liveWith(renderJob({ state: 'queued', queuePosition: 2 }))} />);
    await picture('tiktok-9x16');
    expect(within(board('tiktok-9x16')).getByText('In coda · 2 render prima')).toBeTruthy();
    expect(within(board('instagram-post-1x1')).getByText('Renderizzato')).toBeTruthy();
    rerender(<Harness live={liveWith(renderJob({ progress: { format: 'tiktok-9x16', phase: 'frames', done: 76, total: 180 } }))} />);
    expect(await within(board('tiktok-9x16')).findByText('Render 42%')).toBeTruthy();
  });

  it('a render with problems is never "Rendered": a warning with the reasons and "Render again" (I2)', async () => {
    const rendered = { ...out('instagram-post-1x1', 'instagram-post-1x1.png'), sha256: 'd'.repeat(64), fromComposition: HASH['instagram-post-1x1'], problems: ['Il file pesa 31 MB, oltre il limite di 30 MB'] };
    detail = makeDetail([v2(1, [rendered])]);
    render(<Harness live={emptyLive()} />);
    await picture('tiktok-9x16');
    expect(within(board('instagram-post-1x1')).queryByText('Renderizzato')).toBeNull();
    await userEvent.click(within(board('instagram-post-1x1')).getByRole('button', { name: /^Mostra i problemi del render di/ }));
    expect(await screen.findByText('Il file pesa 31 MB, oltre il limite di 30 MB')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /^Rifai il render di/ }));
    expect(api.renderVersion).toHaveBeenCalledWith('acme', 'lancio', 1, ['instagram-post-1x1']);
  });

  it('"Render failed · Retry" renders that format again', async () => {
    detail = makeDetail([v2(1)]);
    render(<Harness live={liveWith(renderJob({ state: 'failed', error: 'Render failed: boom', finishedAt: at }))} />);
    await picture('tiktok-9x16');
    expect(within(board('tiktok-9x16')).getByText(/Render non riuscito/)).toBeTruthy();
    await userEvent.click(within(board('tiktok-9x16')).getByRole('button', { name: /^Riprova il render di/ }));
    expect(api.renderVersion).toHaveBeenCalledWith('acme', 'lancio', 1, ['tiktok-9x16']);
  });

  it('the board\'s version menu has no Render (decision 974)', async () => {
    detail = makeDetail([v2(1)]);
    render(<Harness live={emptyLive()} />);
    await picture('tiktok-9x16');
    await userEvent.click(within(board('tiktok-9x16')).getByRole('button', { name: /si esporta la v1/ }));
    expect(await screen.findByRole('dialog', { name: /^Versioni di / })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Render v1' })).toBeNull();
  });

  it('comments go on a composition without a render too', async () => {
    detail = makeDetail([v2(1)]);
    render(<Harness live={emptyLive()} />);
    await picture('tiktok-9x16');
    commentOn('TikTok · Video 9:16');
    expect(within(board('tiktok-9x16')).getByRole('button', { name: /^Commenta TikTok/ })).toBeTruthy();
  });

  it('sent comments show the feedback frame the core cut for them (signed URL)', async () => {
    detail = makeDetail([v2(1), v2(2)]);
    conversation = [
      { type: 'user', at, text: 'Più grande', pins: [{ format: 'tiktok-9x16', x: 0.5, y: 0.5, timeSec: 1.5, note: 'Più grande' }], attachments: [] },
      { type: 'version', at, n: 2, status: 'complete', request: 'Più grande' } as ConversationEntry,
    ];
    render(<Harness live={emptyLive()} />);
    await picture('tiktok-9x16');
    await userEvent.click(screen.getByRole('tab', { name: /Commenti/ }));
    const img = await screen.findByRole('img', { name: 'Fotogramma inviato con il commento 1' });
    expect(img.getAttribute('src')).toBe('/pf/2-1.jpg?s=1');
    expect(api.getPinFrames).toHaveBeenCalledWith('acme', 'lancio', 2);
  });
});
