import { rm } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { VIDEO_MODELS, type PlatformActor, type ServerMessage } from '@motion-studio/shared';
import { readConfinedBytes } from '../brand/agent-guard.ts';
import type { Git } from '../git.ts';
import { LibraryStore } from '../library/library-store.ts';
import type { MediaTools } from '../media/media-tools.ts';
import type { SecretsVault } from '../secrets/vault.ts';
import { recordPaidUsage, videoBill } from '../usage/paid-usage.ts';
import type { UsageLedger } from '../usage/usage-ledger.ts';
import { t } from '../i18n.ts';
import { saveGeneratedFile } from './files.ts';
import { hfCancel, hfDelete, hfDownload, hfStatus, hfSubmit, hfUpload, videoBody, type CheckedVideo, type HfDeps } from './higgsfield.ts';
import { PendingVideos, type PendingVideo } from './higgsfield-pending.ts';
import { ProviderError, type HttpDeps } from './http.ts';

const POLL_MS = 5000;
const MAX_POLL_MS = 30 * 60_000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/**
 * A placeholder (a submit whose answer was never written) is sent again only within this time: the person was told the
 * request may still go out within the hour, never days later.
 */
const MAX_UNSUBMITTED_AGE_MS = 60 * 60_000;
/** The waits between the job's submit attempts after a 5xx or no answer (3 attempts in all, same idempotency key). */
const SUBMIT_BACKOFF_MS = [2000, 5000];
/**
 * The submit refusals that prove nothing was made (the placeholder goes): any other answer (408, 409, 425, a 5xx, no answer
 * at all) may hide a request Higgsfield made, so the placeholder stays and the same idempotency key is sent again.
 */
const REFUSED = new Set([400, 401, 402, 403, 422, 429]);
const refused = (e: unknown) => e instanceof ProviderError && e.upstreamStatus !== undefined && REFUSED.has(e.upstreamStatus);
const CONTENT_TYPES: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };
/** The pending entry written before the submit answers: its request id is not known yet (see `isUnsubmitted`). */
const UNSUBMITTED = 'unsubmitted:';

export interface VideoRunDeps {
  /**
   * Must NOT be bound to the job's abort signal: after a cancel the runner still calls `cancel_url`, keeps polling and,
   * if the clip still arrives, downloads it (a clip paid for is never thrown away).
   */
  http: HttpDeps; vault: SecretsVault; ledger: UsageLedger; media: MediaTools; git: Pick<Git, 'commitAll'>; broadcast: (m: ServerMessage) => void;
  pollMs?: number; maxPollMs?: number; sleep?: HfDeps['sleep'];
  /** The clock the polling ceiling is measured with (ms); default `Date.now`. */
  now?: () => number;
  /**
   * The server is stopping (aborted before its jobs are cancelled): a run that has sent its request returns 'stopped' at once,
   * with no `cancel_url` and no more polling, and leaves the pending entry as it is, so the next open resumes the clip.
   */
  shutdown?: AbortSignal;
}
export interface VideoRunInput {
  projectSlug: string; projectDir: string; jobId: string; checked: CheckedVideo; confirmedUsd: number; confirmedBy?: 'mcp';
  actor: PlatformActor | null; creativeSlug: string | null;
  /** Frees the budget reservation: called exactly once, when the request ends (billed or not) or the run gives up. */
  release: () => void;
  progress?: (phase: 'uploading' | 'queued' | 'generating' | 'downloading') => void;
  /** A request already sent (found in the pending file at open): no picture, no new submit (unless its answer was never written). */
  resume?: PendingVideo;
  /** The job this one is a child of (kept in the pending entry: the resume links the resumed job to it again). */
  parentJobId?: string;
}
/**
 * 'cancelled-unsent': the person stopped the job while its submit was uncertain and Higgsfield never answered: the placeholder
 * stays marked `cancelRequested`, so the resume learns the request and cancels it at Higgsfield (`cancelUnsent` note).
 * 'stopped': the server stopped (`VideoRunDeps.shutdown`) after Higgsfield took the request; it stays pending and is resumed
 * when the server starts again. 'stopped-unsent': the server stopped before Higgsfield confirmed the request; its placeholder
 * stays and is sent again at the next start (within the hour of the first try).
 */
