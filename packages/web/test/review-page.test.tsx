/**
 * Server phase 5, Task 6 (spec §2.13): the client's review page at `/r/<token>`. No account, no shell: the client watches
 * the newest round, leaves notes on a time and a point, edits only their own, and approves or asks for changes. A newer
 * round opens «Novità» once; an expired media URL is renewed without losing the time or the note being written.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReviewPublicFile, ReviewPublicNote, ReviewPublicRound, ReviewPublicState } from '@motion-studio/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReviewPage } from '../src/review/ReviewPage.tsx';
import { resetStoredMemoryForTests } from '../src/review/clientKey.ts';

const TOKEN = 'T'.repeat(43);
const API = `/api/review/${TOKEN}`;
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;

const file = (over: Partial<ReviewPublicFile> = {}): ReviewPublicFile => ({
  key: 'instagram-reel-9x16', format: 'instagram-reel-9x16', locale: 'it', kind: 'video', name: 'reel-it.mp4', width: 1080, height: 1920,
  durationSec: 10, sha256: 'a'.repeat(64), url: '/r-media/L1/r2/reel-it.mp4?s=1.aaa', ...over,
});
const reelIt = file();
const reelEn = file({ key: 'instagram-reel-9x16@en', locale: 'en', name: 'reel-en.mp4', url: '/r-media/L1/r2/reel-en.mp4?s=1.bbb' });
const postIt = file({ key: 'instagram-post-1x1', format: 'instagram-post-1x1', name: 'post-it.mp4', width: 1080, height: 1080, url: '/r-media/L1/r2/post-it.mp4?s=1.ccc' });

const note = (id: string, over: Partial<ReviewPublicNote> = {}): ReviewPublicNote => ({
  id, file: reelIt.key, t: null, x: null, y: null, text: `testo ${id}`, author: 'Anna', status: 'open', at: 1, replies: [], mine: false, ...over,
});
const round = (n: number, over: Partial<ReviewPublicRound> = {}): ReviewPublicRound => ({
  id: `r${n}`, number: n, creative: 'lancio', version: n + 3, files: [reelIt, reelEn, postIt], changelog: '', status: 'open', decision: null,
  message: null, sentAt: null, publishedAt: 1, notes: [], ...over,
});
const state = (over: Partial<ReviewPublicState> = {}): ReviewPublicState => ({
  link: { id: 'L1', status: 'open', locale: 'it' }, project: { name: 'Acme' }, creative: { title: 'Lancio estivo' },
  round: round(2), previous: round(1, { status: 'imported' }), ...over,
});

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
interface Call { method: string; url: string; body: Record<string, unknown>; client: string | null }
let calls: Call[];
let current: ReviewPublicState | null;
let route: (method: string, url: string, body: Record<string, unknown>) => Response | undefined;

beforeEach(() => {
  calls = [];
  current = state();
  route = () => undefined;
  localStorage.clear();
  resetStoredMemoryForTests();
  localStorage.setItem('ms-review-seen:L1', '2');
  history.replaceState(null, '', `/r/${TOKEN}`);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    const client = new Headers(init?.headers).get('x-review-client');
    calls.push({ method, url, body, client });
    const own = route(method, url, body);
    if (own) return own;
    if (method === 'GET' && url === API) return current ? reply(200, current) : reply(404, { code: 'review-not-found', error: 'x' });
    return reply(404, { code: 'not-found' });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  history.replaceState(null, '', '/');
});

const video = () => document.querySelector('video')!;
const gets = () => calls.filter((c) => c.method === 'GET' && c.url === API).length;
/** The picture's box: 200 × 400 px at the page's origin, so a click at (50, 100) is the point (0.25, 0.25). */
const box = () => vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
  left: 0, top: 0, width: 200, height: 400, right: 200, bottom: 400, x: 0, y: 0, toJSON: () => ({}),
} as DOMRect);

