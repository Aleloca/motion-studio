import type { ConversationEntry, JobSummary } from '@motion-studio/shared';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EventsState } from '../src/eventsReducer.ts';
import { I18nProvider } from '../src/i18n.tsx';

const api = { getConversation: vi.fn(async (): Promise<ConversationEntry[]> => []), cancelJob: vi.fn(async (_id: string) => ({ cancelled: true })) };
vi.mock('../src/api.ts', () => ({ api, ApiError: class extends Error {} }));
const { ActivityCenter, jobHref, jobPlace, versionsByJob } = await import('../src/shell/ActivityCenter.tsx');
const { jobVariantLetter } = await import('../src/screens/variants/variantModel.ts');

const at = '2026-10-08T10:00:00.000Z';
const job = (over: Partial<JobSummary> & { id: string }): JobSummary =>
  ({ key: 'creative:/Users/me/Motion Studio:acme:lancio', kind: 'creative', label: 'Creative · Lancio estivo', state: 'succeeded', createdAt: at, finishedAt: at, ...over });
const live = (jobs: JobSummary[], events: EventsState['events'] = {}): EventsState =>
  ({ approvals: {}, jobs: Object.fromEntries(jobs.map((j) => [j.id, j])), events, creativeTicks: {}, projectTicks: {} });
const where = (p: string, c: string | null) => (c ? `${p} · ${c}` : p);
const en = (l: EventsState, tab: 'done' | 'running' = 'done') =>
  render(<I18nProvider locale="en"><ActivityCenter live={l} initialTab={tab} where={where} /></I18nProvider>);
afterEach(() => vi.clearAllMocks());

describe('Activity center · the brief session (decision 1421)', () => {
  it('a brief job belongs to its project and its row opens New creative', () => {
    const brief = job({ id: 'b1', key: 'brief:/Users/me/Motion Studio:acme', kind: 'brief', label: 'Acme · brief con l\'agente' });
    expect(jobPlace(brief)).toEqual({ project: 'acme', creative: null });
    expect(jobHref(brief)).toBe('#/p/acme/new');
  });
});

describe('Activity center · subtitles (decision 1640)', () => {
  it('a subtitles job belongs to its creative and its row opens the creative', () => {
    const sub = job({ id: 's1', key: 'subtitles:C:\\Users\\me\\ws:acme:lancio', kind: 'subtitles', label: 'Sottotitoli · Lancio' });
    expect(jobPlace(sub)).toEqual({ project: 'acme', creative: 'lancio' });
    expect(jobHref(sub)).toBe('#/p/acme/c/lancio');
  });
  it('a subtitle translation `subtitles-translate:<root>:<project>:<creative>:<lang>` belongs to its creative (Task 23)', () => {
    const tr = job({ id: 's2', key: 'subtitles-translate:C:\\Users\\me\\ws:acme:lancio:en', kind: 'subtitles-translate', label: 'Sottotitoli · Lancio · inglese' });
    expect(jobPlace(tr)).toEqual({ project: 'acme', creative: 'lancio' });
    expect(jobHref(tr)).toBe('#/p/acme/c/lancio');
  });
});

