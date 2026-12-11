// Server phase 5 (spec §2.13, §9): the creative's Client tab, behind the platform only. The group's review link (create it in
// the client's language, copy and open it, read-only, turn it off, regenerate it), Publish for the client, the rounds newest
// first with their status, and for the round opened its files: the client's notes as numbered markers on the video and as
// points on the frame, the team's replies under each note, and a Download per file. Read-only (a viewer, or someone else
// holds the creative's lock) hides every write control and keeps reading, playing and downloading.
import { lockScopeOf, reviewRoundTakesReplies, type CreativeDetail, type JobSummary, type Locale, type ReviewFile, type ReviewLinkView, type ReviewNoteView, type ReviewRoundView } from '@motion-studio/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api.ts';
import { saveBlob } from '../../download.ts';
import type { EventsState } from '../../eventsReducer.ts';
import { formatDate, TIME_OF_DAY, useLocale, useT } from '../../i18n.tsx';
import { useReadOnly } from '../../platform/role.tsx';
import { Button, Empty, Icon, Input, Modal, Pill, Segmented, Select, Spinner, Textarea, cx, toast } from '../../ui/index.ts';
import { createClock } from '../../ui/clock.ts';
import { message } from '../common.tsx';
import { PinLayer } from '../framePins.tsx';
import { FPS, Transport, timecode, type Speed } from '../Transport.tsx';
import { numberedNotes, pointMarks, publishActivity, publishJobsOf, reviewFileUrl, roundStatusText, roundTone, timeMarks, useClientReview, type ClientReview } from './clientReview.ts';
import { PublishForClient } from './PublishForClient.tsx';
import '../canvas.css';

export interface ClientTabProps {
  project: string;
  /** The creative on screen (a variant's slug in a group): the link is its group's (`lockScopeOf`), the publication its own. */
  creative: string;
  live: EventsState;
  detail: CreativeDetail;
  /** The version the publish dialog starts on when it has a ★ (else the newest). */
  starred: number | null;
  formatLabel(id: string): string;
  /** The link as the canvas reads it (for the tab's count); absent, the tab reads it itself. */
  review?: ClientReview;
}

export function ClientTab({ project, creative, live, detail, starred, formatLabel, review: given }: ClientTabProps) {
  const t = useT();
  const m = t.web.clientReview;
  const scope = lockScopeOf(creative);
  const tick = live.reviewTicks?.[`${project}/${scope}`] ?? 0;
  const own = useClientReview(project, scope, tick, given === undefined);
  const review = given ?? own;
  const readOnly = useReadOnly();
  const [publishing, setPublishing] = useState(false);
  const jobs = useMemo(() => Object.values(live.jobs), [live.jobs]);
  usePublishFailures(jobs, project, scope);

  if (review.view === undefined) {
    if (review.error) {
      return (
        <div className="ms-cr">
          <Empty icon="warn" title={m.loadFailed({ detail: review.error })}
            action={<Button variant="outline" onClick={review.reload}><Icon name="refresh" size={13} />{t.web.canvas.tryAgain}</Button>} />
        </div>
      );
    }
    return <div className="ms-cr ms-cr-state" aria-busy="true"><Spinner size={16} label={m.loading} /></div>;
  }
  if (review.view === null) return <div className="ms-cr"><NoLink project={project} scope={scope} readOnly={readOnly} onDone={review.set} /></div>;
  const view = review.view;
  const activity = publishActivity(jobs, project, scope);
  return (
    <div className="ms-cr">
      <LinkCard project={project} scope={scope} view={view} readOnly={readOnly} onDone={review.set} />
      {!readOnly && view.status !== 'disabled' ? (
        <Button variant="ink" className="ms-cr-publish" disabled={activity !== null} onClick={() => setPublishing(true)}>
          {activity ? <Spinner decorative size={13} /> : <Icon name="send" size={13} />}
          {activity ? (activity.pct !== null ? m.publishing({ pct: activity.pct }) : m.publishingWait) : m.publish}
        </Button>
      ) : null}
      <Rounds project={project} scope={scope} view={view} readOnly={readOnly} variants={Boolean(detail.variants)} formatLabel={formatLabel} onChanged={review.reload} />
      {publishing ? (
        <PublishForClient open onClose={() => setPublishing(false)} project={project} creative={creative} detail={detail} starred={starred}
          rounds={view.rounds.length} formatLabel={formatLabel}
          onNoLink={() => { setPublishing(false); review.set(null); review.reload(); }} />
      ) : null}
    </div>
  );
}