export type VideoOutcome = { file: string; lateCancel: boolean } | 'cancelled' | 'stopped' | 'stopped-unsent' | 'cancelled-unsent';
/** Either kind of server stop. */
export const isStopped = (o: VideoOutcome): o is 'stopped' | 'stopped-unsent' => o === 'stopped' || o === 'stopped-unsent';
/** The job's note for a server stop. */
export const stoppedNote = (o: 'stopped' | 'stopped-unsent') => (o === 'stopped' ? t().providers.video.stopped : t().providers.video.stoppedUnsent);

/** One instance per project folder, so the route, the agent tool and the resume never race on the pending file. */
const stores = new Map<string, PendingVideos>();
export function pendingVideos(projectDir: string): PendingVideos {
  const key = resolve(projectDir);
  let s = stores.get(key);
  if (!s) { s = new PendingVideos(key); stores.set(key, s); }
  return s;
}

/**
 * The requests (and unsubmitted placeholders) a run is following now, in this process: a second follower of the same request
 * (a resume while the first run still polls, a double enqueue) does nothing, so nothing is saved or billed twice.
 */
const followed = new Set<string>();

/** A pending entry written before the submit, whose answer (the request id) was never recorded. */
export const isUnsubmitted = (p: PendingVideo) => p.requestId.startsWith(UNSUBMITTED);

const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'file';
const never = new AbortController().signal;
const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise((ok, ko) => {
  if (signal.aborted) { ko(signal.reason); return; }
  const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); ok(); }, ms);
  const onAbort = () => { clearTimeout(timer); ko(signal.reason); };
  signal.addEventListener('abort', onAbort, { once: true });
});

/** Reads the picture (relative to `assets/`) with the confined read: at most 20 MB, refused before anything is spent. */
async function readPicture(projectDir: string, image: string): Promise<{ bytes: Buffer; contentType: string }> {
  const contentType = CONTENT_TYPES[extname(image).toLowerCase()];
  const read = contentType ? await readConfinedBytes(projectDir, `assets/${image}`, MAX_IMAGE_BYTES) : null;
  if (read && 'skipped' in read && read.skipped === 'too-large') throw new ProviderError(400, t().providers.video.imageTooLarge);
  if (!read || 'skipped' in read || !contentType) throw new ProviderError(400, t().providers.video.imageUnreadable({ file: image }));
  return { bytes: read.bytes, contentType };
}

/**
 * Runs an already-confirmed Higgsfield request to the end: picture upload, submit (idempotency key = the job id), polling,
 * the usage line once Higgsfield says `completed` (then the budget is released), download, save, register, commit, then the
 * pending entry is removed and Higgsfield's copy deleted. A clip paid for is never thrown away: a cancel after the submit
 * calls `cancel_url` and keeps polling; any failure after the bill keeps the pending entry (billed) for the resume.
 */
export async function runVideo(d: VideoRunDeps, r: VideoRunInput, signal: AbortSignal): Promise<VideoOutcome> {
  let released = false;
  const release = () => { if (!released) { released = true; r.release(); } };
  const mine: string[] = [];
  const follow = (id: string) => { followed.add(id); mine.push(id); };
  try {
    // Already followed by another run of this process: this one ends at once, touching nothing ('cancelled').
    if (r.resume && followed.has(r.resume.requestId)) return 'cancelled';
    if (r.resume) {
      follow(r.resume.requestId);
      // The sweep's list may be stale: a run that ended meanwhile removed the entry (gone now: nothing to resume, nothing to
      // bill again), or marked it (`billed`, `cancelRequested`): the run goes on with the entry as it is now.
      const id = r.resume.requestId;
      const fresh = (await pendingVideos(r.projectDir).list()).find((p) => p.requestId === id);
      if (!fresh) return 'cancelled';
      return await run(d, { ...r, resume: fresh }, signal, release, follow);
    }
    return await run(d, r, signal, release, follow);
  } finally {
    for (const id of mine) followed.delete(id);
    release();
  }
}