describe('Activity center · exports in the background (decision 974, user report 20)', () => {
  const exp = (over: Partial<JobSummary> = {}) => job({ id: 'e1', key: 'export:C:\\Users\\me\\ws:acme:lancio:0a1b2c3d', kind: 'export', label: 'Export · Lancio estivo', state: 'running', ...over });

  it('an export and a render made for one export belong to their creative', () => {
    expect(jobPlace(exp())).toEqual({ project: 'acme', creative: 'lancio' });
    expect(jobHref(job({ id: 'r', key: 'render-export:/w:acme:lancio:v3:0a1b2c3d', kind: 'render' }))).toBe('#/p/acme/c/lancio');
  });

  it('running: its renders\' progress with a bar, then the copy; Cancel cancels the export', async () => {
    const view = en(live([exp({ export: { stage: 'rendering', pct: 40, renders: ['r1'] } })]), 'running');
    const row = screen.getByText('Export · Lancio estivo').closest('li') as HTMLElement;
    expect(within(row).getByText('Rendering · 40%')).toBeTruthy();
    expect(within(row).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('40');
    await userEvent.click(within(row).getByRole('button', { name: 'Cancel Export · Lancio estivo' }));
    expect(api.cancelJob).toHaveBeenCalledWith('e1');
    view.unmount();
    en(live([exp({ export: { stage: 'copying', pct: null, renders: ['r1'] } })]), 'running');
    expect(screen.getByText('Copying the files…')).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('done: how many files, to download (the bell keeps it; server phase 6: no folder)', () => {
    en(live([exp({ state: 'succeeded', finishedAt: at, export: { stage: 'done', pct: 100, files: ['a.mp4', 'b.mp4'] } })]));
    expect(screen.getByText('2 files to download')).toBeTruthy();
  });

  it('server phase 6: a finished export with a download offers Download, which opens the creative on its result (as the toast)', async () => {
    const download = { id: 'a1b2c3d4e5f60718', files: ['a.mp4'], zipBytes: 10, expiresAt: Date.now() + 60_000 };
    en(live([exp({ state: 'succeeded', finishedAt: at, export: { stage: 'done', pct: 100, files: ['a.mp4'], download } })]));
    await userEvent.click(screen.getByRole('button', { name: 'Download · Export · Lancio estivo' }));
    expect(location.hash).toBe('#/p/acme/c/lancio');
  });
});

describe('Activity center · what happened (AC2)', () => {
  it('derives the target of every job from its key (a Windows root with ":" too)', () => {
    expect(jobHref(job({ id: 'a' }))).toBe('#/p/acme/c/lancio');
    expect(jobHref(job({ id: 'b', key: 'creative:C:\\Users\\me\\ws:acme:lancio' }))).toBe('#/p/acme/c/lancio');
    expect(jobHref(job({ id: 'c', key: 'brand:/w:acme', kind: 'brand-analysis' }))).toBe('#/p/acme/brand');
    expect(jobHref(job({ id: 'd', key: 'brand:/w:acme', kind: 'asset-description' }))).toBe('#/p/acme/assets');
    expect(jobHref(job({ id: 'e', key: 'project:/w:acme', kind: 'console' }))).toBe('#/p/acme');
    expect(jobHref(job({ id: 'g', key: 'render:C:\\Users\\me\\ws:acme:lancio:v3', kind: 'render' }))).toBe('#/p/acme/c/lancio');
    // A follow-up render job of the same version (core I3) belongs to the same creative.
    expect(jobHref(job({ id: 'h', key: 'render:C:\\Users\\me\\ws:acme:lancio:v3:2', kind: 'render' }))).toBe('#/p/acme/c/lancio');
    expect(jobHref(job({ id: 'f', key: 'something-else' }))).toBeNull();
    // Phase 15 (final wave M1): the variant directions turn of a group links to its host.
    expect(jobHref(job({ id: 'i', key: 'variant-directions:creative:/w:acme:lancio', kind: 'variant-directions' as never }))).toBe('#/p/acme/c/lancio');
    expect(jobPlace(job({ id: 'j', key: 'variant-directions:creative:C:\\Users\\me\\ws:acme:lancio' }))).toEqual({ project: 'acme', creative: 'lancio' });
    // …and carries the host's variant tag (A) when the project lists the creative as a group.
    const summaries = [{ slug: 'lancio', variants: { count: 3, active: 3, missing: [] } }] as unknown as Parameters<typeof jobVariantLetter>[1];
    expect(jobVariantLetter(jobPlace(job({ id: 'k', key: 'variant-directions:creative:/w:acme:lancio' }))!.creative, summaries)).toBe('a');
  });

  it('a finished generation says which version it made, from the conversation, and links to the creative', async () => {
    api.getConversation.mockResolvedValue([
      { type: 'user', at, text: 'Make it warmer', pins: [], attachments: [] },
      { type: 'agent', at, jobId: 'j1', event: { kind: 'text', text: 'ok' } },
      { type: 'version', at, n: 1, status: 'complete' },
      { type: 'agent', at, jobId: 'j2', event: { kind: 'text', text: 'ok' } },
      { type: 'version', at, n: 2, status: 'incomplete' },
    ]);
    en(live([job({ id: 'j1', finishedAt: '2026-10-08T10:01:00.000Z' }), job({ id: 'j2', finishedAt: '2026-10-08T10:02:00.000Z' })]));
    expect(await screen.findByText('v1 ready')).toBeTruthy();
    expect(screen.getByText('v2 saved, incomplete')).toBeTruthy();
    expect(api.getConversation).toHaveBeenCalledTimes(1); // one read per creative
    expect(api.getConversation).toHaveBeenCalledWith('acme', 'lancio');
    const rows = within(screen.getByRole('list')).getAllByRole('link');
    expect(rows).toHaveLength(2);
    expect(rows.every((a) => a.getAttribute('href') === '#/p/acme/c/lancio')).toBe(true);
  });

  it('a failure says why (job error, else the result event), and nothing is invented when the outcome is unknown', async () => {
    en(live([
      job({ id: 'f1', state: 'failed', error: 'Render timed out', finishedAt: '2026-10-08T10:03:00.000Z' }),
      job({ id: 'f2', state: 'failed', finishedAt: '2026-10-08T10:02:00.000Z' }),
      job({ id: 's1', key: 'brand:/w:acme', kind: 'brand-analysis', label: 'Brand analysis', finishedAt: '2026-10-08T10:01:00.000Z' }),
    ], { f2: [{ kind: 'result', ok: false, error: 'No outputs were written' }] }));
    const list = screen.getByRole('list');
    expect(within(list).getByText('Failed · Render timed out')).toBeTruthy();
    expect(within(list).getByText('Failed · No outputs were written')).toBeTruthy();
    const brand = within(list).getByText('Brand analysis').closest('a')!;
    expect(brand.getAttribute('href')).toBe('#/p/acme/brand');
    expect(brand.textContent).toContain('Done');
    await waitFor(() => expect(api.getConversation).not.toHaveBeenCalled());
  });

  it('running rows link to where the job runs', () => {
    en(live([job({ id: 'r1', state: 'running', finishedAt: undefined })]), 'running');
    expect(within(screen.getByRole('list')).getByRole('link').getAttribute('href')).toBe('#/p/acme/c/lancio');
  });
});


describe('Activity center · render lane (Task 8)', () => {
  const render1 = (over: Partial<JobSummary> & { id: string }) => job({ key: 'render:/w:acme:lancio:v3', kind: 'render', label: 'Render · Lancio estivo v3', state: 'running', finishedAt: undefined, ...over });

  it('queued renders say how many renders are ahead; the running one its frames done out of the total, with a bar', () => {
    en(live([
      render1({ id: 'r1', createdAt: '2026-10-08T10:00:00.000Z', formats: ['tiktok-9x16'], progress: { format: 'tiktok-9x16', phase: 'frames', done: 1200, total: 2400 } }),
      render1({ id: 'r2', state: 'queued', createdAt: '2026-10-08T10:01:00.000Z', queuePosition: 1 }),
      render1({ id: 'r3', state: 'queued', createdAt: '2026-10-08T10:02:00.000Z', queuePosition: 2 }),
    ]), 'running');
    const list = screen.getByRole('list');
    expect(within(list).getByText('Video 9:16 · 1,200 / 2,400 frames')).toBeTruthy();
    expect(within(list).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');
    expect(within(list).getByText('Queued · 1 render ahead')).toBeTruthy();
    expect(within(list).getByText('Queued · 2 renders ahead')).toBeTruthy();
  });

  it('a localized render shows its progress with the format and the language named (Q6)', () => {
    en(live([render1({ id: 'r1', formats: ['tiktok-9x16.de'], progress: { format: 'tiktok-9x16.de', phase: 'frames', done: 1200, total: 2400 } })]), 'running');
    const list = screen.getByRole('list');
    expect(within(list).getByText('Video 9:16 (German) · 1,200 / 2,400 frames')).toBeTruthy();
    expect(within(list).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');
  });

  it('preparing media and finishing are said as such', () => {
    en(live([
      render1({ id: 'r1', progress: { format: 'tiktok-9x16', phase: 'media', done: 1, total: 3 } }),
      render1({ id: 'r2', createdAt: '2026-10-08T10:05:00.000Z', progress: { format: 'instagram-post-1x1', phase: 'finishing', done: 0, total: 0 } }),
    ]), 'running');
    expect(screen.getByText('Video 9:16 · preparing media 1/3')).toBeTruthy();
    expect(screen.getByText('Post 1:1 · finishing')).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('Cancel cancels that render (queued or running); the row still links to the creative', async () => {
    en(live([render1({ id: 'r1' }), render1({ id: 'r2', state: 'queued', createdAt: '2026-10-08T10:01:00.000Z', queuePosition: 1 })]), 'running');
    const rows = within(screen.getByRole('list')).getAllByRole('link');
    expect(rows.every((a) => a.getAttribute('href') === '#/p/acme/c/lancio')).toBe(true);
    const cancels = screen.getAllByRole('button', { name: 'Cancel Render · Lancio estivo v3' });
    expect(cancels).toHaveLength(2);
    // Not inside the link (a button in a link is not a valid control).
    expect(cancels[0]!.closest('a')).toBeNull();
    await userEvent.click(cancels[1]!);
    expect(api.cancelJob).toHaveBeenCalledWith('r2');
  });
});

describe('versionsByJob (decision 1066)', () => {
  it('a job that kept the latest version (nothing changed) is told apart from one that saved a version', () => {
    const at = '2026-10-18T10:00:00.000Z';
    const event = { kind: 'text', text: 'ok' } as unknown as Extract<ConversationEntry, { type: 'agent' }>['event'];
    const entries: ConversationEntry[] = [
      { type: 'agent', at, jobId: 'j1', event }, { type: 'version', at, n: 1, status: 'complete' },
      { type: 'agent', at, jobId: 'j2', event }, { type: 'system', at, level: 'info', text: 'x', keptVersion: 1 },
    ];
    expect(versionsByJob(entries)).toEqual({ j1: { n: 1, status: 'complete' }, j2: { n: 1, kept: true } });
  });
  it('in a group\'s one chat (decision 980) each variant\'s version follows its own job, however the turns interleave', () => {
    const at = '2026-10-18T10:00:00.000Z';
    const event = { kind: 'text', text: 'ok' } as unknown as Extract<ConversationEntry, { type: 'agent' }>['event'];
    const entries: ConversationEntry[] = [
      { type: 'agent', at, jobId: 'ja', event, variant: 'a' }, { type: 'agent', at, jobId: 'jb', event, variant: 'b' },
      { type: 'user', at, text: 'altro', pins: [], attachments: [], variant: 'c' },
      { type: 'version', at, n: 4, status: 'complete', variant: 'b' }, { type: 'version', at, n: 2, status: 'incomplete', variant: 'a' },
    ];
    expect(versionsByJob(entries)).toEqual({ ja: { n: 2, status: 'incomplete' }, jb: { n: 4, status: 'complete' } });
  });
});

describe('Activity center · one agent per variant group (phase 5 of the single agent)', () => {
  const g = (over: Partial<JobSummary> = {}) => job({ id: 'g1', key: 'group:creative:/w:acme:lancio', kind: 'creative-group', label: 'Lancio estivo · agent', state: 'running', finishedAt: undefined, groupPhase: 'helpers', ...over });
  const helper = (letter: string, over: Partial<JobSummary> = {}) => job({ id: `h${letter}`, key: `creative:/w:acme:${letter === 'a' ? 'lancio' : `lancio~${letter}`}`, label: 'Creative · Lancio estivo', state: 'running', finishedAt: undefined, parentJobId: 'g1', variant: letter, ...over });

  it('a group turn is one row, with one child row per helper under it; it links to the host', () => {
    en(live([g(), helper('b'), helper('c', { state: 'queued', waitReason: 'variant-slot' })], { hb: [{ kind: 'progress', text: 'Ingrandisco il titolo' }] }), 'running');
    const list = screen.getAllByRole('list')[0]!;
    const top = [...list.children];
    expect(top).toHaveLength(1);
    expect(top[0]!.textContent).toContain('Lancio estivo · agent');
    expect(within(list).getAllByRole('link')[0]!.getAttribute('href')).toBe('#/p/acme/c/lancio');
    const children = within(top[0] as HTMLElement).getAllByRole('listitem');
    expect(children.map((c) => c.textContent)).toEqual([
      expect.stringContaining('· B'), expect.stringContaining('· C'),
    ]);
    expect(children[0]!.textContent).toContain('Ingrandisco il titolo');
    expect(children[1]!.textContent).toContain('queued: two variants already working');
    expect(jobPlace(g())).toEqual({ project: 'acme', creative: 'lancio' });
  });

  it('a finished group turn says what each variant did, from its group-turn entry', async () => {
    api.getConversation.mockResolvedValue([
      { type: 'group-turn', at, jobId: 'g1', group: true, outcome: [
        { variant: 'b', jobId: 'hb', version: 4, kept: false, status: 'complete' },
        { variant: 'c', jobId: 'hc', version: 2, kept: true, status: 'unchanged' },
      ] },
    ]);
    en(live([g({ state: 'succeeded', finishedAt: at }), helper('b', { state: 'succeeded', finishedAt: at }), helper('c', { state: 'succeeded', finishedAt: at })]));
    expect(await screen.findByText('Worked on: B (v4), C (no change, v2)')).toBeTruthy();
    // The helpers are folded under it, not rows of their own.
    expect([...screen.getAllByRole('list')[0]!.children]).toHaveLength(1);
  });
});
