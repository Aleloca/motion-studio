/**
 * Server phase 5, Task 6 (spec §2.13): the page a client opens from a review link (`/r/<token>`). No account, no shell, no
 * session and no socket: a small `fetch` wrapper on the public review API, with this browser's client key. The client
 * watches the newest round, leaves notes on a time and a point of the picture (in note mode, so the frame never hides the
 * player's own controls), edits or deletes only their own, and
 * approves or asks for changes. A round newer than the one this browser last showed opens «Novità» once, with the
 * previous round's notes and the team's replies (ruling T4-C: replies only on rounds older than the newest). Signed media
 * URLs expire after 6 h: a media error reads the state again and resumes at the same time, keeping the note being written.
 * Everything is in the link's language, never the browser's (which is used only before the state arrives, and on a 404).
 */
import {
  messages, orderReviewNotes, resolveLocale, type Locale, type Messages, type ReviewPublicFile, type ReviewPublicNote, type ReviewPublicRound,
  type ReviewPublicState,
} from '@motion-studio/shared';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { clientKey, NAME_KEY, NAME_MAX, seenKey, seenRound, storedName, writeStored } from './clientKey.ts';
import './review.css';

type Copy = Messages['review']['page'];
const TEXT_MAX = 5000;
/** Media renewals in a row without the media loading: past this a broken file stops asking the server again. */
const MAX_RENEWALS = 2;
/**
 * The player's height: the window less the header, the timeline marks, the note button with its hint and the decision bar
 * (about 320px), so the note button stays in view on a laptop screen without scrolling; never below 240px.
 */
const STAGE_HEIGHT = 'max(240px, 100vh - 320px)';

// ---- the public API ----

class ReviewApiError extends Error {
  constructor(readonly status: number, readonly code: string | null) { super(code ?? `HTTP ${status}`); }
}

function tokenOfPath(): string | null {
  const m = /^\/r\/([A-Za-z0-9_-]+)\/?$/.exec(location.pathname);
  return m ? m[1]! : null;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'x-review-client': clientKey() };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, {
    method, headers, cache: 'no-store', credentials: 'omit', body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    let code: string | null = null;
    try { code = ((await res.json()) as { code?: unknown }).code as string ?? null; } catch { /* not JSON */ }
    throw new ReviewApiError(res.status, typeof code === 'string' ? code : null);
  }
  return await res.json() as T;
}

// ---- small helpers ----

/** `00:04.50`: minutes, seconds, hundredths (the app's timecode). */
export function timecode(s: number): string {
  const cs = Math.floor(Math.round(Math.max(0, s) * 1000) / 10 + 1e-6);
  const mm = Math.floor(cs / 6000);
  const ss = Math.floor((cs % 6000) / 100);
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
}
const round3 = (v: number) => Math.round(v * 1000) / 1000;
const clamp01 = (v: number) => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0.5));

function formatLabel(t: Messages, f: ReviewPublicFile): string {
  return (t.formats as Record<string, string>)[f.format] ?? `${f.width}×${f.height}`;
}
function languageLabel(locale: Locale, code: string | null, copy: Copy): string {
  if (!code) return copy.noLanguage;
  try { return new Intl.DisplayNames([locale], { type: 'language' }).of(code) ?? code; } catch { return code; }
}

type Load = { kind: 'loading' } | { kind: 'gone' } | { kind: 'failed' } | { kind: 'ready'; data: ReviewPublicState };
interface Draft { file: string; t: number | null; x: number | null; y: number | null; text: string }

// ---- the page ----