async function run(d: VideoRunDeps, r: VideoRunInput, signal: AbortSignal, release: () => void, follow: (id: string) => void): Promise<VideoOutcome> {
  const { checked, projectDir } = r;
  const store = pendingVideos(projectDir);
  const now = d.now ?? Date.now;
  const apiKey = await d.vault.get('higgsfield');
  if (!apiKey) throw new ProviderError(400, t().providers.configureKey({ provider: 'Higgsfield' }));
  const hf: HfDeps = { ...d.http, apiKey, ...(d.sleep ? { sleep: d.sleep } : {}) };
  const sleep = d.sleep ?? defaultSleep;
  const shutdown = d.shutdown ?? never;

  let entry: PendingVideo;
  if (r.resume && !isUnsubmitted(r.resume)) entry = r.resume;
  else {
    let placeholder: PendingVideo;
    if (r.resume) {
      placeholder = r.resume;
      // Never sent again past the hour (the sweep checks it too, but the job may have waited in the queue).
      if (!(now() - new Date(placeholder.createdAt).getTime() < MAX_UNSUBMITTED_AGE_MS)) {
        console.warn(`Motion Studio: the Higgsfield request of job ${placeholder.jobId} was never confirmed sent and is older than an hour: dropped`);
        await store.remove(placeholder.requestId);
        return 'cancelled';
      }
    } else {
      if (signal.aborted) return 'cancelled';
      let imageUrl: string | null = null;
      if (checked.mode === 'image' && checked.image) {
        const pic = await readPicture(projectDir, checked.image);
        if (signal.aborted) return 'cancelled';
        r.progress?.('uploading');
        imageUrl = await hfUpload(hf, pic.bytes, pic.contentType);
      }
      if (signal.aborted) return 'cancelled';
      placeholder = {
        requestId: `${UNSUBMITTED}${r.jobId}`, jobId: r.jobId, checked, confirmedUsd: r.confirmedUsd, ...(r.confirmedBy ? { confirmedBy: r.confirmedBy } : {}),
        cancelUrl: null, imageUrl, actor: r.actor, creativeSlug: r.creativeSlug, createdAt: new Date(now()).toISOString(), billed: false,
        ...(r.parentJobId ? { parentJobId: r.parentJobId } : {}),
      };
      follow(placeholder.requestId);
      await store.add(placeholder);
    }
    // Once sent, the submit is never aborted halfway (its answer names the request to cancel): a cancel is handled after it.
    // `uncertain`: an earlier try may have made the request (a resumed placeholder always may; a 5xx, 503, 408/409/425 or
    // no answer may). While certain, Higgsfield's own wait (429 queue full, 503) ends on a stop or a cancel, and a refusal
    // removes the placeholder. Once uncertain, a later answer about the account (401/402/403/429) proves nothing about the
    // earlier try: only a 400/422 (the body itself refused) removes it, and a cancel no longer cuts a wait (the submit ends,
    // then the request is cancelled through its cancel_url, as after any submit). A stop always keeps the placeholder.
    let uncertain = r.resume !== undefined;
    let cancelMarked = placeholder.cancelRequested === true;
    // The person's stop while uncertain is written on the placeholder, so the resume cancels the request it may find.
    const markCancel = async () => {
      if (cancelMarked || !signal.aborted || shutdown.aborted) return;
      cancelMarked = true;
      placeholder = { ...placeholder, cancelRequested: true };
      await store.markCancelRequested(placeholder.requestId);
    };
    const waitOn = (status: number) => {
      if (status !== 429) uncertain = true;
      return uncertain ? shutdown : AbortSignal.any([signal, shutdown]);
    };
    let sent: { requestId: string; cancelUrl: string | null } | undefined;
    for (let attempt = 0; !sent; attempt++) {
      try {
        sent = await hfSubmit(hf, checked.endpoint, videoBody(checked, placeholder.imageUrl ?? null), placeholder.jobId, never, waitOn);
      } catch (e) {
        if (shutdown.aborted) return 'stopped-unsent';
        if (!uncertain && signal.aborted && e === signal.reason) { await store.remove(placeholder.requestId); return 'cancelled'; }
        const up = e instanceof ProviderError ? e.upstreamStatus : undefined;
        if (!uncertain && refused(e)) { await store.remove(placeholder.requestId); throw e; }
        if (uncertain && (up === 400 || up === 422)) { await store.remove(placeholder.requestId); throw e; }
        // Anything else may hide a request: the placeholder stays, the submit is sent again with the same idempotency key
        // (Higgsfield answers the same request if it had one), and past the last attempt (or on an answer about the account)
        // the resume sends it again within the hour.
        const accountAnswer = refused(e);
        uncertain = true;
        await markCancel();
        if (accountAnswer || attempt >= SUBMIT_BACKOFF_MS.length) {
          if (signal.aborted) return 'cancelled-unsent';
          const msg = `${e instanceof Error ? e.message : String(e)} ${t().providers.video.submitUncertain}`;
          throw new ProviderError(e instanceof ProviderError ? e.status : 502, msg, up);
        }
        try { await sleep(SUBMIT_BACKOFF_MS[attempt]!, shutdown); } catch { /* stopping */ }
        if (shutdown.aborted) return 'stopped-unsent';
        await markCancel();
      }
    }
    entry = { ...placeholder, requestId: sent.requestId, cancelUrl: sent.cancelUrl };
    follow(entry.requestId);
    await store.add(entry);
    await store.remove(placeholder.requestId);
  }

  const { requestId } = entry;
  const pollMs = d.pollMs ?? POLL_MS;
  const maxPollMs = d.maxPollMs ?? MAX_POLL_MS;
  const start = now();
  let cancelSent = false;
  let phase: 'queued' | 'generating' | null = null;
  const tell = (p: 'queued' | 'generating') => { if (phase !== p) { phase = p; r.progress?.(p); } };
  const sendCancel = async () => {
    if (cancelSent || !(signal.aborted || entry.cancelRequested) || shutdown.aborted) return;
    cancelSent = true;
    if (entry.cancelUrl) await hfCancel(hf, entry.cancelUrl);
  };

  let videoUrl: string;
  for (;;) {
    // Checked before the cancel: a stopping server aborts every job's signal right after its own.
    if (shutdown.aborted) return 'stopped';
    await sendCancel();
    let s: Awaited<ReturnType<typeof hfStatus>> | null = null;
    try { s = await hfStatus(hf, requestId); }
    catch (e) {
      if (e instanceof ProviderError && (e.upstreamStatus === 401 || e.upstreamStatus === 404)) {
        if (!r.resume) throw e;
        // Resumed with a key that no longer sees the request: dropped, with a warning (spec §5).
        const msg = t().providers.video.requestGone({ requestId });
        console.warn(`Motion Studio: ${msg}`);
        await store.remove(requestId);
        throw new ProviderError(502, msg, e.upstreamStatus);
      }
      // Anything else (network, 5xx, 429) is retried at the next poll, within the ceiling.
    }
    if (s?.state === 'completed') { videoUrl = s.videoUrl; break; }
    if (s && (s.state === 'failed' || s.state === 'nsfw' || s.state === 'canceled')) {
      await store.remove(requestId);
      release();
      if (s.state === 'canceled' && cancelSent) return 'cancelled';
      if (s.state === 'nsfw') throw new ProviderError(422, t().providers.higgsfieldNsfw);
      if (s.state === 'canceled') throw new ProviderError(502, t().providers.video.canceled);
      throw new ProviderError(502, t().providers.video.failed({ detail: s.detail ?? '' }));
    }
    if (s) tell(s.state === 'queued' ? 'queued' : 'generating');
    if (now() - start >= maxPollMs) throw new ProviderError(504, t().providers.video.timeout({ requestId }));
    try { await sleep(pollMs, cancelSent ? shutdown : AbortSignal.any([signal, shutdown])); }
    catch (e) { if (!signal.aborted && !shutdown.aborted) throw e; }
  }

  // Billed by Higgsfield now: recorded once (a serialized claim on the pending file), before anything else can fail.
  if (!entry.billed && await store.claimBill(requestId)) {
    await recordPaidUsage(d.ledger, projectDir, { jobId: r.jobId, creativeSlug: entry.creativeSlug, bill: videoBill(checked.endpoint, checked.durationSec, entry.confirmedUsd), ...(entry.confirmedBy ? { confirmedBy: entry.confirmedBy } : {}) });
  }
  release();
  // Billed and recorded: a stopping server leaves the download to the resume (the entry says billed).
  if (shutdown.aborted) return 'stopped';
  r.progress?.('downloading');
  const bytes = await hfDownload(hf, videoUrl);
  const file = await saveGeneratedFile(projectDir, 'generated', `${checked.name || slug(checked.prompt)}.mp4`, bytes);
  try {
    await new LibraryStore(projectDir, d.media).registerAssets([{ file, origin: 'generated', description: checked.prompt.slice(0, 2000), tags: ['video', VIDEO_MODELS[checked.model].label], provider: 'higgsfield', model: checked.endpoint }]);
  } catch (e) {
    await rm(join(projectDir, 'assets', ...file.split('/')), { force: true }).catch(() => {});
    throw e;
  }
  d.broadcast({ type: 'library', project: r.projectSlug });
  await d.git.commitAll(projectDir, t().jobs.generatedAssetCommit({ file })).catch((err: Error) => {
    console.warn(`Motion Studio: the generated file ${file} was not committed: ${err.message}`);
  });
  await store.remove(requestId);
  await hfDelete(hf, requestId);
  return { file, lateCancel: cancelSent };
}