/** A publication of this group that this page saw running and that failed says why (a toast). */
function usePublishFailures(jobs: readonly JobSummary[], project: string, scope: string): void {
  const m = useT().web.clientReview;
  const watched = useRef(new Set<string>());
  useEffect(() => {
    for (const j of publishJobsOf(jobs, project, scope)) {
      if (j.state === 'queued' || j.state === 'running') { watched.current.add(j.id); continue; }
      if (!watched.current.delete(j.id)) continue;
      if (j.state === 'failed') toast.show(m.publishFailed({ detail: j.error ?? '' }));
    }
  }, [jobs, project, scope, m]);
}

function NoLink({ project, scope, readOnly, onDone }: { project: string; scope: string; readOnly: boolean; onDone(v: ReviewLinkView): void }) {
  const m = useT().web.clientReview;
  const page = useLocale();
  const [locale, setLocale] = useState<Locale>(page);
  const [busy, setBusy] = useState(false);
  const create = () => {
    setBusy(true);
    api.createReviewLink(project, scope, locale).then(onDone, (e: unknown) => toast.show(m.failed({ detail: message(e) }))).finally(() => setBusy(false));
  };
  return (
    <Empty icon="link" title={m.noLink} sub={m.noLinkBody} action={readOnly ? undefined : (
      <div className="ms-cr-create">
        <Segmented label={m.language} value={locale} onChange={setLocale} options={[{ value: 'it', label: m.langIt }, { value: 'en', label: m.langEn }]} />
        <Button variant="ink" loading={busy} onClick={create}><Icon name="link" size={13} />{m.create}</Button>
      </div>
    )} />
  );
}

function LinkCard({ project, scope, view, readOnly, onDone }: { project: string; scope: string; view: ReviewLinkView; readOnly: boolean; onDone(v: ReviewLinkView): void }) {
  const m = useT().web.clientReview;
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const run = (call: () => Promise<ReviewLinkView>, done?: string) => {
    setBusy(true);
    call().then((v) => { onDone(v); if (done) toast.show(done, { tone: 'ok' }); }, (e: unknown) => toast.show(m.failed({ detail: message(e) }))).finally(() => setBusy(false));
  };
  const copy = () => {
    Promise.resolve().then(() => navigator.clipboard.writeText(view.url))
      .then(() => toast.show(m.copied, { tone: 'ok' }), (e: unknown) => toast.show(m.failed({ detail: message(e) })));
  };
  const state = view.status === 'open' ? m.stateOpen : view.status === 'read-only' ? m.stateReadOnly : m.stateDisabled;
  return (
    <section className={cx('ms-card ms-cr-link', view.status === 'disabled' && 'ms-off')} aria-label={m.linkLabel}>
      <div className="ms-cr-url">
        <Input readOnly value={view.url} aria-label={m.linkLabel} onFocus={(e) => e.currentTarget.select()} />
        <Button size="sm" variant="outline" onClick={copy}><Icon name="copy" size={12} />{m.copy}</Button>
        <a className="ms-btn ms-outline ms-sm" href={view.url} target="_blank" rel="noopener noreferrer"><Icon name="external" size={12} />{m.open}</a>
      </div>
      <p className="ms-cr-state-line" role="status">{state}</p>
      {readOnly ? null : (
        <div className="ms-cr-actions">
          {view.status === 'open' ? <Button size="sm" variant="outline" disabled={busy} onClick={() => run(() => api.setReviewLinkStatus(project, scope, 'read-only'))}><Icon name="lock" size={12} />{m.readOnly}</Button> : null}
          {view.status === 'read-only' ? <Button size="sm" variant="outline" disabled={busy} onClick={() => run(() => api.setReviewLinkStatus(project, scope, 'open'))}><Icon name="unlock" size={12} />{m.reopen}</Button> : null}
          {view.status === 'disabled'
            ? <Button size="sm" variant="outline" disabled={busy} onClick={() => run(() => api.setReviewLinkStatus(project, scope, 'open'))}><Icon name="link" size={12} />{m.enable}</Button>
            : <Button size="sm" variant="outline" disabled={busy} onClick={() => run(() => api.setReviewLinkStatus(project, scope, 'disabled'))}><Icon name="eyeOff" size={12} />{m.disable}</Button>}
          <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirm(true)}><Icon name="refresh" size={12} />{m.regenerate}</Button>
        </div>
      )}
      <Modal open={confirm} onClose={() => setConfirm(false)} label={m.regenerateTitle} width={420}>
        <div className="ms-cr-confirm">
          <h2>{m.regenerateTitle}</h2>
          <p>{m.regenerateBody}</p>
          <div className="ms-cr-confirm-foot">
            <Button variant="outline" onClick={() => setConfirm(false)}>{m.cancel}</Button>
            <Button variant="ink" onClick={() => { setConfirm(false); run(() => api.regenerateReviewLink(project, scope), m.regenerated); }}>{m.regenerate}</Button>
          </div>
        </div>
      </Modal>
    </section>
  );
}