export function ReviewPage() {
  const token = useMemo(tokenOfPath, []);
  const [load, setLoad] = useState<Load>(token ? { kind: 'loading' } : { kind: 'gone' });
  /** The media URL each file shows (`<round>/<file>`): a read keeps it, so a write does not restart the video. */
  const urls = useRef(new Map<string, string>());

  const read = useCallback(async (renew = false): Promise<void> => {
    if (!token) return;
    try {
      const data = await call<ReviewPublicState>('GET', `/api/review/${token}`);
      const keep = (r: ReviewPublicRound | null): ReviewPublicRound | null => r && {
        ...r,
        files: r.files.map((f) => {
          const k = `${r.id}/${f.key}`;
          const old = urls.current.get(k);
          if (old && !renew) return { ...f, url: old };
          urls.current.set(k, f.url);
          return f;
        }),
      };
      setLoad({ kind: 'ready', data: { ...data, round: keep(data.round), previous: keep(data.previous) } });
    } catch (e) {
      setLoad(e instanceof ReviewApiError && e.status === 404 ? { kind: 'gone' } : (prev) => (prev.kind === 'ready' ? prev : { kind: 'failed' }));
    }
  }, [token]);

  useEffect(() => { void read(); }, [read]);

  const locale: Locale = load.kind === 'ready'
    ? load.data.link.locale
    : resolveLocale('system', typeof navigator === 'undefined' ? [] : navigator.languages);
  const t = messages(locale);
  const copy = t.review.page;
  useEffect(() => { document.documentElement.lang = locale; }, [locale]);
  useEffect(() => {
    if (load.kind === 'ready') document.title = `${load.data.creative.title} · ${load.data.project.name}`;
  }, [load]);

  if (load.kind === 'gone') return <main className="ms-rv ms-rv-gone"><h1>{copy.notFound}</h1></main>;
  if (load.kind === 'loading') return <main className="ms-rv ms-rv-center"><p role="status">{copy.loading}</p></main>;
  if (load.kind === 'failed') {
    return (
      <main className="ms-rv ms-rv-center">
        <p role="alert">{copy.loadFailed}</p>
        <button type="button" className="ms-rv-btn" onClick={() => { setLoad({ kind: 'loading' }); void read(); }}>{copy.retry}</button>
      </main>
    );
  }
  return (
    <Review
      key={load.data.link.id} token={token!} data={load.data} t={t} locale={locale}
      read={read} gone={() => setLoad({ kind: 'gone' })}
      patchRound={(fn) => setLoad((prev) => (prev.kind === 'ready' && prev.data.round
        ? { kind: 'ready', data: { ...prev.data, round: fn(prev.data.round) } } : prev))}
    />
  );
}