/**
 * At a workspace's open, and then every few minutes: each project's pending requests younger than 7 days are handed to
 * `enqueue` (which runs them with `runVideo({ resume })`); older ones are dropped with a warning (Higgsfield keeps outputs 7
 * days); a request a run already follows is skipped. A placeholder left beside the real entry of the same job (a stop between
 * the two writes) is dropped; a placeholder older than an hour is dropped with a warning (never sent again so late). A project
 * or an entry that fails is warned about and skipped: the others are still resumed.
 */
export async function resumePendingVideos(_d: VideoRunDeps, projects: Array<{ slug: string; dir: string }>,
  enqueue: (p: PendingVideo, projectSlug: string, projectDir: string) => void, now: () => Date = () => new Date()): Promise<void> {
  for (const project of projects) {
    try {
      const store = pendingVideos(project.dir);
      const all = await store.list();
      const submitted = new Set(all.filter((p) => p && typeof p.requestId === 'string' && !isUnsubmitted(p)).map((p) => p.jobId));
      for (const p of all) {
        try {
          if (followed.has(p.requestId)) continue;
          const age = now().getTime() - new Date(p.createdAt).getTime();
          if (!(age < MAX_AGE_MS)) {
            console.warn(`Motion Studio: the Higgsfield request ${p.requestId} of project ${project.slug} is older than 7 days: dropped`);
            await store.remove(p.requestId);
          } else if (isUnsubmitted(p) && submitted.has(p.jobId)) await store.remove(p.requestId);
          else if (isUnsubmitted(p) && !(age < MAX_UNSUBMITTED_AGE_MS)) {
            console.warn(`Motion Studio: the Higgsfield request of job ${p.jobId} (project ${project.slug}) was never confirmed sent and is older than an hour: dropped`);
            await store.remove(p.requestId);
          } else enqueue(p, project.slug, project.dir);
        } catch (err) {
          console.warn(`Motion Studio: a pending Higgsfield request of project ${project.slug} could not be resumed: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      console.warn(`Motion Studio: the pending Higgsfield requests of project ${project.slug} could not be read: ${(err as Error).message}`);
    }
  }
}
