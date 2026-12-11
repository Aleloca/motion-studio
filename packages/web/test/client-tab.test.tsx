/**
 * Server phase 5, Task 5 (spec §2.13, §9): the creative's Client tab. The link (create, copy, read-only, turn off,
 * regenerate), Publish for the client, the rounds with their status, the client's notes on the video, the team's replies
 * and the downloads. A viewer reads, plays and downloads, and changes nothing.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { CreativeDetail, ReviewLinkView, ReviewNoteView, ReviewRoundView, ServerMessage, VersionEntry } from '@motion-studio/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n.tsx';
import { eventsReducer, initialEventsState, type EventsState } from '../src/eventsReducer.ts';
import { RoleProvider, type WorkspaceRole } from '../src/platform/role.tsx';
import { resetSessionForTests } from '../src/platform/session.ts';

const saveBlob = vi.fn();
vi.mock('../src/download.ts', () => ({ saveBlob }));
const { ClientTab } = await import('../src/screens/creative/ClientTab.tsx');
const { useReviewNotice } = await import('../src/shell/useAttention.ts');
const { openNotesCount } = await import('../src/screens/creative/clientReview.ts');
import { __resetToasts, getToasts } from '../src/ui/toast.tsx';

const WS = '11111111-2222-4333-8444-555555555555';
const BASE = `/api/w/${WS}`;
const at = '2026-12-01T10:00:00.000Z';
const output = (format: string, file: string) => ({ format, file, width: 1080, height: 1920, durationSec: 6, verified: true, preview: null });
const version = (n: number, outs: Array<[string, string]>): VersionEntry => ({
  n, commit: 'c', sessionId: 's', status: 'complete', createdAt: at, request: 'Dal brief', outputs: outs.map(([f, x]) => output(f, x)),
  problems: [], tools: [], renderCommand: null, basedOn: null,
});
const detail: CreativeDetail = {
  slug: 'lancio', jobKey: 'creative:/w:acme:lancio',
  versions: [version(1, [['instagram-story-9x16', 'story.mp4']]), version(2, [['instagram-story-9x16', 'story.mp4'], ['instagram-post-1x1', 'post.mp4']])],
  creative: {
    schemaVersion: 1, title: 'Lancio estivo', status: 'ready', error: null, createdAt: at, updatedAt: at, resumeFrom: null, linkedCodebases: [],
    brief: { goal: 'App', message: 'Prenota', formats: ['instagram-story-9x16', 'instagram-post-1x1'], durationSec: 6, assets: [], notes: '' },
  },
};

const file = { key: 'instagram-story-9x16', format: 'instagram-story-9x16', locale: null, kind: 'video' as const, name: 'story.mp4', width: 1080, height: 1920, durationSec: 6, sha256: 'a'.repeat(64) };
const note = (id: string, over: Partial<ReviewNoteView> = {}): ReviewNoteView => ({
  id, file: file.key, t: null, x: null, y: null, text: `testo ${id}`, author: 'Anna', status: 'open', at: 1_000, replies: [], ...over,
});
const round = (n: number, over: Partial<ReviewRoundView> = {}): ReviewRoundView => ({
  id: `r${n}`, number: n, creative: 'lancio', version: n, files: [file], changelog: '', status: 'open', decision: null, message: null,
  sentBy: null, sentAt: null, publishedAt: Date.UTC(2026, 11, n), viewedAt: null, notes: [], ...over,
});
const link = (rounds: ReviewRoundView[], over: Partial<ReviewLinkView> = {}): ReviewLinkView => ({
  id: 'L1', url: 'https://studio.example.test/r/TOKEN-ONE', status: 'open', locale: 'it', createdAt: 1, rounds, ...over,
});

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
interface Call { method: string; url: string; body: Record<string, unknown> }
let calls: Call[];
let route: (method: string, path: string, body: Record<string, unknown>) => Response | undefined;
let current: ReviewLinkView | null;

beforeEach(() => {
  calls = [];
  current = null;
  route = () => undefined;
  __resetToasts();
  resetSessionForTests();
  history.replaceState(null, '', `/w/${WS}/#/p/acme/c/lancio`);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    calls.push({ method, url, body });
    const path = url.startsWith(BASE) ? url.slice(BASE.length) : url;
    const own = route(method, path, body);
    if (own) return own;
    if (method === 'GET' && path === '/review/acme/lancio') return reply(200, current);
    if (method === 'GET' && path === '/projects/acme/creatives/lancio') return reply(200, detail);
    return reply(404, { error: 'not found' });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
});

const live = (over: Partial<EventsState> = {}): EventsState => ({ ...initialEventsState, ...over });
function view(role: WorkspaceRole, l: EventsState = live(), starred: number | null = null) {
  const ui = (s: EventsState) => (
    <I18nProvider locale="it"><RoleProvider role={role}>
      <ClientTab project="acme" creative="lancio" live={s} detail={detail} starred={starred} formatLabel={(id) => id} />
    </RoleProvider></I18nProvider>
  );
  const r = render(ui(l));
  return { ...r, push: (s: EventsState) => r.rerender(ui(s)) };
}
const gets = () => calls.filter((c) => c.method === 'GET' && c.url === `${BASE}/review/acme/lancio`).length;

describe('Client tab', () => {
  it('no link: a member creates it in Italian; a viewer sees «Nessun link per il cliente» and no button', async () => {
    route = (method, path, body) => {
      if (method === 'POST' && path === '/review/acme/lancio/link') { current = link([], { locale: body.locale as 'it' }); return reply(200, current); }
      return undefined;
    };
    view('member');
    expect(await screen.findByText('Nessun link per il cliente')).toBeTruthy();
    // The language starts on the page's own (Italian here).
    expect(screen.getByRole('radio', { name: 'Italiano' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Crea il link per il cliente' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.url === `${BASE}/review/acme/lancio/link`)).toBe(true));
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ locale: 'it' });
    expect(await screen.findByDisplayValue('https://studio.example.test/r/TOKEN-ONE')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copia' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Apri' }).getAttribute('href')).toBe('https://studio.example.test/r/TOKEN-ONE');
    cleanup();

    current = null;
    view('viewer');
    expect(await screen.findByText('Nessun link per il cliente')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Crea il link per il cliente' })).toBeNull();
    expect(screen.queryByRole('radio', { name: 'Italiano' })).toBeNull();
  });

  it('publish dialog defaults to the starred version and its formats; the changelog is required from round 2', async () => {
    current = link([round(1)]);
    route = (method, path) => (method === 'POST' && path === '/projects/acme/creatives/lancio/review/publish'
      ? reply(202, { id: 'j1', key: 'review-publish:/w:acme:lancio:x', kind: 'review-publish', label: 'x', state: 'queued', createdAt: at }) : undefined);
    view('member', live(), 1);
    fireEvent.click(await screen.findByRole('button', { name: 'Pubblica per il cliente' }));
    const dialog = await screen.findByRole('dialog');
    // v1 is starred: it is chosen, with its one format.
    expect(within(dialog).getByRole('button', { name: /Versione/ }).textContent).toContain('v1 ★');
    expect(within(dialog).getByRole('checkbox', { name: 'instagram-story-9x16' }).getAttribute('aria-checked')).toBe('true');
    expect(within(dialog).queryByRole('checkbox', { name: 'instagram-post-1x1' })).toBeNull();
    // A second round needs a changelog.
    const go = within(dialog).getByRole('button', { name: 'Pubblica' });
    expect((go as HTMLButtonElement).disabled).toBe(true);
    expect(within(dialog).getByText('Scrivi cosa è cambiato dalla versione precedente.')).toBeTruthy();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Cosa è cambiato, per il cliente' }), { target: { value: 'Logo più grande' } });
    expect((go as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(go);
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/review/publish'))).toBe(true));
    expect(calls.find((c) => c.url.endsWith('/review/publish'))!.body).toEqual({ version: 1, formats: ['instagram-story-9x16'], changelog: 'Logo più grande' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    cleanup();

    // No round yet, no star: the newest version, and no changelog needed.
    current = link([]);
    view('member', live(), null);
    fireEvent.click(await screen.findByRole('button', { name: 'Pubblica per il cliente' }));
    const d2 = await screen.findByRole('dialog');
    expect(within(d2).getByRole('button', { name: /Versione/ }).textContent).toContain('v2');
    expect(within(d2).getByRole('checkbox', { name: 'instagram-post-1x1' }).getAttribute('aria-checked')).toBe('true');
    expect((within(d2).getByRole('button', { name: 'Pubblica' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('a publication in progress shows like a render, and 409 review-no-link shows the create prompt', async () => {
    current = link([]);
    const job = { id: 'j1', key: 'review-publish:/w:acme:lancio:x', kind: 'review-publish' as const, label: 'x', state: 'running' as const, createdAt: at };
    const render1 = { id: 'r1', key: 'render-export:/w:acme:lancio:v2:q', kind: 'render' as const, label: 'r', state: 'running' as const, createdAt: at, progress: { format: 'f', phase: 'frames' as const, done: 1, total: 4 } };
    const v = view('member', live({ jobs: { j1: job, r1: render1 } }));
    expect(await screen.findByRole('button', { name: /Pubblico per il cliente \d+%/ })).toBeTruthy();
    v.unmount();

    current = link([]);
    route = (method, path) => {
      if (method === 'POST' && path === '/projects/acme/creatives/lancio/review/publish') { current = null; return reply(409, { code: 'review-no-link', error: 'no link' }); }
      return undefined;
    };
    view('member');
    fireEvent.click(await screen.findByRole('button', { name: 'Pubblica per il cliente' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Pubblica' }));
    expect(await screen.findByRole('button', { name: 'Crea il link per il cliente' })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('rounds show their status texts; an old open round reads «Non rivisto…»', async () => {
    current = link([
      round(5, { viewedAt: Date.UTC(2026, 11, 1, 10) }),
      round(4, { status: 'imported', decision: 'changes', message: 'x', sentBy: 'Anna', sentAt: 3 }),
      round(3, { status: 'sent', decision: 'approved', sentBy: 'Anna', sentAt: 2 }),
      round(2, { status: 'sent', decision: 'changes', message: 'Il logo più grande', sentBy: 'Marco', sentAt: 1 }),
      round(1, { creative: 'lancio~b' }),
    ]);
    view('viewer');
    // Final review B-M5: the elided article («l'1», «l'8», «l'11») and plain words.
    expect(await screen.findByText('Vista l\'1 dicembre')).toBeTruthy();
    expect(screen.getByText('Presa in carico')).toBeTruthy();
    expect(screen.getByText('Approvata da Anna')).toBeTruthy();
    expect(screen.getByText('Chiede modifiche: Il logo più grande')).toBeTruthy();
    expect(screen.getByText('Non rivisto: è uscita una versione più nuova')).toBeTruthy();
    expect(screen.getByText('Versione 5 · v5')).toBeTruthy();
    expect(screen.getByText('Versione 1 · v1 · variante B')).toBeTruthy();
    cleanup();

    current = link([round(2), round(1)]);
    view('viewer');
    expect(await screen.findByText('In attesa del cliente')).toBeTruthy();
    expect(screen.getByText('Non rivisto: è uscita una versione più nuova')).toBeTruthy();
  });

  it('notes appear as markers on the transport; clicking one seeks and shows the point', async () => {
    current = link([round(1, { status: 'sent', decision: 'changes', sentBy: 'Anna', notes: [
      note('n1', { t: 2, x: 0.25, y: 0.5, at: 1 }),
      note('n2', { t: null, at: 2, text: 'Musica più bassa' }),
      note('n3', { t: 4, at: 3 }),
    ] })]);
    const { container } = view('viewer');
    const transport = await screen.findByRole('region', { name: 'Riproduzione' });
    const marks = within(transport).getAllByRole('button', { name: /^Commento \d/ });
    // Final review B-I1: the client page's order (whole-video notes first, then by time): the whole-video note is 1.
    expect(marks.map((m) => m.textContent)).toEqual(['2', '3']);
    expect([...container.querySelectorAll('.ms-cr-notes > li')].map((li) => [li.querySelector('.ms-cr-num')!.textContent, li.querySelector('.ms-cr-text')!.textContent]))
      .toEqual([['1', 'Musica più bassa'], ['2', 'testo n1'], ['3', 'testo n3']]);
    // The whole-video note is listed, with no marker.
    expect(screen.getByText('Musica più bassa')).toBeTruthy();
    expect(screen.getByText('Su tutto il video')).toBeTruthy();
    // The video plays the round's copy, through the creative files route.
    expect(container.querySelector('video')!.getAttribute('src')).toBe(`${BASE}/projects/acme/creatives/lancio/files/outputs/review/r1/story.mp4`);
    // Away from its time, the point is not drawn; a click on the marker seeks there and the point shows.
    expect(screen.queryByRole('button', { name: 'Modifica il commento 2' })).toBeNull();
    fireEvent.click(marks[0]!);
    const pin = await screen.findByRole('button', { name: 'Modifica il commento 2' });
    expect((pin as HTMLElement).style.left).toBe('25%');
    expect(within(transport).getByRole('slider').getAttribute('aria-valuenow')).toBe('2');
  });

  it('picking the same note again seeks to it again after the playhead moved', async () => {
    current = link([round(1, { status: 'sent', decision: 'changes', sentBy: 'Anna', notes: [note('n1', { t: 2, x: 0.25, y: 0.5, at: 1 }), note('n3', { t: 4, at: 3 })] })]);
    view('viewer');
    const transport = await screen.findByRole('region', { name: 'Riproduzione' });
    const slider = () => within(transport).getByRole('slider').getAttribute('aria-valuenow');
    const head = () => screen.getByText('testo n1').closest('li')!.querySelector('.ms-cr-notehead') as HTMLElement;
    fireEvent.click(head());
    await waitFor(() => expect(slider()).toBe('2'));
    // The playhead moves elsewhere (marker 2, at 4 s), then the same note is picked again.
    fireEvent.click(within(transport).getByRole('button', { name: /^Commento 2/ }));
    await waitFor(() => expect(slider()).toBe('4'));
    fireEvent.click(head());
    await waitFor(() => expect(slider()).toBe('2'));
  });

  it('switching files after picking a note starts the new file at 0', async () => {
    const other = { ...file, key: 'instagram-post-1x1', format: 'instagram-post-1x1', name: 'post.mp4', width: 1080, height: 1080 };
    current = link([round(1, { files: [file, other], status: 'sent', decision: 'changes', sentBy: 'Anna', notes: [note('n1', { t: 2, at: 1 }), note('n2', { file: 'instagram-post-1x1', t: 3, at: 2 })] })]);
    view('viewer');
    const slider = async () => within(await screen.findByRole('region', { name: 'Riproduzione' })).getByRole('slider').getAttribute('aria-valuenow');
    fireEvent.click((await screen.findByText('testo n1')).closest('li')!.querySelector('.ms-cr-notehead')!);
    await waitFor(async () => expect(await slider()).toBe('2'));
    fireEvent.click(screen.getByRole('button', { name: /^File/ }));
    fireEvent.click(await screen.findByRole('option', { name: 'instagram-post-1x1' }));
    // File B's own note 1 (at 3 s) is not sought: nothing was picked on this file.
    expect(await screen.findByText('testo n2')).toBeTruthy();
    expect(await slider()).toBe('0');
  });

  it('a member answers a note; a viewer has no answer control but can download the files', async () => {
    current = link([round(1, { status: 'sent', decision: 'changes', sentBy: 'Anna', notes: [
      note('n1', { t: 2, at: 1, replies: [{ id: 'p0', status: 'answered', text: 'Ci pensiamo noi', author: 'Bob', at: Date.UTC(2026, 11, 2, 9) }], status: 'answered' }),
      note('n2', { t: 3, at: 2 }),
    ] })]);
    route = (method, path) => (method === 'POST' && path === '/review/acme/lancio/notes/n2/replies' ? reply(200, current!.rounds[0]) : undefined);
    view('member');
    // The replies show under their note, with the author.
    expect(await screen.findByText('Ci pensiamo noi')).toBeTruthy();
    expect(screen.getByText(/^Bob · /)).toBeTruthy();
    const second = screen.getByText('testo n2').closest('li')!;
    fireEvent.click(within(second).getByRole('button', { name: 'Rispondi' }));
    fireEvent.click(within(second).getByRole('radio', { name: 'Risolta' }));
    const send = within(second).getByRole('button', { name: 'Invia' });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(second).getByRole('textbox', { name: 'La tua risposta' }), { target: { value: 'Fatto nella v2' } });
    fireEvent.click(send);
    await waitFor(() => expect(calls.some((c) => c.url === `${BASE}/review/acme/lancio/notes/n2/replies`)).toBe(true));
    expect(calls.find((c) => c.url.endsWith('/notes/n2/replies'))!.body).toEqual({ status: 'resolved', text: 'Fatto nella v2' });
    cleanup();

    // A viewer: no reply, no link controls, no publish; the downloads stay.
    route = (method, path) => (method === 'GET' && path.endsWith('/files/outputs/review/r1/story.mp4') ? new Response(new Blob(['v'])) : undefined);
    view('viewer');
    expect(await screen.findByText('Ci pensiamo noi')).toBeTruthy();
    for (const name of ['Rispondi', 'Pubblica per il cliente', 'Rigenera', 'Disattiva', 'Sola lettura']) expect(screen.queryByRole('button', { name })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Scarica story.mp4' }));
    await waitFor(() => expect(saveBlob).toHaveBeenCalledWith(expect.anything(), 'story.mp4'));
    expect(calls.some((c) => c.url === `${BASE}/projects/acme/creatives/lancio/files/outputs/review/r1/story.mp4`)).toBe(true);
  });

  it('final review B-I2: «Rispondi» only where the server takes it; the newest open round says the client is still writing', async () => {
    current = link([
      round(2, { notes: [note('n2', { t: 1, at: 5, text: 'Ancora in scrittura' })] }),
      round(1, { notes: [note('n1', { t: 2, at: 1, text: 'Mai inviata' })] }),
    ]);
    view('member');
    // The newest round, still open: no answer control, a short line instead.
    const writing = (await screen.findByText('Ancora in scrittura')).closest('li')!;
    expect(within(writing).queryByRole('button', { name: 'Rispondi' })).toBeNull();
    expect(screen.getByText('Il cliente sta ancora scrivendo: potrai rispondere quando invia.')).toBeTruthy();
    // The older round, superseded before the client sent it: it can be answered.
    fireEvent.click(screen.getByRole('button', { name: /^Versione 1 · v1/ }));
    const old = (await screen.findByText('Mai inviata')).closest('li')!;
    expect(within(old).getByRole('button', { name: 'Rispondi' })).toBeTruthy();
    expect(screen.queryByText('Il cliente sta ancora scrivendo: potrai rispondere quando invia.')).toBeNull();
  });

  it('final review B-I3: the tab counts open notes of every round the client sent, answered or not', () => {
    const v = link([
      round(3, { notes: [note('a'), note('b')] }),
      round(2, { status: 'imported', notes: [note('c', { status: 'resolved' }), note('d'), note('e')] }),
      round(1, { status: 'sent', notes: [note('f'), note('g', { status: 'answered' })] }),
    ]);
    // Round 3 is still being written (not counted); round 2 has 2 open after a first reply; round 1 has 1.
    expect(openNotesCount(v)).toBe(3);
    expect(openNotesCount(null)).toBe(0);
  });

  it('regenerate asks for confirmation and shows the new URL', async () => {
    current = link([]);
    route = (method, path) => {
      if (method === 'POST' && path === '/review/acme/lancio/link/regenerate') { current = link([], { url: 'https://studio.example.test/r/TOKEN-TWO' }); return reply(200, current); }
      if (method === 'PATCH' && path === '/review/acme/lancio/link') { current = link([], { status: 'read-only' }); return reply(200, current); }
      return undefined;
    };
    view('member');
    fireEvent.click(await screen.findByRole('button', { name: 'Rigenera' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/smette subito di funzionare/)).toBeTruthy();
    expect(calls.some((c) => c.url.endsWith('/regenerate'))).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rigenera' }));
    expect(await screen.findByDisplayValue('https://studio.example.test/r/TOKEN-TWO')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    // Read-only, then the link says so and offers Riapri.
    fireEvent.click(screen.getByRole('button', { name: 'Sola lettura' }));
    expect(await screen.findByRole('button', { name: 'Riapri' })).toBeTruthy();
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ status: 'read-only' });
  });

  it('a review socket message reloads the tab and the sent event shows the toast', async () => {
    current = link([round(1)]);
    function Harness({ state }: { state: EventsState }) {
      useReviewNotice(state.reviewSent);
      return <ClientTab project="acme" creative="lancio" live={state} detail={detail} starred={null} formatLabel={(id) => id} />;
    }
    const ui = (messages: ServerMessage[]) => (
      <I18nProvider locale="it"><RoleProvider role="member"><Harness state={messages.reduce(eventsReducer, initialEventsState)} /></RoleProvider></I18nProvider>
    );
    const r = render(ui([]));
    expect(await screen.findByText('In attesa del cliente')).toBeTruthy();
    expect(gets()).toBe(1);

    // The client approves: the tab reads the link again, and a toast names who and what.
    current = link([round(1, { status: 'sent', decision: 'approved', sentBy: 'Anna', sentAt: 5 })]);
    const sent: ServerMessage = { type: 'review', project: 'acme', scope: 'lancio', event: 'sent' };
    await act(async () => { r.rerender(ui([sent])); });
    expect(await screen.findByText('Approvata da Anna')).toBeTruthy();
    await waitFor(() => expect(getToasts().map((x) => x.text)).toContain('Anna ha approvato Lancio estivo'));
    // Another group's message changes nothing here.
    const before = gets();
    await act(async () => { r.rerender(ui([sent, { type: 'review', project: 'acme', scope: 'altro', event: 'note' }])); });
    expect(gets()).toBe(before);
  });
});