function Review({ token, data, t, locale, read, gone, patchRound }: {
  token: string; data: ReviewPublicState; t: Messages; locale: Locale;
  read(renew?: boolean): Promise<void>; gone(): void; patchRound(fn: (r: ReviewPublicRound) => ReviewPublicRound): void;
}) {
  const copy = t.review.page;
  const api = `/api/review/${token}`;
  const { round, link } = data;
  const writable = link.status === 'open' && round?.status === 'open';

  const [name, setName] = useState<string | null>(storedName);
  const [askName, setAskName] = useState<{ then: (() => void) | null } | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [decision, setDecision] = useState<'approved' | 'changes' | null>(null);
  const [news, setNews] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // «Novità»: once per round, when this browser last showed an older one.
  useEffect(() => {
    if (!round) return;
    if (round.number > seenRound(link.id)) {
      if (data.previous) setNews(true);
      writeStored(seenKey(link.id), String(round.number));
    }
  }, [link.id, round, data.previous]);

  // ---- the file shown ----
  const [format, setFormat] = useState<string | null>(null);
  const [language, setLanguage] = useState<string | null>(null);
  const files = round?.files ?? [];
  const formats = [...new Map(files.map((f) => [f.format, f])).values()];
  const fmt = formats.some((f) => f.format === format) ? format! : formats[0]?.format;
  const ofFormat = files.filter((f) => f.format === fmt);
  const languages = [...new Set(ofFormat.map((f) => f.locale ?? ''))];
  const lang = language !== null && languages.includes(language) ? language : languages.includes(link.locale) ? link.locale : languages[0];
  const file = ofFormat.find((f) => (f.locale ?? '') === lang) ?? ofFormat[0] ?? null;
  const hasLanguages = files.some((f) => f.locale);

  // ---- the player ----
  const media = useRef<HTMLVideoElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [paused, setPaused] = useState(true);
  const [time, setTime] = useState(0);
  const [active, setActive] = useState<string | null>(null);
  const lastTime = useRef(0);
  const playingRef = useRef(false);
  const restore = useRef<{ time: number; play: boolean } | null>(null);
  const renewals = useRef(0);
  const isVideo = file?.kind === 'video';
  /**
   * Final review B-C1: note mode. Only then does the layer that takes a point lie over the frame; otherwise the video (and a
   * phone's native play button in its centre) gets every click and tap. Entered with «Lascia una nota su questo momento»
   * (the video pauses), left by placing the point, «Annulla», Esc, or playing again.
   */
  const [noting, setNoting] = useState(false);

  // A layout effect: the reset lands with the new file's commit, before its media element can fire anything. A passive
  // effect could run after the media's first error (under load) and wipe the renewal it had just counted.
  useLayoutEffect(() => {
    setPaused(true); setTime(0); setActive(null); setNoting(false);
    lastTime.current = 0; playingRef.current = false; restore.current = null; renewals.current = 0;
  }, [file?.key, round?.id]);
  useEffect(() => {
    if (!noting) return;
    const esc = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') setNoting(false); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [noting]);

  const at = (v: HTMLVideoElement) => { lastTime.current = v.currentTime; setTime(v.currentTime); };
  const renew = () => {
    // The media still does not load after renewing it: say so rather than leave a dead player.
    if (renewals.current >= MAX_RENEWALS) { setNotice(isVideo ? copy.mediaFailedVideo : copy.mediaFailedImage); return; }
    renewals.current += 1;
    const v = media.current;
    if (v) restore.current = { time: v.currentTime > 0 ? v.currentTime : lastTime.current, play: playingRef.current };
    void read(true);
  };
  const loaded = () => {
    if (renewals.current >= MAX_RENEWALS) setNotice(null);
    renewals.current = 0;
    const v = media.current;
    const r = restore.current;
    if (!v || !r) return;
    restore.current = null;
    v.currentTime = r.time;
    at(v);
    if (r.play) void Promise.resolve(v.play()).catch(() => undefined);
  };
  const seek = (n: ReviewPublicNote) => {
    setActive(n.id);
    const v = media.current;
    if (!v || n.t === null) return;
    v.pause();
    v.currentTime = n.t;
    at(v);
  };

  // ---- writes ----
  const fail = async (e: unknown, keepDraft: boolean) => {
    if (e instanceof ReviewApiError) {
      if (e.status === 404) { gone(); return; }
      if (e.code === 'review-round-closed') {
        // A newer version came out: read it (its «Novità» opens) and keep the unsent note for it.
        await read();
        setEditing(null); setDecision(null);
        if (keepDraft) setNotice(copy.noteKept);
        return;
      }
      if (e.code === 'review-read-only') { await read(); setDraft(null); setEditing(null); setDecision(null); return; }
      if (e.status === 429) { setNotice(copy.tooMany); return; }
    }
    setNotice(copy.failed);
  };
  const withName = (then: () => void) => { if (name) then(); else setAskName({ then }); };

  const openDraft = (point: { t: number | null; x: number | null; y: number | null }) => {
    if (!file) return;
    withName(() => setDraft((d) => ({ file: file.key, ...point, text: d?.text ?? '' })));
  };
  /** Note mode on: the video stops where it is, the frame takes the next click or tap. The name is asked first. */
  const startNoting = () => withName(() => {
    const v = media.current;
    if (v) { v.pause(); at(v); }
    setNoting(true);
  });
  const place = (e: MouseEvent<HTMLButtonElement>) => {
    setNoting(false);
    const box = stage.current?.getBoundingClientRect();
    // A keyboard press has no pointer position: the centre of the picture.
    const keyboard = (e.detail === 0 && e.clientX === 0 && e.clientY === 0) || !box || box.width === 0 || box.height === 0;
    const x = keyboard ? 0.5 : clamp01((e.clientX - box.left) / box.width);
    const y = keyboard ? 0.5 : clamp01((e.clientY - box.top) / box.height);
    const v = media.current;
    const tt = isVideo && v ? round3(v.currentTime) : null;
    if (v) at(v);
    openDraft({ t: tt, x: Math.round(x * 10_000) / 10_000, y: Math.round(y * 10_000) / 10_000 });
  };

  const addNote = async () => {
    if (!round || !draft || !name) return;
    const text = draft.text.trim();
    if (!text) return;
    const target = round.files.some((f) => f.key === draft.file) ? draft.file : file?.key;
    if (!target) return;
    setBusy(true); setNotice(null);
    try {
      const note = await call<ReviewPublicNote>('POST', `${api}/notes`, {
        round: round.id, file: target, t: draft.t, x: draft.x, y: draft.y, text, author: name,
      });
      patchRound((r) => ({ ...r, notes: [...r.notes, note] }));
      setDraft(null);
    } catch (e) { await fail(e, true); } finally { setBusy(false); }
  };
  const saveEdit = async () => {
    if (!editing) return;
    const text = editing.text.trim();
    if (!text) return;
    setBusy(true); setNotice(null);
    try {
      const note = await call<ReviewPublicNote>('PATCH', `${api}/notes/${encodeURIComponent(editing.id)}`, { text });
      patchRound((r) => ({ ...r, notes: r.notes.map((n) => (n.id === note.id ? { ...n, ...note, mine: true } : n)) }));
      setEditing(null);
    } catch (e) { await fail(e, false); } finally { setBusy(false); }
  };
  const remove = async (id: string) => {
    setBusy(true); setNotice(null);
    try {
      await call('DELETE', `${api}/notes/${encodeURIComponent(id)}`);
      patchRound((r) => ({ ...r, notes: r.notes.filter((n) => n.id !== id) }));
      if (editing?.id === id) setEditing(null);
    } catch (e) { await fail(e, false); } finally { setBusy(false); }
  };
  const send = async (message: string) => {
    if (!round || !decision || !name) return;
    setBusy(true); setNotice(null);
    try {
      await call('POST', `${api}/send`, { round: round.id, decision, message: message.trim(), author: name });
      setDecision(null);
      setDraft(null);
      await read();
    } catch (e) { await fail(e, false); } finally { setBusy(false); }
  };

  // ---- view ----
  // Final review B-I1: the shared order, so «Nota 2» is the same note here and in the team's Cliente tab.
  const notes = round && file ? orderReviewNotes(round.notes.filter((n) => n.file === file.key), round.files) : [];
  const numberOf = new Map(notes.map((n, i) => [n.id, i + 1]));
  const near = (n: ReviewPublicNote) => n.t !== null && Math.abs(n.t - time) < 0.05;
  const pins = notes.filter((n) => n.x !== null && n.y !== null && (!isVideo || n.id === active || (paused && near(n))));
  const duration = file?.durationSec ?? media.current?.duration ?? 0;
  const wholeLabel = isVideo ? copy.wholeVideo : copy.wholeImage;
  const where = (n: { t: number | null; x: number | null }) =>
    n.t !== null ? timecode(n.t) : n.x !== null ? copy.onPoint : isVideo ? copy.onWhole : copy.onWholeImage;
  const draftLabel = draft ? (draft.t !== null ? copy.noteAt({ time: timecode(draft.t) }) : draft.x !== null ? copy.onPoint : wholeLabel) : '';

  return (
    <div className="ms-rv">
      <header className="ms-rv-head">
        <div className="ms-rv-titles">
          <p className="ms-rv-project">{data.project.name}</p>
          <h1>{data.creative.title}</h1>
          {round && <p className="ms-rv-version">{copy.version({ n: round.number })}</p>}
        </div>
        <div className="ms-rv-pickers">
          {formats.length > 0 && (
            <label className="ms-rv-pick">
              <span>{copy.format}</span>
              <select value={fmt} onChange={(e) => setFormat(e.target.value)}>
                {formats.map((f) => <option key={f.format} value={f.format}>{formatLabel(t, f)}</option>)}
              </select>
            </label>
          )}
          {hasLanguages && (
            <label className="ms-rv-pick">
              <span>{copy.language}</span>
              <select value={lang} onChange={(e) => setLanguage(e.target.value)}>
                {languages.map((l) => <option key={l} value={l}>{languageLabel(locale, l || null, copy)}</option>)}
              </select>
            </label>
          )}
          {name && (
            <div className="ms-rv-who">
              <span>{name}</span>
              <button type="button" className="ms-rv-link" onClick={() => setAskName({ then: null })}>{copy.changeName}</button>
            </div>
          )}
        </div>
      </header>

      {!round || !file ? (
        <main className="ms-rv-main"><p className="ms-rv-empty">{copy.nothingYet}</p></main>
      ) : (
        <main className="ms-rv-main">
          <section className="ms-rv-player">
            <div ref={stage} className="ms-rv-stage" style={{ aspectRatio: `${file.width} / ${file.height}`, width: `min(100%, calc(${STAGE_HEIGHT} * ${file.width} / ${file.height}))` }}>
              {isVideo ? (
                <video
                  key={file.key} ref={media} src={file.url} controls playsInline preload="metadata"
                  onPlay={() => { playingRef.current = true; setPaused(false); setNoting(false); }}
                  onPause={(e) => { playingRef.current = false; setPaused(true); at(e.currentTarget); }}
                  onSeeked={(e) => at(e.currentTarget)}
                  onTimeUpdate={(e) => at(e.currentTarget)}
                  onLoadedMetadata={loaded}
                  onError={renew}
                />
              ) : (
                <img key={file.key} src={file.url} alt={data.creative.title} onLoad={loaded} onError={renew} />
              )}
              {pins.map((n) => (
                <span key={n.id} className="ms-rv-pin" aria-hidden="true" style={{ left: `${n.x! * 100}%`, top: `${n.y! * 100}%` }}>
                  {numberOf.get(n.id)}
                </span>
              ))}
              {draft && draft.x !== null && draft.y !== null && draft.file === file.key && (
                <span className="ms-rv-pin ms-rv-pin-new" aria-hidden="true" style={{ left: `${draft.x * 100}%`, top: `${draft.y * 100}%` }}>+</span>
              )}
              {writable && noting && (
                <button type="button" className={isVideo ? 'ms-rv-place ms-rv-place-video' : 'ms-rv-place'} aria-label={copy.placePoint} onClick={place} />
              )}
            </div>
            {isVideo && duration > 0 && notes.some((n) => n.t !== null) && (
              <div className="ms-rv-marks">
                {notes.filter((n) => n.t !== null).map((n) => (
                  <button
                    key={n.id} type="button" className={n.id === active ? 'ms-rv-mark is-on' : 'ms-rv-mark'}
                    style={{ left: `${Math.min(100, (n.t! / duration) * 100)}%` }}
                    aria-label={`${copy.pin({ n: numberOf.get(n.id)! })} · ${timecode(n.t!)}`}
                    onClick={() => seek(n)}
                  >{numberOf.get(n.id)}</button>
                ))}
              </div>
            )}
            {link.status === 'read-only' && <p className="ms-rv-line">{copy.readOnly}</p>}
            {writable && (noting ? (
              <div className="ms-rv-noting" role="status">
                <span>{copy.notingHint}</span>
                <button type="button" className="ms-rv-link" onClick={() => setNoting(false)}>{copy.cancel}</button>
              </div>
            ) : (
              <>
                <button type="button" className="ms-rv-btn ms-rv-primary" onClick={startNoting}>{isVideo ? copy.noteHere : copy.noteHereImage}</button>
                <p className="ms-rv-hint">{isVideo ? copy.hintVideo : copy.hintImage}</p>
              </>
            ))}
          </section>

          <aside className="ms-rv-side">
            {writable && !draft && (
              <button type="button" className="ms-rv-btn" onClick={() => openDraft({ t: null, x: null, y: null })}>{wholeLabel}</button>
            )}
            {writable && draft && (
              <NoteForm
                label={draftLabel} copy={copy} text={draft.text} busy={busy} submit={copy.addNote}
                onText={(text) => setDraft((d) => d && { ...d, text })}
                onSubmit={() => void addNote()} onCancel={() => { setDraft(null); setNotice(null); }}
              />
            )}
            {notice && <p className="ms-rv-notice" role="alert">{notice}</p>}
            <h2 className="ms-rv-h2">{copy.notes}</h2>
            {notes.length === 0 ? <p className="ms-rv-muted">{copy.noNotes}</p> : (
              <ul className="ms-rv-notes" aria-label={copy.notes}>
                {notes.map((n) => (
                  <li key={n.id} className={n.id === active ? 'ms-rv-note is-on' : 'ms-rv-note'}>
                    <button type="button" className="ms-rv-notehead" onClick={() => seek(n)}>
                      <span className="ms-rv-num">{numberOf.get(n.id)}</span>
                      <span className="ms-rv-when">{where(n)}</span>
                      <span className="ms-rv-author">{n.author}</span>
                    </button>
                    {editing?.id === n.id ? (
                      <NoteForm
                        copy={copy} text={editing.text} busy={busy} submit={copy.save}
                        onText={(text) => setEditing({ id: n.id, text })}
                        onSubmit={() => void saveEdit()} onCancel={() => setEditing(null)}
                      />
                    ) : (
                      <>
                        <p className="ms-rv-notetext">{n.text}</p>
                        {writable && n.mine && (
                          <div className="ms-rv-row">
                            <button type="button" className="ms-rv-link" disabled={busy} onClick={() => setEditing({ id: n.id, text: n.text })}>{copy.edit}</button>
                            <button type="button" className="ms-rv-link" disabled={busy} onClick={() => void remove(n.id)}>{copy.remove}</button>
                          </div>
                        )}
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </aside>
        </main>
      )}

      {round && (
        <footer className="ms-rv-foot">
          {round.status !== 'open' ? <p className="ms-rv-line" role="status">{round.decision === 'approved' ? copy.sentApproved : copy.sent}</p> : writable && (
            <div className="ms-rv-row">
              <button type="button" className="ms-rv-btn" disabled={busy} onClick={() => withName(() => setDecision('changes'))}>{copy.askChanges}</button>
              <button type="button" className="ms-rv-btn ms-rv-primary" disabled={busy} onClick={() => withName(() => setDecision('approved'))}>{copy.approve}</button>
            </div>
          )}
        </footer>
      )}

      {askName && (
        <NameDialog
          copy={copy} initial={name ?? ''}
          onCancel={() => setAskName(null)}
          onSave={(v) => { writeStored(NAME_KEY, v); setName(v); const then = askName.then; setAskName(null); then?.(); }}
        />
      )}
      {decision && (
        <DecisionDialog copy={copy} decision={decision} busy={busy} onCancel={() => setDecision(null)} onSend={(m) => void send(m)} />
      )}
      {news && round && (
        <NewsDialog copy={copy} round={round} previous={data.previous} where={where} onClose={() => setNews(false)} />
      )}
    </div>
  );
}

// ---- forms and dialogs ----

function useFocus<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  return ref;
}

function NoteForm({ label, copy, text, busy, submit, onText, onSubmit, onCancel }: {
  label?: string; copy: Copy; text: string; busy: boolean; submit: string;
  onText(text: string): void; onSubmit(): void; onCancel(): void;
}) {
  const field = useFocus<HTMLTextAreaElement>();
  const go = (e: FormEvent) => { e.preventDefault(); onSubmit(); };
  return (
    <form className="ms-rv-form" aria-label={label} onSubmit={go}>
      {label && <p className="ms-rv-formhead">{label}</p>}
      <textarea
        ref={field} aria-label={copy.yourNote} placeholder={copy.notePlaceholder} value={text} maxLength={TEXT_MAX} rows={3}
        onChange={(e) => onText(e.target.value)}
      />
      <div className="ms-rv-row">
        <button type="button" className="ms-rv-link" onClick={onCancel}>{copy.cancel}</button>
        <button type="submit" className="ms-rv-btn ms-rv-primary" disabled={busy || !text.trim()}>{submit}</button>
      </div>
    </form>
  );
}

let dialogIds = 0;
function Dialog({ title, onClose, children }: { title: string; onClose(): void; children: ReactNode }) {
  const [id] = useState(() => `ms-rv-dialog-${++dialogIds}`);
  const keys = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
  return (
    <div className="ms-rv-scrim">
      <div className="ms-rv-dialog" role="dialog" aria-modal="true" aria-labelledby={id} onKeyDown={keys}>
        <h2 id={id}>{title}</h2>
        {children}
      </div>
    </div>
  );
}

function NameDialog({ copy, initial, onSave, onCancel }: { copy: Copy; initial: string; onSave(v: string): void; onCancel(): void }) {
  const [value, setValue] = useState(initial);
  const field = useFocus<HTMLInputElement>();
  const v = value.trim();
  const ok = v.length >= 1 && v.length <= NAME_MAX;
  return (
    <Dialog title={copy.nameTitle} onClose={onCancel}>
      <form onSubmit={(e) => { e.preventDefault(); if (ok) onSave(v); }}>
        <p className="ms-rv-muted">{copy.nameHint}</p>
        <label className="ms-rv-field">
          <span>{copy.name}</span>
          <input ref={field} value={value} maxLength={NAME_MAX} autoComplete="name" onChange={(e) => setValue(e.target.value)} />
        </label>
        <div className="ms-rv-row">
          <button type="button" className="ms-rv-link" onClick={onCancel}>{copy.cancel}</button>
          <button type="submit" className="ms-rv-btn ms-rv-primary" disabled={!ok}>{copy.nameContinue}</button>
        </div>
      </form>
    </Dialog>
  );
}

function DecisionDialog({ copy, decision, busy, onSend, onCancel }: {
  copy: Copy; decision: 'approved' | 'changes'; busy: boolean; onSend(message: string): void; onCancel(): void;
}) {
  const [message, setMessage] = useState('');
  const field = useFocus<HTMLTextAreaElement>();
  const approve = decision === 'approved';
  return (
    <Dialog title={approve ? copy.approveTitle : copy.changesTitle} onClose={onCancel}>
      <form onSubmit={(e) => { e.preventDefault(); onSend(message); }}>
        <p className="ms-rv-muted">{approve ? copy.approveDetail : copy.changesDetail}</p>
        <label className="ms-rv-field">
          <span>{copy.message}</span>
          <textarea ref={field} value={message} maxLength={TEXT_MAX} rows={4} onChange={(e) => setMessage(e.target.value)} />
        </label>
        <div className="ms-rv-row">
          <button type="button" className="ms-rv-link" onClick={onCancel}>{copy.cancel}</button>
          <button type="submit" className="ms-rv-btn ms-rv-primary" disabled={busy}>{approve ? copy.approve : copy.send}</button>
        </div>
      </form>
    </Dialog>
  );
}

function NewsDialog({ copy, round, previous, where, onClose }: {
  copy: Copy; round: ReviewPublicRound; previous: ReviewPublicRound | null;
  where(n: { t: number | null; x: number | null }): string; onClose(): void;
}) {
  const close = useFocus<HTMLButtonElement>();
  const notes = previous ? orderReviewNotes(previous.notes, previous.files) : [];
  return (
    <Dialog title={copy.newsTitle({ n: round.number })} onClose={onClose}>
      <div className="ms-rv-news">
        {round.changelog.trim() && (
          <section>
            <h3>{copy.newsChanges}</h3>
            <p className="ms-rv-changelog">{round.changelog}</p>
          </section>
        )}
        {notes.length > 0 && (
          <section>
            <h3>{copy.newsNotes}</h3>
            <ul className="ms-rv-notes">
              {notes.map((n) => (
                <li key={n.id} className="ms-rv-note">
                  <p className="ms-rv-notehead ms-rv-static">
                    <span className="ms-rv-when">{where(n)}</span>
                    <span className="ms-rv-author">{n.author}</span>
                  </p>
                  <p className="ms-rv-notetext">{n.text}</p>
                  {n.replies.map((r) => (
                    <div key={r.id} className="ms-rv-reply">
                      <span className={r.status === 'resolved' ? 'ms-rv-tag is-ok' : 'ms-rv-tag'}>{r.status === 'resolved' ? copy.resolved : copy.answered}</span>
                      <span className="ms-rv-author">{r.author}</span>
                      <p>{r.text}</p>
                    </div>
                  ))}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <div className="ms-rv-row">
        <button ref={close} type="button" className="ms-rv-btn ms-rv-primary" onClick={onClose}>{copy.close}</button>
      </div>
    </Dialog>
  );
}
