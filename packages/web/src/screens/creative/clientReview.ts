// Server phase 5 (spec §2.13, §9): the model of the creative's Client tab: its review link read from the platform (and read
// again on every `review` message of the group), the status line of a round, the notes as markers on a file, the publish
// job's progress, and the choices of the publish dialog. Pure functions and one hook, no markup.
import { orderReviewNotes, renderJobsPct, type JobSummary, type Messages, type Pin, type ReviewFile, type ReviewLinkView, type ReviewNoteView, type ReviewRoundView, type VersionEntry } from '@motion-studio/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api.ts';
import { message } from '../../errors.ts';
import type { Mark } from '../Transport.tsx';

/** The most files a round takes (the server's limit, spec §2.13). */
export const REVIEW_MAX_FILES = 20;

export interface ClientReview {
  /** undefined: not read yet; null: the group has no link. */
  view: ReviewLinkView | null | undefined;
  error: string | null;
  reload(): void;
  /** A team write answered the new view: shown at once (the `review` message reads it again anyway). */
  set(view: ReviewLinkView | null): void;
}

/**
 * The review link of the group `scope` of `project`, read when `enabled` (ClientTab: when no parent read it) and again whenever
 * `tick` changes (`EventsState.reviewTicks['<project>/<scope>']`). A failed read keeps what was shown.
 */
export function useClientReview(project: string, scope: string, tick: number, enabled: boolean): ClientReview {
  const [view, setView] = useState<ReviewLinkView | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const seq = useRef(0);
  useEffect(() => {
    if (!enabled) return;
    const mine = ++seq.current;
    Promise.resolve().then(() => api.reviewLink(project, scope))
      .then((v) => { if (mine === seq.current) { setView(v); setError(null); } })
      .catch((e: unknown) => { if (mine === seq.current) setError(message(e)); });
  }, [project, scope, tick, nonce, enabled]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const set = useCallback((v: ReviewLinkView | null) => { seq.current += 1; setView(v); setError(null); }, []);
  return { view, error, reload, set };
}

/**
 * The notes the team still has to look at (the tab's count): open notes of every round the client sent, answered in part
 * or not (`sent` or `imported`; final review B-I3: a first reply must not hide the rest). A round still `open` is not counted.
 */
export function openNotesCount(view: ReviewLinkView | null | undefined): number {
  if (!view) return 0;
  return view.rounds.filter((r) => r.status !== 'open').reduce((k, r) => k + r.notes.filter((n) => n.status === 'open').length, 0);
}

/**
 * A round's status line (spec §2.13). `newest`: the link's latest round; an older one still `open` was never sent, because a
 * newer version came out before the client did.
 */
export function roundStatusText(round: ReviewRoundView, newest: boolean, m: Messages['web']['clientReview'], when: (ms: number) => string): string {
  if (round.status === 'imported') return m.imported;
  if (round.status === 'sent') {
    if (round.decision === 'approved') return m.approved({ name: round.sentBy ?? '' });
    return round.message?.trim() ? m.changes({ message: round.message.trim() }) : m.changesBare;
  }
  if (!newest) return m.stale;
  return round.viewedAt !== null ? m.viewed({ when: when(round.viewedAt) }) : m.waiting;
}

/** The tone of a round's status (its pill). */
export function roundTone(round: ReviewRoundView, newest: boolean): 'ok' | 'warn' | 'neutral' {
  if (round.status === 'sent') return round.decision === 'approved' ? 'ok' : 'warn';
  if (round.status === 'open' && !newest) return 'warn';
  return 'neutral';
}

/**
 * A file's notes numbered from 1 (the list and the markers use the same numbers), in the client page's order (final review
 * B-I1, `orderReviewNotes`: whole-file notes first, then by time, then as written), so «Nota 2» is the same note for both.
 */
export function numberedNotes(round: ReviewRoundView, file: ReviewFile): Array<{ note: ReviewNoteView; number: number }> {
  return orderReviewNotes(round.notes.filter((n) => n.file === file.key), round.files).map((note, i) => ({ note, number: i + 1 }));
}

const pinOf = (file: ReviewFile, n: ReviewNoteView): Pin => ({ format: file.format, x: n.x ?? 0.5, y: n.y ?? 0.5, timeSec: n.t, note: n.text });

/** The transport's markers: one per note with a time (whole-video notes have none). */
export function timeMarks(notes: Array<{ note: ReviewNoteView; number: number }>, file: ReviewFile): Mark[] {
  return notes.filter(({ note }) => note.t !== null).map(({ note, number }) => ({ pin: pinOf(file, note), number }));
}

/** The points drawn on the picture: the notes that name a point of the frame. */
export function pointMarks(notes: Array<{ note: ReviewNoteView; number: number }>, file: ReviewFile): Mark[] {
  return notes.filter(({ note }) => note.x !== null && note.y !== null).map(({ note, number }) => ({ pin: pinOf(file, note), number }));
}

/** A round's copy, served by the creative files route of the round's creative (a variant's round is the variant's). */
export const reviewFileUrl = (project: string, round: ReviewRoundView, file: ReviewFile): string =>
  api.fileUrl(project, round.creative, `outputs/review/${round.id}/${file.name}`);

/** The version the dialog starts on: the starred one, else the newest. */
export function defaultVersion(versions: readonly VersionEntry[], starred: number | null): number | null {
  if (starred !== null && versions.some((v) => v.n === starred)) return starred;
  return versions.at(-1)?.n ?? null;
}

/** The formats a version can show the client: its outputs (and its compositions, rendered by the job), in the brief's order. */
export function versionFormats(version: VersionEntry | undefined, briefFormats: readonly string[]): string[] {
  if (!version) return [];
  const has = new Set([...version.outputs.map((o) => o.format), ...(version.compositions ?? []).map((c) => c.format)]);
  return briefFormats.filter((f) => has.has(f));
}

const active = (j: JobSummary) => j.state === 'queued' || j.state === 'running';
/** `review-publish:<root>:<project>:<creative>:<id>` → its root, project and creative. */
function publishParts(key: string): { rest: string; project: string; creative: string } | null {
  if (!key.startsWith('review-publish:')) return null;
  const parts = key.split(':');
  if (parts.length < 5) return null;
  return { rest: key.slice('review-publish:'.length, key.lastIndexOf(':')), project: parts.at(-3)!, creative: parts.at(-2)! };
}

/** The publish jobs of the group `scope` (its creative and its variants). */
export function publishJobsOf(jobs: readonly JobSummary[], project: string, scope: string): JobSummary[] {
  return jobs.filter((j) => {
    if (j.kind !== 'review-publish') return false;
    const p = publishParts(j.key);
    return p !== null && p.project === project && (p.creative === scope || p.creative.startsWith(`${scope}~`));
  });
}

/** A publication of the group in progress, like a render: the percent of its renders, null while it waits or copies. */
export function publishActivity(jobs: readonly JobSummary[], project: string, scope: string): { pct: number | null } | null {
  const job = publishJobsOf(jobs, project, scope).find(active);
  if (!job) return null;
  const p = publishParts(job.key)!;
  const renders = jobs.filter((j) => j.kind === 'render' && active(j) && (j.key.startsWith(`render:${p.rest}:v`) || j.key.startsWith(`render-export:${p.rest}:v`)));
  return { pct: renders.some((j) => j.state === 'running') ? renderJobsPct(renders) : null };
}