describe('client review page', () => {
  it('shows the newest round with format and language selectors in the link\'s language', async () => {
    current = state({ link: { id: 'L1', status: 'open', locale: 'en' } });
    render(<ReviewPage />);
    expect(await screen.findByRole('heading', { name: 'Lancio estivo' })).toBeTruthy();
    expect(screen.getByText('Acme')).toBeTruthy();
    expect(screen.getByText('Version 2')).toBeTruthy();
    const format = screen.getByRole('combobox', { name: 'Format' }) as HTMLSelectElement;
    expect([...format.options].map((o) => o.text)).toEqual(['Story/Reel 9:16', 'Post 1:1']);
    const language = screen.getByRole('combobox', { name: 'Language' }) as HTMLSelectElement;
    expect([...language.options].map((o) => o.text)).toEqual(['Italian', 'English']);
    // The link's language picks the file first.
    expect(language.value).toBe('en');
    expect(video().getAttribute('src')).toBe(reelEn.url);
    expect(screen.getByRole('button', { name: 'Note on the whole video' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy();
    // Every read carries this browser's client key.
    expect(calls[0]!.client).toMatch(KEY_RE);
    expect(localStorage.getItem('ms-review-client')).toBe(calls[0]!.client);
    fireEvent.change(format, { target: { value: 'instagram-post-1x1' } });
    expect(video().getAttribute('src')).toBe(postIt.url);
    expect(document.body.textContent).not.toMatch(/Versione|Nota|Approva/);
  });

  it('final review B-C1: the first click on a fresh page reaches the video; no layer covers it until note mode', async () => {
    render(<ReviewPage />);
    await screen.findByRole('heading', { name: 'Lancio estivo' });
    // Paused at first (as every video starts): nothing lies over the frame.
    expect(screen.queryByRole('button', { name: 'Fai clic per lasciare una nota qui' })).toBeNull();
    expect(document.querySelector('.ms-rv-place')).toBeNull();
    fireEvent.click(video());
    expect(screen.queryByRole('dialog', { name: 'Come ti chiami?' })).toBeNull();
    expect(screen.queryByRole('form')).toBeNull();
    // Paused again later: still nothing over the frame (the native play button stays reachable on a phone).
    fireEvent.play(video());
    fireEvent.pause(video());
    expect(document.querySelector('.ms-rv-place')).toBeNull();
  });

  it('note mode: «Lascia una nota su questo momento» pauses, the next click places the point; Esc and «Annulla» leave it', async () => {
    localStorage.setItem('ms-review-name', 'Anna');
    render(<ReviewPage />);
    await screen.findByRole('heading', { name: 'Lancio estivo' });
    box();
    fireEvent.play(video());
    video().currentTime = 3;
    fireEvent.click(screen.getByRole('button', { name: 'Lascia una nota su questo momento' }));
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Fai clic per lasciare una nota qui' })).toBeTruthy();
    expect(screen.getByText('Tocca il punto dell\'immagine su cui vuoi lasciare la nota.')).toBeTruthy();
    // Esc leaves note mode.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'Fai clic per lasciare una nota qui' })).toBeNull();
    // «Annulla» too.
    fireEvent.click(screen.getByRole('button', { name: 'Lascia una nota su questo momento' }));
    fireEvent.click(within(screen.getByRole('status')).getByRole('button', { name: 'Annulla' }));
    expect(screen.queryByRole('button', { name: 'Fai clic per lasciare una nota qui' })).toBeNull();
    // Playing again leaves it as well: the layer never covers a playing video.
    fireEvent.click(screen.getByRole('button', { name: 'Lascia una nota su questo momento' }));
    fireEvent.play(video());
    expect(screen.queryByRole('button', { name: 'Fai clic per lasciare una nota qui' })).toBeNull();
    // A placed point opens the form at the current time and ends note mode.
    fireEvent.pause(video());
    fireEvent.click(screen.getByRole('button', { name: 'Lascia una nota su questo momento' }));
    fireEvent.click(screen.getByRole('button', { name: 'Fai clic per lasciare una nota qui' }), { clientX: 150, clientY: 300 });
    expect(await screen.findByRole('form', { name: 'Nota a 00:03.00' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Fai clic per lasciare una nota qui' })).toBeNull();
    expect(document.querySelector('.ms-rv-pin-new')!.getAttribute('style')).toContain('left: 75%');
  });

  it('note mode then a click places a point and opens the note form at the current time; the first note asks for the name', async () => {
    route = (method, url, body) => (method === 'POST' && url === `${API}/notes`
      ? reply(200, { ...note('n9'), ...body, id: 'n9', status: 'open', at: 2, replies: [], mine: true }) : undefined);
    render(<ReviewPage />);
    await screen.findByRole('heading', { name: 'Lancio estivo' });
    box();
    video().currentTime = 4.5;
    // The first note asks for the name, before the frame takes the click.
    fireEvent.click(screen.getByRole('button', { name: 'Lascia una nota su questo momento' }));
    const ask = await screen.findByRole('dialog', { name: 'Come ti chiami?' });
    const name = within(ask).getByRole('textbox', { name: 'Nome' });
    expect(document.activeElement).toBe(name);
    fireEvent.change(name, { target: { value: '  Anna ' } });
    fireEvent.click(within(ask).getByRole('button', { name: 'Continua' }));
    expect(localStorage.getItem('ms-review-name')).toBe('Anna');
    fireEvent.click(screen.getByRole('button', { name: 'Fai clic per lasciare una nota qui' }), { clientX: 50, clientY: 100 });
    const form = await screen.findByRole('form', { name: 'Nota a 00:04.50' });
    const text = within(form).getByRole('textbox', { name: 'La tua nota' });
    expect(document.activeElement).toBe(text);
    fireEvent.change(text, { target: { value: 'Logo più grande' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Aggiungi nota' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.body).toEqual({ round: 'r2', file: reelIt.key, t: 4.5, x: 0.25, y: 0.25, text: 'Logo più grande', author: 'Anna' });
    expect(post.client).toBe(localStorage.getItem('ms-review-client'));
    const list = screen.getByRole('list', { name: 'Note' });
    expect(await within(list).findByText('Logo più grande')).toBeTruthy();
    expect(screen.queryByRole('form')).toBeNull();
    // The next note does not ask again; «Nota su tutto il video» has no time and no point.
    fireEvent.click(screen.getByRole('button', { name: 'Nota su tutto il video' }));
    expect(screen.queryByRole('dialog', { name: 'Come ti chiami?' })).toBeNull();
    expect(await screen.findByRole('form', { name: 'Nota su tutto il video' })).toBeTruthy();
    // The name can be changed from the header.
    const header = screen.getByRole('banner');
    expect(within(header).getByText('Anna')).toBeTruthy();
    expect(within(header).getByRole('button', { name: 'Cambia nome' })).toBeTruthy();
  });

  it('the client edits and deletes only their own notes', async () => {
    localStorage.setItem('ms-review-name', 'Anna');
    current = state({ round: round(2, { notes: [
      note('n2', { author: 'Marco', t: 6, text: 'Musica più bassa' }),
      note('n1', { mine: true, t: 2, text: 'Logo più grande' }),
      note('n0', { author: 'Marco', t: null, at: 9, text: 'Tutto un po\' più lento' }),
    ] }) });
    route = (method, url, body) => {
      if (method === 'PATCH' && url === `${API}/notes/n1`) return reply(200, note('n1', { mine: true, t: 2, text: String(body.text) }));
      if (method === 'DELETE' && url === `${API}/notes/n1`) return reply(200, { ok: true });
      return undefined;
    };
    render(<ReviewPage />);
    const list = await screen.findByRole('list', { name: 'Note' });
    const items = within(list).getAllByRole('listitem');
    // Listed in the shared order (final review B-I1: whole-video notes first, then by time), with their author and number.
    expect(items.map((li) => li.querySelector('.ms-rv-notetext')!.textContent)).toEqual(['Tutto un po\' più lento', 'Logo più grande', 'Musica più bassa']);
    expect(items.map((li) => li.querySelector('.ms-rv-num')!.textContent)).toEqual(['1', '2', '3']);
    expect(within(items[2]!).getByText('Marco')).toBeTruthy();
    expect(within(items[2]!).queryByRole('button', { name: 'Modifica' })).toBeNull();
    expect(within(items[2]!).queryByRole('button', { name: 'Elimina' })).toBeNull();
    // A click on a note seeks to it.
    fireEvent.click(within(items[2]!).getByRole('button', { name: /00:06.00/ }));
    expect(video().currentTime).toBe(6);

    fireEvent.click(within(items[1]!).getByRole('button', { name: 'Modifica' }));
    const edit = within(items[1]!).getByRole('textbox', { name: 'La tua nota' }) as HTMLTextAreaElement;
    expect(edit.value).toBe('Logo più grande');
    expect(document.activeElement).toBe(edit);
    fireEvent.change(edit, { target: { value: 'Logo molto più grande' } });
    fireEvent.click(within(items[1]!).getByRole('button', { name: 'Salva' }));
    expect(await within(list).findByText('Logo molto più grande')).toBeTruthy();
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ text: 'Logo molto più grande' });

    fireEvent.click(within(within(list).getAllByRole('listitem')[1]!).getByRole('button', { name: 'Elimina' }));
    await waitFor(() => expect(within(list).queryByText('Logo molto più grande')).toBeNull());
    expect(calls.some((c) => c.method === 'DELETE' && c.url === `${API}/notes/n1`)).toBe(true);
    expect(within(list).getByText('Musica più bassa')).toBeTruthy();
  });

  it('Approva with a message sends the decision and turns writes off', async () => {
    localStorage.setItem('ms-review-name', 'Anna');
    route = (method, url) => {
      if (method === 'POST' && url === `${API}/send`) {
        current = state({ round: round(2, { status: 'sent', decision: 'approved', message: 'Perfetto', sentAt: 5 }) });
        return reply(200, { ok: true });
      }
      return undefined;
    };
    render(<ReviewPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approva' }));
    const dialog = await screen.findByRole('dialog', { name: 'Approvi questa versione?' });
    const message = within(dialog).getByRole('textbox', { name: 'Messaggio per il team (facoltativo)' });
    expect(document.activeElement).toBe(message);
    fireEvent.change(message, { target: { value: 'Perfetto' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approva' }));
    expect(await screen.findByText('Approvata. Il team sa che questa versione va bene.')).toBeTruthy();
    expect(screen.queryByText('Inviato. Riceverai la prossima versione su questo stesso link.')).toBeNull();
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ round: 'r2', decision: 'approved', message: 'Perfetto', author: 'Anna' });
    expect(screen.queryByRole('button', { name: 'Approva' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Chiedi modifiche' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Nota su tutto il video' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Fai clic per lasciare una nota qui' })).toBeNull();
    // The video kept its URL: re-reading the state does not restart it.
    expect(video().getAttribute('src')).toBe(reelIt.url);
  });

  it('Chiedi modifiche opens its own confirmation; an imported round shows the sent line too', async () => {
    localStorage.setItem('ms-review-name', 'Anna');
    route = (method, url) => (method === 'POST' && url === `${API}/send` ? reply(200, { ok: true }) : undefined);
    const { unmount } = render(<ReviewPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Chiedi modifiche' }));
    const dialog = await screen.findByRole('dialog', { name: 'Chiedi modifiche?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Annulla' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    unmount();

    current = state({ round: round(2, { status: 'imported', decision: 'changes', sentAt: 5 }) });
    render(<ReviewPage />);
    expect(await screen.findByText('Inviato. Riceverai la prossima versione su questo stesso link.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Chiedi modifiche' })).toBeNull();
  });

  it('a newer round opens «Novità nella versione N» with the changelog and replies, once', async () => {
    localStorage.setItem('ms-review-seen:L1', '1');
    current = state({
      round: round(2, { changelog: 'Logo più grande e musica più bassa.', notes: [
        // T4-C: on the newest round a note shows without its replies.
        note('n3', { text: 'Ancora troppo veloce', replies: [{ id: 'p9', status: 'answered', text: 'Risposta in anticipo', author: 'Team', at: 3 }] }),
      ] }),
      previous: round(1, { status: 'imported', notes: [
        note('n1', { text: 'Logo piccolo', status: 'resolved', replies: [{ id: 'p1', status: 'resolved', text: 'Ingrandito', author: 'Giulia', at: 2 }] }),
        note('n2', { text: 'Perché blu?', status: 'answered', replies: [{ id: 'p2', status: 'answered', text: 'È il colore del brand', author: 'Giulia', at: 2 }] }),
      ] }),
    });
    const { unmount } = render(<ReviewPage />);
    const news = await screen.findByRole('dialog', { name: 'Novità nella versione 2' });
    expect(within(news).getByText('Logo più grande e musica più bassa.')).toBeTruthy();
    const first = within(news).getByText('Logo piccolo').closest('li')!;
    expect(within(first).getByText('Risolta')).toBeTruthy();
    expect(within(first).getByText('Ingrandito')).toBeTruthy();
    const second = within(news).getByText('Perché blu?').closest('li')!;
    expect(within(second).getByText('Risposta')).toBeTruthy();
    expect(within(second).getByText('È il colore del brand')).toBeTruthy();
    expect(localStorage.getItem('ms-review-seen:L1')).toBe('2');
    fireEvent.click(within(news).getByRole('button', { name: 'Chiudi' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('Ancora troppo veloce')).toBeTruthy();
    expect(screen.queryByText('Risposta in anticipo')).toBeNull();
    unmount();

    // Once: the next visit opens straight on the video.
    render(<ReviewPage />);
    await screen.findByRole('heading', { name: 'Lancio estivo' });
    expect(screen.queryByRole('dialog', { name: 'Novità nella versione 2' })).toBeNull();
  });

  it('a write on a round the team replaced re-reads, shows «Novità» and keeps the unsent note', async () => {
    localStorage.setItem('ms-review-name', 'Anna');
    route = (method, url) => {
      if (method === 'POST' && url === `${API}/notes`) {
        current = state({ round: round(3, { changelog: 'Nuovo finale.' }), previous: round(2) });
        return reply(409, { code: 'review-round-closed', error: 'x' });
      }
      return undefined;
    };
    render(<ReviewPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Nota su tutto il video' }));
    const form = await screen.findByRole('form', { name: 'Nota su tutto il video' });
    fireEvent.change(within(form).getByRole('textbox', { name: 'La tua nota' }), { target: { value: 'Il finale è lento' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Aggiungi nota' }));
    const news = await screen.findByRole('dialog', { name: 'Novità nella versione 3' });
    expect(within(news).getByText('Nuovo finale.')).toBeTruthy();
    fireEvent.click(within(news).getByRole('button', { name: 'Chiudi' }));
    expect(screen.getByText('Versione 3')).toBeTruthy();
    expect((screen.getByRole('textbox', { name: 'La tua nota' }) as HTMLTextAreaElement).value).toBe('Il finale è lento');
  });

  it('read-only hides the note and decision controls; 404 shows only «Questo link non è più attivo»', async () => {
    current = state({ link: { id: 'L1', status: 'read-only', locale: 'it' }, round: round(2, { notes: [note('n1', { mine: true, text: 'Mia nota' })] }) });
    const { unmount } = render(<ReviewPage />);
    expect(await screen.findByText('Puoi guardare, ma non lasciare note.')).toBeTruthy();
    expect(screen.getByText('Mia nota')).toBeTruthy();
    for (const name of ['Nota su tutto il video', 'Approva', 'Chiedi modifiche', 'Modifica', 'Elimina', 'Fai clic per lasciare una nota qui', 'Lascia una nota su questo momento']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    unmount();

    current = null;
    const { container, unmount: un2 } = render(<ReviewPage />);
    expect(await screen.findByText('Questo link non è più attivo')).toBeTruthy();
    expect(container.textContent).toBe('Questo link non è più attivo');
    expect(container.querySelector('video')).toBeNull();
    un2();

    // No round yet: the team has not published anything.
    current = state({ round: null, previous: null });
    render(<ReviewPage />);
    expect(await screen.findByText('Il team non ha ancora pubblicato niente da vedere.')).toBeTruthy();
    expect(document.querySelector('video')).toBeNull();
  });

  it('a media error re-reads the state, swaps the URL, and keeps the time and the draft note', async () => {
    localStorage.setItem('ms-review-name', 'Anna');
    render(<ReviewPage />);
    await screen.findByRole('heading', { name: 'Lancio estivo' });
    box();
    // Paused at 7 s with a note being written on the frame.
    video().currentTime = 7;
    fireEvent.pause(video());
    fireEvent.click(screen.getByRole('button', { name: 'Lascia una nota su questo momento' }));
    fireEvent.click(screen.getByRole('button', { name: 'Fai clic per lasciare una nota qui' }), { clientX: 100, clientY: 200 });
    const form = await screen.findByRole('form', { name: 'Nota a 00:07.00' });
    fireEvent.change(within(form).getByRole('textbox', { name: 'La tua nota' }), { target: { value: 'Bozza' } });
    // Hours later the signed URL has expired.
    const renewed = '/r-media/L1/r2/reel-it.mp4?s=2.zzz';
    current = state({ round: round(2, { files: [{ ...reelIt, url: renewed }, reelEn, postIt] }) });
    const before = gets();
    video().currentTime = 0;
    await act(async () => { fireEvent.error(video()); });
    await waitFor(() => expect(video().getAttribute('src')).toBe(renewed));
    expect(gets()).toBe(before + 1);
    fireEvent.loadedMetadata(video());
    expect(video().currentTime).toBe(7);
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
    expect((screen.getByRole('textbox', { name: 'La tua nota' }) as HTMLTextAreaElement).value).toBe('Bozza');
    expect(screen.getByRole('form', { name: 'Nota a 00:07.00' })).toBeTruthy();

    // Playing: the renewed video plays on from the same time.
    fireEvent.click(within(screen.getByRole('form')).getByRole('button', { name: 'Annulla' }));
    fireEvent.play(video());
    video().currentTime = 3;
    current = state({ round: round(2, { files: [{ ...reelIt, url: '/r-media/L1/r2/reel-it.mp4?s=3.yyy' }, reelEn, postIt] }) });
    await act(async () => { fireEvent.error(video()); });
    await waitFor(() => expect(video().getAttribute('src')).toBe('/r-media/L1/r2/reel-it.mp4?s=3.yyy'));
    fireEvent.loadedMetadata(video());
    expect(video().currentTime).toBe(3);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
  });

  it('storage that reads but refuses writes keeps one client key, the name and the seen round for the visit', async () => {
    localStorage.removeItem('ms-review-seen:L1');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('quota', 'QuotaExceededError'); });
    let posted: ReviewPublicNote | null = null;
    // The server marks a note «mine» by the client key it was written with.
    route = (method, url, body) => {
      const client = calls.at(-1)!.client;
      if (method === 'POST' && url === `${API}/notes`) {
        posted = note('n9', { text: String(body.text), author: String(body.author), mine: true });
        return reply(200, posted);
      }
      if (method === 'GET' && url === API) {
        const first = calls.find((c) => c.method === 'GET')!.client;
        return reply(200, state({ round: round(2, { notes: posted ? [{ ...posted, mine: client === first }] : [] }) }));
      }
      return undefined;
    };
    const { unmount } = render(<ReviewPage />);
    // «Novità» opens once (round 2, nothing seen yet).
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Novità nella versione 2' })).getByRole('button', { name: 'Chiudi' }));
    fireEvent.click(screen.getByRole('button', { name: 'Nota su tutto il video' }));
    const ask = await screen.findByRole('dialog', { name: 'Come ti chiami?' });
    fireEvent.change(within(ask).getByRole('textbox', { name: 'Nome' }), { target: { value: 'Anna' } });
    fireEvent.click(within(ask).getByRole('button', { name: 'Continua' }));
    const form = await screen.findByRole('form', { name: 'Nota su tutto il video' });
    fireEvent.change(within(form).getByRole('textbox', { name: 'La tua nota' }), { target: { value: 'Più luce' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Aggiungi nota' }));
    await screen.findByText('Più luce');
    unmount();

    // The page opens again in the same visit: same key, so the note is still editable; no name asked, no «Novità».
    render(<ReviewPage />);
    const list = await screen.findByRole('list', { name: 'Note' });
    expect(within(list).getByText('Più luce')).toBeTruthy();
    expect(within(list).getByRole('button', { name: 'Modifica' })).toBeTruthy();
    expect(within(screen.getByRole('banner')).getByText('Anna')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    const keys = new Set(calls.map((c) => c.client));
    expect(keys.size).toBe(1);
    expect([...keys][0]).toMatch(KEY_RE);
    expect(localStorage.getItem('ms-review-client')).toBeNull();
  });

  it('a media that still fails after renewing says so instead of leaving a dead player', async () => {
    render(<ReviewPage />);
    await screen.findByRole('heading', { name: 'Lancio estivo' });
    for (let i = 0; i < 2; i++) {
      const before = gets();
      await act(async () => { fireEvent.error(video()); });
      await waitFor(() => expect(gets()).toBe(before + 1));
    }
    await act(async () => { fireEvent.error(video()); });
    // Final review B-M4: a message about the video, not the page.
    expect(await screen.findByText('Non riesco a caricare questo video. Riprova tra poco.')).toBeTruthy();
    expect(screen.queryByText('Non è stato possibile aprire la pagina. Controlla la connessione e riprova.')).toBeNull();
    expect(gets()).toBe(3);
  });
});