function Rounds({ project, scope, view, readOnly, variants, formatLabel, onChanged }: {
  project: string; scope: string; view: ReviewLinkView; readOnly: boolean; variants: boolean; formatLabel(id: string): string; onChanged(): void;
}) {
  const m = useT().web.clientReview;
  const locale = useLocale();
  const [openId, setOpenId] = useState<string | null>(null);
  const shown = view.rounds.find((r) => r.id === openId) ?? view.rounds[0] ?? null;
  const day = (ms: number) => formatDate(locale, new Date(ms).toISOString(), { day: 'numeric', month: 'long' });
  const variantOf = (slug: string) => {
    const i = slug.indexOf('~');
    if (i >= 0) return m.variant({ letter: slug.slice(i + 1).toUpperCase() });
    return variants ? m.variant({ letter: 'A' }) : null;
  };
  if (!view.rounds.length) return <p className="ms-cr-none">{m.noRounds}</p>;
  return (
    <section className="ms-cr-rounds" aria-label={m.rounds}>
      <h3 className="ms-cr-h">{m.rounds}</h3>
      <ul className="ms-cr-roundlist">
        {view.rounds.map((r, i) => {
          const variant = variantOf(r.creative);
          const on = shown?.id === r.id;
          return (
            <li key={r.id} className={cx('ms-cr-round', on && 'ms-on')}>
              <button type="button" className="ms-cr-roundhead" aria-expanded={on} onClick={() => setOpenId(r.id)}>
                <b>{m.round({ n: r.number, version: r.version })}{variant ? ` · ${variant}` : ''}</b>
                <Pill tone={roundTone(r, i === 0)}>{roundStatusText(r, i === 0, m, day)}</Pill>
              </button>
              {on ? <RoundDetail project={project} scope={scope} round={r} newestId={view.rounds[0]?.id ?? null} readOnly={readOnly} formatLabel={formatLabel} onChanged={onChanged} /> : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function fileName(f: ReviewFile, formatLabel: (id: string) => string): string {
  return f.locale ? `${formatLabel(f.format)} · ${f.locale}` : formatLabel(f.format);
}

function RoundDetail({ project, scope, round, newestId, readOnly, formatLabel, onChanged }: {
  project: string; scope: string; round: ReviewRoundView; newestId: string | null; readOnly: boolean; formatLabel(id: string): string; onChanged(): void;
}) {
  const m = useT().web.clientReview;
  // Final review B-I2: «Rispondi» only where the server takes it (the same rule); the newest open round is still being written.
  const canReply = reviewRoundTakesReplies(round, newestId);
  const [key, setKey] = useState(round.files[0]?.key ?? '');
  const file = round.files.find((f) => f.key === key) ?? round.files[0];
  const [open, setOpen] = useState<number | null>(null);
  /** A note picked in the list: every pick seeks to its moment, even the same note again (`nonce`). */
  const [pick, setPick] = useState<{ number: number; nonce: number } | null>(null);
  const notes = useMemo(() => (file ? numberedNotes(round, file) : []), [round, file]);
  const download = (f: ReviewFile) => {
    api.reviewFile(project, round.creative, round.id, f.name).then((b) => saveBlob(b, f.name), (e: unknown) => toast.show(m.downloadFailed({ detail: message(e) })));
  };
  return (
    <div className="ms-cr-detail">
      {round.changelog ? (
        <div className="ms-cr-changelog"><span className="ms-cr-k">{m.whatChanged}</span><p>{round.changelog}</p></div>
      ) : null}
      <ul className="ms-cr-files">
        {round.files.map((f) => (
          <li key={f.key}>
            <Icon name={f.kind === 'video' ? 'video' : 'image'} size={12} />
            <span className="ms-cr-fname">{fileName(f, formatLabel)}</span>
            <Button size="sm" variant="outline" aria-label={m.downloadFile({ name: f.name })} onClick={() => download(f)}><Icon name="download" size={12} />{m.download}</Button>
          </li>
        ))}
      </ul>
      {file ? (
        <>
          {round.files.length > 1 ? (
            <Select label={m.file} value={file.key} onChange={(k) => { setKey(k); setOpen(null); setPick(null); }} options={round.files.map((f) => ({ value: f.key, label: fileName(f, formatLabel) }))} />
          ) : null}
          <NotesPlayer key={`${round.id}/${file.key}`} url={reviewFileUrl(project, round, file)} file={file} notes={notes} open={open} onOpen={setOpen} seekTo={pick} />
          <h4 className="ms-cr-h">{m.notes}</h4>
          {!readOnly && !canReply && notes.length ? <p className="ms-cr-none">{m.stillWriting}</p> : null}
          {notes.length ? (
            <ol className="ms-cr-notes">
              {notes.map(({ note, number }) => (
                <NoteItem key={note.id} note={note} number={number} video={file.kind === 'video'} on={open === number} readOnly={readOnly} canReply={canReply}
                  onPick={() => { setOpen(number); setPick((p) => ({ number, nonce: (p?.nonce ?? 0) + 1 })); }} project={project} scope={scope} onChanged={onChanged} />
              ))}
            </ol>
          ) : <p className="ms-cr-none">{m.noNotes}</p>}
        </>
      ) : null}
    </div>
  );
}

/**
 * The round's file with the notes on it: a video under the shared transport (numbered markers at the notes' times; a marker
 * seeks there) with the points drawn on the frame near their time, or the image with its points.
 */
/** The tallest the round's picture gets in the panel (px): a 9:16 video stays whole beside the notes. */
const FRAME_HEIGHT = 320;

function NotesPlayer({ url, file, notes, open, onOpen, seekTo }: {
  url: string; file: ReviewFile; notes: ReturnType<typeof numberedNotes>; open: number | null; onOpen(n: number): void; seekTo: { number: number; nonce: number } | null;
}) {
  const video = file.kind === 'video';
  const marks = useMemo(() => timeMarks(notes, file), [notes, file]);
  const points = useMemo(() => pointMarks(notes, file), [notes, file]);
  const [clock] = useState(createClock);
  const media = useRef<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  const [metaDuration, setMetaDuration] = useState<number | null>(null);
  const [loop, setLoop] = useState(false);
  const [speed, setSpeed] = useState<Speed>('1');
  const duration = metaDuration ?? file.durationSec ?? 0;
  const seek = useCallback((to: number) => {
    const next = Math.max(0, duration ? Math.min(duration, to) : to);
    const v = media.current;
    if (v) { try { v.currentTime = next; } catch { /* not loaded yet: the clock still moves */ } }
    clock.set(next, true);
  }, [clock, duration]);
  const pause = useCallback(() => { media.current?.pause(); setPlaying(false); }, []);
  const play = () => {
    const v = media.current;
    if (!v || failed) return;
    setPlaying(true);
    const r = v.play() as Promise<void> | undefined;
    if (r && typeof r.catch === 'function') r.catch(() => setPlaying(false));
  };
  // A note picked in the list shows its moment.
  useEffect(() => {
    if (seekTo === null || !video) return;
    const t = notes.find((n) => n.number === seekTo.number)?.note.t;
    if (t !== null && t !== undefined) { pause(); seek(t); }
  }, [seekTo]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (media.current) { media.current.playbackRate = Number(speed); } }, [speed]);
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    const tick = () => { if (media.current) clock.set(media.current.currentTime, false); raf = requestAnimationFrame(tick); };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, clock]);
  return (
    <div className="ms-cr-player">
      <div className="ms-cr-frame" style={{ aspectRatio: `${file.width} / ${file.height}`, width: `min(100%, ${Math.round((FRAME_HEIGHT * file.width) / Math.max(1, file.height))}px)` }}>
        {video ? (
          <video ref={media} src={url} preload="metadata" playsInline loop={loop} aria-label={file.name}
            onTimeUpdate={(e) => clock.set(e.currentTarget.currentTime, true)}
            onLoadedMetadata={(e) => { const d = e.currentTarget.duration; if (Number.isFinite(d) && d > 0) setMetaDuration(d); }}
            onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} onError={() => { setFailed(true); setPlaying(false); }}
            onClick={() => (playing ? pause() : play())} />
        ) : <img src={url} alt={file.name} draggable={false} />}
        <PinLayer clock={clock} video={video} marks={points} open={open === null ? null : open - 1} onOpen={onOpen} />
      </div>
      {video ? (
        <Transport clock={clock} duration={duration} playing={playing} disabled={failed} marks={marks} hint=""
          onToggle={() => (playing ? pause() : play())} onStep={(dir) => { pause(); seek(Math.round((clock.get().time + dir / FPS) * FPS) / FPS); }}
          onSeek={seek} onPause={pause} onResume={play} loop={loop} onLoop={setLoop} speed={speed} onSpeed={setSpeed} />
      ) : null}
    </div>
  );
}

function NoteItem({ note, number, video, on, readOnly, canReply, onPick, project, scope, onChanged }: {
  note: ReviewNoteView; number: number; video: boolean; on: boolean; readOnly: boolean; canReply: boolean; onPick(): void; project: string; scope: string; onChanged(): void;
}) {
  const m = useT().web.clientReview;
  const locale = useLocale();
  const [answering, setAnswering] = useState(false);
  const [kind, setKind] = useState<'resolved' | 'answered'>('answered');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const when = (ms: number) => formatDate(locale, new Date(ms).toISOString(), { day: 'numeric', month: 'short', ...TIME_OF_DAY });
  const status = note.status === 'resolved' ? m.noteResolved : note.status === 'answered' ? m.noteAnswered : m.noteOpen;
  const send = () => {
    setBusy(true);
    api.replyToReviewNote(project, scope, note.id, { status: kind, text: text.trim() })
      .then(() => { setAnswering(false); setText(''); onChanged(); }, (e: unknown) => toast.show(m.failed({ detail: message(e) })))
      .finally(() => setBusy(false));
  };
  return (
    <li className={cx('ms-cr-note', on && 'ms-on')}>
      <button type="button" className="ms-cr-notehead" onClick={onPick}>
        <span className="ms-cr-num" aria-label={m.noteNumber({ n: number })}>{number}</span>
        <span className="ms-cr-when">{note.t !== null ? timecode(note.t) : video ? m.wholeVideo : ''}</span>
        <span className="ms-cr-author">{note.author}</span>
        <Pill tone={note.status === 'open' ? 'warn' : 'ok'}>{status}</Pill>
      </button>
      <p className="ms-cr-text">{note.text}</p>
      {note.replies.length ? (
        <ul className="ms-cr-replies">
          {note.replies.map((r) => (
            <li key={r.id}>
              <span className="ms-cr-by">{m.replyBy({ name: r.author, when: when(r.at) })}</span>
              <p>{r.text}</p>
            </li>
          ))}
        </ul>
      ) : null}
      {readOnly || !canReply ? null : answering ? (
        <div className="ms-cr-answer">
          <Segmented label={m.answerKind} value={kind} onChange={setKind} options={[{ value: 'resolved', label: m.resolved }, { value: 'answered', label: m.answered }]} />
          <Textarea aria-label={m.answerText} value={text} maxLength={5000} rows={2} onChange={(e) => setText(e.target.value)} />
          <div className="ms-cr-confirm-foot">
            <Button size="sm" variant="outline" onClick={() => setAnswering(false)}>{m.cancel}</Button>
            <Button size="sm" variant="ink" loading={busy} disabled={!text.trim()} onClick={send}>{m.send}</Button>
          </div>
        </div>
      ) : (
        <Button size="sm" variant="outline" className="ms-cr-reply" onClick={() => setAnswering(true)}><Icon name="comment" size={12} />{m.answer}</Button>
      )}
    </li>
  );
}
