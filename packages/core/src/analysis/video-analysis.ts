import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  assetKindOf, CHUNK_FRAMES, LONG_VIDEO_SEC, SILENCE_NO_SPEECH, TOKENS_PER_FRAME, videoAnalysisJobKey,
  type ServerMessage, type SidecarHeader, type TranscribeMethod, type TranscriptionChoice, type TranscriptionPending, type TranscriptKind, type TranscriptSegment, type TranscriptWord,
  type VideoAnalysisPending, type VideoAnalysisView, type VideoAnalysisWrite,
  jobRootTag,
} from '@motion-studio/shared';
import type { AgentLauncher } from '../agent/launcher.ts';
import type { AutomaticProjectOf } from '../automatic-project.ts';
import type { ProjectRef } from '../brand/brand-analysis.ts';
import { execCommand, type CommandExec } from '../exec.ts';
import type { Git } from '../git.ts';
import { currentLocale, t } from '../i18n.ts';
import { JobFailedError, type JobQueue } from '../jobs/job-queue.ts';
import type { MediaTools } from '../media/media-tools.ts';
import { ProjectQuarantinedError } from '../project-integrity.ts';
import { assertAgentFolders, WorkspaceError } from '../workspace-store.ts';
import { buildAnalysisPrompt } from './analysis-prompt.ts';
import { extractWav, silenceRatio } from './audio.ts';
import { detectScenes, extractFrames, planFrames } from './frames.ts';
import { frameName, framesDirOf, mergeTranscript, readSidecar, renderSidecar, sidecarPathOf, withLibraryLock, writeSidecar, type SidecarScene } from './sidecar.ts';
import { hashVideo } from './video-hash.ts';

export type { ProjectRef };

/** The queue lane of the analyses (spec §5): they never take an agent turn's slot, so a turn can wait for them. */
export const ANALYSIS_LANE = 'video-analysis';
/** The audio check before a transcription choice gives up after this long (plus 0.2 s per second of video). */
const PRECHECK_MAX_MS = 60_000;
/**
 * The audio check's whole time limit, in whole milliseconds (report 63, decision 1558): `AbortSignal.timeout` throws on a
 * fractional delay, and a video's duration is rarely a whole number of seconds.
 */
export const precheckLimitMs = (baseMs: number, durationSec: number): number =>
  Math.min(2 ** 31 - 1, Math.ceil(baseMs + (Number.isFinite(durationSec) && durationSec > 0 ? durationSec * 200 : 0)));
/** `p`, or an AbortError as soon as `signal` aborts (the step itself may never settle). */
export function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortedError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortedError());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * The transcription (Phase 2, `TranscriptionService`): what to do with a video's speech (`plan`: run a method, ask the user,
 * skip), the user's answer (`prepareChoice`: refused with a CodedError, or ready, `wait` while a model downloads), and the
 * run itself (`method`: the user's choice; absent: what the settings resolve to then). Absent: every video with speech
 * gets `none-skipped`.
 */
export interface Transcriber {
  /** `askPaid`: a saved method that costs money is asked too, never `run`. */
  plan(audioSec: number, o?: { askPaid?: boolean }): Promise<{ run: TranscribeMethod } | { ask: TranscriptionPending } | { skip: true }>;
  prepareChoice(c: TranscriptionChoice): Promise<{ wait?: Promise<void> }>;
  recheck(audioSec: number): Promise<TranscriptionPending>;
  /** The saved settings (the subtitles tell "switched off" from "unavailable"); absent: unknown. */
  settings?(): Promise<{ method: string }>;
  /** `words`: the word timings too (the subtitles); `language`: told to the engine, auto when absent or null. */
  transcribe(i: { ref: ProjectRef; file: string; jobId: string; wav: string; durationSec: number; signal: AbortSignal; method?: TranscribeMethod; words?: boolean; language?: string | null }): Promise<{ kind: TranscriptKind; segments: TranscriptSegment[]; words?: TranscriptWord[]; language: string | null }>;
}

export interface VideoAnalysisDeps {
  queue: JobQueue;
  launcher: AgentLauncher;
  media: MediaTools;
  /** The ffmpeg runner (scene detection, frames, audio); default: the system's. Test seam. */
  ffExec?: CommandExec;
  git: Git;
  broadcast(m: ServerMessage): void;
  model(): Promise<string | null | undefined>;
  transcriber?: Transcriber;
  /** The audio check's base time limit (default PRECHECK_MAX_MS). Test seam. */
  precheckMaxMs?: number;
  /**
   * Service API (spec §5): whether a project is automatic. Its analyses never hold for a person: a long video takes the
   * reduced density, and the transcription is the saved method's (none when it would ask). Absent: none is.
   */
  automaticProject?: AutomaticProjectOf;
}

/** An analysis queued or running: one per content (sha256) and project; every file with that content waits for it. */
interface Active {
  ref: ProjectRef; sha: string; jobId: string; files: string[];
  density: 'full' | 'reduced' | null;
  /** What the held job asks the user (a long video); null: not held. */
  pending: VideoAnalysisPending | null;
  overwrite: boolean;
  /** Already queued again once because the video changed during an analysis. */
  retried: boolean;
  /** The user's transcription choice (`none`: without); null: what the settings resolve to when it runs. */
  transcribe: TranscribeMethod | 'none' | null;
  /** A long video that will ask about its transcription once its length is confirmed. */
  askTranscription: TranscriptionPending | null;
  /** The audio check before the transcription choice, while it runs (decision 1547): aborted when the analysis stops. */
  precheck: AbortController | null;
  /** What the audio check reads (null: no audio, or no transcriber): the video and its duration. */
  check: { abs: string; duration: number } | null;
  /**
   * Started (or its length answered) from the remote MCP: a paid transcription runs only with the person's choice, so the
   * settings' paid method is asked, and never resolved by the run itself. Never taken back by the app joining the analysis.
   */
  askPaid: boolean;
  /** The language the person who started it asked for, as a code; null: the app's. */
  language: string | null;
  /** Service API: an automatic project's analysis: never held, transcribed with the saved method or not at all. */
  automatic: boolean;
  /** Stopped (a rename, a delete, Stop): never joined again, a new analysis waits for it to settle (decision 1537). */
  cancelled: boolean;
  /** Each file's analysis file as it was when the file joined (decision 1539): a later edit by the user is never overwritten. */
  baseline: Map<string, string | null>;
}

interface EnsureOptions { from?: 'brief' | 'library'; overwrite?: boolean; retried?: boolean; askPaid?: boolean; language?: string }

const fileKey = (ref: ProjectRef, file: string) => `${ref.root}\0${ref.projectSlug}\0${file}`;
const shaKey = (ref: ProjectRef, sha: string) => videoAnalysisJobKey(ref.root, ref.projectSlug, sha);
const isVideoAsset = (file: string) => file.startsWith('assets/') && !file.startsWith('assets/.') && assetKindOf(file) === 'video';
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Decision 1980: a failure whose message is written for the user (translated); the analysis panel shows only these. */
class AnalysisFailure extends Error {}
/**
 * What the library and the job say about a failed analysis: the message of a failure written for the user (this module's,
 * the agent run's, a refused folder, a quarantined project); anything else is internal (an English check, a file system
 * error) and gets a plain translated line, its detail kept in the log (user report 95).
 */
function shownText(e: unknown, file: string): string {
  if (e instanceof AnalysisFailure || e instanceof WorkspaceError || e instanceof ProjectQuarantinedError) return e.message;
  console.warn(`Motion Studio: the video analysis of ${file} failed: ${errText(e)}`);
  return t().errors.analysisInternal;
}
const abortedError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

/**
 * Decision 1468 (spec §5): the analysis of the videos that enter a brief. One queue per project, one analysis at a time
 * (the `video-analysis` lane, a slot group per project: decision 1481), deduplicated by content. For each video, without the
 * agent: scene cuts, frames into `.studio/cache/analysis/<sha>/`, audio and its silence; then the `video-analysis` agent in
 * chunks of 80 frames and a final pass; then the core renders the sidecar, commits it and says so. A failure is recorded on
 * the video and never thrown into a creative.
 */
export class VideoAnalysisService {
  private readonly active = new Map<string, Active>();
  /** The last failure per video and the content it was about (cleared when it is analysed again). */
  private readonly failures = new Map<string, { message: string; sha: string }>();
  private readonly ff: CommandExec;
  /** Told of every change of an analysis (the first turns' waits check again). */
  private readonly listeners = new Set<() => void>();
  /** The first turns waiting now, by project and creative: their files and how to end the wait (Salta). */
  private readonly waits = new Map<string, { files: string[]; skip: () => void }>();

  constructor(private readonly deps: VideoAnalysisDeps) {
    this.ff = deps.ffExec ?? execCommand;
  }

  /** Whether an analysis can run at all: ffmpeg and the `studio` tools (the agent writes through them). */
  canAnalyse(): boolean { return this.deps.media.available && this.deps.launcher.mcpActive(); }

  private activeOf(ref: ProjectRef, file: string): Active | null {
    for (const a of this.active.values()) if (!a.cancelled && a.ref.root === ref.root && a.ref.projectSlug === ref.projectSlug && a.files.includes(file)) return a;
    return null;
  }

  /** The analysis queued or running for this content, never a cancelled one: that one is waited for until it settles. */
  private async liveEntry(k: string): Promise<Active | null> {
    for (;;) {
      const same = this.active.get(k);
      if (!same?.cancelled) return same ?? null;
      await this.deps.queue.whenSettled(same.jobId);
      if (this.active.get(k) === same) this.active.delete(k);
    }
  }

  private jobState(jobId: string): 'queued' | 'running' | null {
    const j = this.deps.queue.list().find((x) => x.id === jobId);
    return j?.state === 'queued' || j?.state === 'running' ? j.state : null;
  }

  /**
   * The videos among `files` (`assets/…`; anything else is ignored) are analysed unless a fresh sidecar exists (spec §5). A
   * stale sidecar the user edited is left for the user (decision 1494) unless `overwrite`. Returns their views. `askPaid`
   * (the remote MCP): see `Active`; an analysis already queued or running keeps the rule it started with. A brief written
   * through the remote MCP (`from: 'brief'`) starts none: there only `analyze_video` does, when the person asks for it.
   * `language`: what it is written in (default: the app's); one queued or running keeps its own.
   */
  async ensure(ref: ProjectRef, files: readonly string[], o: EnsureOptions = {}): Promise<VideoAnalysisView[]> {
    if (o.from === 'brief' && this.deps.queue.currentActor()?.via === 'mcp') return this.list(ref, [...new Set(files)]);
    const out: VideoAnalysisView[] = [];
    for (const file of [...new Set(files)].filter(isVideoAsset)) {
      try { out.push(await this.ensureOne(ref, file, o)); }
      catch (err) { out.push(this.errorView(file, shownText(err, file))); }
    }
    return out;
  }

  private async ensureOne(ref: ProjectRef, file: string, o: EnsureOptions): Promise<VideoAnalysisView> {
    const running = this.activeOf(ref, file);
    if (running && !o.overwrite) return this.view(ref, file);
    const abs = join(ref.projectDir, file);
    const hash = await hashVideo(abs).catch(() => null);
    if (!hash) return this.errorView(file, t().errors.analysisGone);
    const sidecar = await readSidecar(ref.projectDir, file);
    const fresh = sidecar?.header.sha256 === hash.sha256;
    if (sidecar && !o.overwrite && (fresh || sidecar.header.edited)) return this.view(ref, file);
    // A brief does not retry the content whose analysis just failed (the library's Analizza does): a failure never loops.
    if (o.from === 'brief' && this.failures.get(fileKey(ref, file))?.sha === hash.sha256) return this.view(ref, file);
    if (!this.canAnalyse()) return this.view(ref, file);
    const join_ = async (same: Active) => {
      if (!same.files.includes(file)) { same.files.push(file); same.baseline.set(file, sidecar?.text ?? null); }
      same.overwrite ||= o.overwrite === true;
      const v = await this.view(ref, file);
      this.say(ref, file, v);
      return v;
    };
    const same = await this.liveEntry(shaKey(ref, hash.sha256));
    if (same) return join_(same);
    // Service API: nobody answers an automatic project's questions (an unreadable answer counts as automatic: fail closed).
    const automatic = await (this.deps.automaticProject?.(ref) ?? Promise.resolve(false)).catch(() => true);
    const info = await this.deps.media.probe(abs).catch(() => null);
    // Two triggers at once (a creative made and its first turn): the one that queued first is joined.
    const meanwhile = await this.liveEntry(shaKey(ref, hash.sha256));
    if (meanwhile) return join_(meanwhile);
    const duration = info?.durationSec ?? 0;
    // Decisions 1514, 1547: a video with audio is queued held (`transcription-check`) while its audio is checked in the
    // background; with speech and no method to run, the hold becomes the user's choice. Nothing here waits for it.
    // An automatic analysis is never held: no check before a choice, no length to confirm (it takes the reduced density).
    const check = !automatic && info?.audio === true && this.deps.transcriber !== undefined;
    const long = !automatic && duration > LONG_VIDEO_SEC;
    const pending: VideoAnalysisPending | null = long ? (() => {
      // Before the scene detection only the time-based frames are known: the estimate counts those (decision 1491).
      const frames = planFrames([], duration, 'full').length, reducedFrames = planFrames([], duration, 'reduced').length;
      return { kind: 'long', frames, reducedFrames, tokens: frames * TOKENS_PER_FRAME, reducedTokens: reducedFrames * TOKENS_PER_FRAME };
    })() : null;
    const entry: Active = {
      ref, sha: hash.sha256, jobId: '', files: [file], density: long ? null : automatic && duration > LONG_VIDEO_SEC ? 'reduced' : 'full', pending, automatic, overwrite: o.overwrite === true, retried: o.retried === true,
      cancelled: false, baseline: new Map([[file, sidecar?.text ?? null]]), transcribe: null, askTranscription: null, precheck: check ? new AbortController() : null,
      check: check ? { abs, duration } : null, askPaid: o.askPaid === true, language: o.language ?? null,
    };
    this.failures.delete(fileKey(ref, file));
    const job = this.deps.queue.enqueue({
      key: shaKey(ref, hash.sha256), kind: 'video-analysis', label: t().jobs.videoAnalysisLabel({ file: basename(file) }),
      lane: ANALYSIS_LANE, slot: { group: `video-analysis:${jobRootTag(ref.root)}:${ref.projectSlug}`, limit: 1, reason: 'video-queue' },
      ...(long ? { hold: 'video-long' as const } : check ? { hold: 'transcription-check' as const } : {}),
      run: (signal, jobId) => this.run(entry, signal, jobId),
      onCancelledBeforeStart: () => { this.forget(entry); },
    });
    entry.jobId = job.id;
    this.active.set(shaKey(ref, hash.sha256), entry);
    void this.deps.queue.whenSettled(job.id).then(() => this.forget(entry));
    if (check) void this.precheck(entry);
    const v = await this.view(ref, file);
    this.say(ref, file, v);
    return v;
  }

  private forget(entry: Active): void {
    entry.precheck?.abort();
    const k = shaKey(entry.ref, entry.sha);
    if (this.active.get(k) !== entry) return;
    this.active.delete(k);
    for (const f of entry.files) void this.view(entry.ref, f).then((v) => this.say(entry.ref, f, v), () => {});
  }

  /**
   * A long video's analysis goes ahead with the density the user chose (decision 1487). `askPaid` (answered through the
   * remote MCP): an analysis the app started asks about a paid transcription from here on; its audio is checked again when
   * that check asked nothing.
   */
  async confirmLong(ref: ProjectRef, file: string, density: 'full' | 'reduced', o: { askPaid?: boolean } = {}): Promise<VideoAnalysisView> {
    const a = this.activeOf(ref, file);
    if (a?.pending?.kind === 'long') {
      a.density = density;
      if (o.askPaid && !a.askPaid) {
        a.askPaid = true;
        if (a.check && !a.precheck && !a.askTranscription) {
          a.precheck = new AbortController();
          void this.precheck(a);
        }
      }
      // A long video with speech asks about its transcription next (or once its audio check ends).
      a.pending = a.askTranscription;
      a.askTranscription = null;
      this.deps.queue.setHold(a.jobId, a.pending ? 'transcription-choice' : a.precheck ? 'transcription-check' : null);
    }
    const v = await this.view(ref, file);
    this.say(ref, file, v);
    return v;
  }

  /**
   * Decision 1547: the check of a queued analysis's audio, in the background. With speech and no method that runs now, the
   * job's hold becomes the user's choice (`pending` of kind `transcription`); otherwise it is released (the job then
   * transcribes with the method the settings give, or not at all). Bounded (PRECHECK_MAX_MS) and stopped with the analysis;
   * a check that fails or runs out of time asks nothing. Every awaited step races the bound (decision 1559): the plan too
   * (settings, Whisper lookup, keychain reads), so a step that never settles cannot hold the job.
   */
  private async precheck(entry: Active): Promise<void> {
    const { precheck: own, check, askPaid } = entry;
    const tr = this.deps.transcriber;
    if (!own || !tr || !check) return;
    const { abs, duration } = check;
    let ask: TranscriptionPending | null = null;
    try {
      const signal = AbortSignal.any([own.signal, AbortSignal.timeout(precheckLimitMs(this.deps.precheckMaxMs ?? PRECHECK_MAX_MS, duration))]);
      const plan = await untilAborted(tr.plan(duration, { askPaid }), signal);
      if ('ask' in plan && await untilAborted(this.hasSpeech(abs, duration, signal), signal)) ask = plan.ask;
    } catch { /* no question */ }
    if (own.signal.aborted || entry.precheck !== own || this.active.get(shaKey(entry.ref, entry.sha)) !== entry) return;
    // Became `askPaid` while it was checked (the length answered through the MCP): the plan may have let a paid method run.
    if (entry.askPaid && !askPaid) return this.precheck(entry);
    entry.precheck = null;
    if (entry.pending?.kind === 'long') entry.askTranscription = ask;
    else {
      entry.pending = ask;
      this.deps.queue.setHold(entry.jobId, ask ? 'transcription-choice' : null);
    }
    for (const f of entry.files) void this.view(entry.ref, f).then((v) => this.say(entry.ref, f, v), () => {});
  }

  /** Whether the video's audio has speech (less than 95 % silence); false when it cannot be read. */
  private async hasSpeech(abs: string, duration: number, signal: AbortSignal): Promise<boolean> {
    const tmp = await mkdtemp(join(tmpdir(), 'ms-analysis-pre-'));
    try {
      const wav = join(tmp, 'audio.wav');
      if (!await extractWav(this.ff, abs, wav, signal, duration)) return false;
      return (await silenceRatio(this.ff, wav, duration, signal)) < SILENCE_NO_SPEECH;
    } catch {
      return false;
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * The user's answer to the transcription dialog of `file`'s analysis (spec §6). Null when the analysis does not ask. A
   * refusal throws the transcriber's CodedError and the dialog stays. A model download keeps the job held until it ends: done,
   * the analysis goes ahead; failed, the dialog stays with the error (decision 1520). `remember`: the other analyses still
   * asking are planned again with the saved method.
   */
  async chooseTranscription(ref: ProjectRef, c: TranscriptionChoice): Promise<VideoAnalysisView | null> {
    const a = this.activeOf(ref, c.file);
    const tr = this.deps.transcriber;
    if (!a || a.pending?.kind !== 'transcription' || !tr) return null;
    const { wait } = await tr.prepareChoice(c);
    const release = (entry: Active, how: TranscribeMethod | 'none' | null) => {
      entry.transcribe = how;
      entry.pending = null;
      this.deps.queue.setHold(entry.jobId, null);
    };
    const sayAll = (entry: Active) => { for (const f of entry.files) void this.view(entry.ref, f).then((v) => this.say(entry.ref, f, v), () => {}); };
    // `remember`: the other analyses still asking are planned again with the saved method, once it works (decision 1548:
    // after the model download when there is one; a failed download leaves them asking).
    const replanOthers = async () => {
      if (!c.remember) return;
      for (const other of [...this.active.values()]) {
        if (other === a || other.cancelled || other.pending?.kind !== 'transcription') continue;
        const plan = await tr.plan(other.pending.audioSec, { askPaid: other.askPaid }).catch(() => null);
        if (!plan || 'ask' in plan || other.pending?.kind !== 'transcription') continue;
        release(other, 'run' in plan ? plan.run : 'none');
        sayAll(other);
      }
    };
    if (wait) {
      const { error: _old, ...rest } = a.pending;
      a.pending = { ...rest, downloading: true };
      void wait.then(async () => {
        if (this.active.get(shaKey(a.ref, a.sha)) === a && a.pending?.kind === 'transcription') release(a, 'whisper');
        sayAll(a);
        await replanOthers();
      }, (err: Error) => {
        if (a.pending?.kind === 'transcription') {
          const { downloading: _over, ...asking } = a.pending;
          a.pending = { ...asking, error: err.message };
        }
        sayAll(a);
      });
    } else {
      release(a, c.choice);
      await replanOthers();
    }
    const v = await this.view(ref, c.file);
    this.say(ref, c.file, v);
    return v;
  }

  /**
   * Decision 1591: "Ricontrolla" in the transcription dialog of `file`'s analysis. The Whispers are looked for again and the
   * question is asked anew with the new offer (a stale download error dropped), told to every screen. Null when the analysis
   * does not ask about its transcription.
   */
  async recheckTranscription(ref: ProjectRef, file: string): Promise<VideoAnalysisView | null> {
    const a = this.activeOf(ref, file);
    const tr = this.deps.transcriber;
    if (!a || a.pending?.kind !== 'transcription' || !tr) return null;
    const asked = a.pending;
    const offer = await tr.recheck(asked.audioSec);
    // The question changed meanwhile (answered elsewhere, a download started or failed with its error, decision 1603): it
    // stands as it is now.
    if (a.pending === asked) a.pending = asked.downloading ? { ...offer, downloading: true } : offer;
    for (const f of a.files) if (f !== file) void this.view(a.ref, f).then((v) => this.say(a.ref, f, v), () => {});
    const v = await this.view(ref, file);
    this.say(ref, file, v);
    return v;
  }

  /**
   * Stops the analysis of `file` (decision 1495: a rename or a delete of the video). The job is cancelled when no other file
   * with the same content waits for it; otherwise only this file leaves it (no sidecar is written for it).
   */
  cancel(ref: ProjectRef, file: string): boolean {
    const a = this.activeOf(ref, file);
    if (!a) return false;
    a.files = a.files.filter((f) => f !== file);
    if (a.files.length === 0) { a.cancelled = true; this.deps.queue.cancel(a.jobId); }
    return true;
  }

  /** Analyses queued or running for `files` and not held for the user: what a first turn waits for (decision 1478). */
  activeFor(ref: ProjectRef, files: readonly string[]): Array<{ file: string; jobId: string }> {
    const out: Array<{ file: string; jobId: string }> = [];
    for (const file of files) {
      const a = this.activeOf(ref, file);
      if (!a || a.pending || this.jobState(a.jobId) === null) continue;
      const j = this.deps.queue.list().find((x) => x.id === a.jobId);
      if (j?.waitReason === 'video-long' || j?.waitReason === 'transcription-choice') continue;
      out.push({ file, jobId: a.jobId });
    }
    return out;
  }

  async settled(jobId: string): Promise<void> { await this.deps.queue.whenSettled(jobId); }

  /** The project's videos with their analyses (the library's videos). */
  async list(ref: ProjectRef, files: readonly string[]): Promise<VideoAnalysisView[]> {
    return Promise.all(files.filter(isVideoAsset).map((f) => this.view(ref, f)));
  }

  /** Where `file`'s analysis is, as the library shows it. */
  async view(ref: ProjectRef, file: string): Promise<VideoAnalysisView> {
    const a = this.activeOf(ref, file);
    const sidecar = await readSidecar(ref.projectDir, file).catch(() => null);
    const base = { file, header: sidecar?.header ?? null, body: sidecar?.body ?? null, pending: null, error: null, jobId: null };
    if (a) {
      const state = this.jobState(a.jobId);
      if (state) {
        // The job's content first (nothing to read); then the file, which may have been replaced since the job was queued.
        const current = sidecar?.header.sha256 === a.sha && (await hashVideo(join(ref.projectDir, file)).catch(() => null))?.sha256 === a.sha;
        return { ...base, jobId: a.jobId, pending: a.pending, state: a.pending ? 'waiting' : state, ...(current ? { savedCurrent: true as const } : {}) };
      }
    }
    const failure = this.failures.get(fileKey(ref, file))?.message ?? null;
    if (sidecar) {
      const hash = await hashVideo(join(ref.projectDir, file)).catch(() => null);
      if (hash && hash.sha256 === sidecar.header.sha256) return { ...base, state: 'ready' };
      return { ...base, state: failure ? 'error' : 'stale', error: failure };
    }
    return { ...base, state: failure ? 'error' : 'none', error: failure };
  }

  private errorView(file: string, error: string): VideoAnalysisView {
    return { file, state: 'error', jobId: null, error, pending: null, header: null, body: null };
  }

  private say(ref: ProjectRef, file: string, view: VideoAnalysisView): void {
    try { this.deps.broadcast({ type: 'video-analysis', project: ref.projectSlug, file, view }); } catch { /* a faulty listener must not stop an analysis */ }
    for (const l of [...this.listeners]) l();
  }

  /** Decision 1468: the videos among `files` with a fresh analysis file (asset → its analysis file), what the prompts annotate. */
  async analysisRefs(ref: ProjectRef, files: readonly string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const file of [...new Set(files)].filter(isVideoAsset)) {
      const sidecar = await readSidecar(ref.projectDir, file).catch(() => null);
      if (!sidecar) continue;
      const hash = await hashVideo(join(ref.projectDir, file)).catch(() => null);
      if (hash?.sha256 === sidecar.header.sha256) out[file] = sidecarPathOf(file);
    }
    return out;
  }

  private waitKey = (ref: ProjectRef, creativeSlug: string) => `${ref.root}\0${ref.projectSlug}\0${creativeSlug}`;

  /**
   * Decision 1478: a creative's first turn waits for the analyses of its brief's videos (queued or running, never a held one:
   * a long video waiting for the user's confirmation does not hold a turn). While it waits, `note` writes the chat line and
   * `analysis-wait` says which videos; `skip` (Salta) ends the wait at once. A failed analysis ends it too (the agent then
   * gets the plain path). `aborted`: the turn was cancelled meanwhile.
   */
  async waitForBrief(ref: ProjectRef, creativeSlug: string, files: readonly string[], signal: AbortSignal, o: { note(e: { text: string; analysisWait?: { files: string[] } }): Promise<void>; link?(analysisJobId: string): void }): Promise<'none' | 'done' | 'skipped' | 'aborted'> {
    // Queued here too when no trigger did (the brief of an older creative): a no-op for fresh, active or failed ones. A Stop
    // meanwhile answers at once (decision 1547).
    const stopped = new Promise<void>((r) => { if (signal.aborted) r(); else signal.addEventListener('abort', () => r(), { once: true }); });
    await Promise.race([this.ensure(ref, files, { from: 'brief' }).catch(() => []), stopped]);
    // Service API (final review I4): the analyses an automatic turn waits for are its children (its cost counts them).
    if (o.link) for (const a of this.activeFor(ref, files)) { try { o.link(a.jobId); } catch { /* a link never stops the wait */ } }
    if (this.activeFor(ref, files).length === 0 || signal.aborted) return signal.aborted ? 'aborted' : 'none';
    const names = [...new Set(this.activeFor(ref, files).map((a) => basename(a.file)))];
    const key = this.waitKey(ref, creativeSlug);
    const tell = (list: string[]) => { try { this.deps.broadcast({ type: 'analysis-wait', project: ref.projectSlug, creative: creativeSlug, files: list }); } catch { /* listener */ } };
    let end!: (r: 'done' | 'skipped' | 'aborted') => void;
    const outcome = new Promise<'done' | 'skipped' | 'aborted'>((r) => { end = r; });
    const check = () => { if (this.activeFor(ref, files).length === 0) end('done'); };
    const onAbort = () => end('aborted');
    // Listening before anything is awaited (decision 1538): an abort, a Salta or the end of an analysis while the chat line is
    // written is never missed.
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) end('aborted');
    this.listeners.add(check);
    this.waits.set(key, { files: names, skip: () => end('skipped') });
    for (const a of this.activeFor(ref, files)) void this.settled(a.jobId).then(check);
    await o.note({ text: t().videoAnalysis.waiting({ files: names.join(', ') }), analysisWait: { files: names } }).catch(() => {});
    tell(names);
    check();
    const r = await outcome;
    this.listeners.delete(check);
    if (this.waits.get(key)?.files === names) this.waits.delete(key);
    signal.removeEventListener('abort', onAbort);
    tell([]);
    if (r === 'skipped') await o.note({ text: t().videoAnalysis.skipped({ files: names.join(', ') }) }).catch(() => {});
    return r;
  }

  /** Salta: the creative's first turn stops waiting; false when it waits for nothing. */
  skip(ref: ProjectRef, creativeSlug: string): boolean {
    const w = this.waits.get(this.waitKey(ref, creativeSlug));
    if (!w) return false;
    w.skip();
    return true;
  }

  /** The videos a creative's first turn waits for now (names; empty: none). */
  waitingFiles(ref: ProjectRef, creativeSlug: string): string[] {
    return [...(this.waits.get(this.waitKey(ref, creativeSlug))?.files ?? [])];
  }

  private async run(entry: Active, signal: AbortSignal, jobId: string): Promise<void | 'cancelled'> {
    const { ref } = entry;
    const primary = entry.files[0];
    if (!primary) return 'cancelled';
    signal.addEventListener('abort', () => { entry.cancelled = true; }, { once: true });
    for (const f of entry.files) this.say(ref, f, await this.view(ref, f));
    let tmp: string | null = null;
    try {
      await assertAgentFolders(ref.projectDir, ref.root);
      const abs = join(ref.projectDir, primary);
      const before = await hashVideo(abs).catch(() => null);
      if (!before) throw new AnalysisFailure(t().errors.analysisGone);
      if (before.sha256 !== entry.sha) { await this.again(entry, primary); throw new AnalysisFailure(t().errors.analysisChanged); }
      const info = await this.deps.media.probe(abs);
      if (!info || info.durationSec === null) throw new AnalysisFailure(t().errors.analysisNotVideo);
      const duration = info.durationSec;
      const framesRel = framesDirOf(entry.sha);
      const framesDir = join(ref.projectDir, framesRel);
      const cuts = await detectScenes(this.ff, abs, duration, signal);
      const times = planFrames(cuts, duration, entry.density ?? 'full');
      // Frames already in the cache (an earlier analysis of the same content) are not extracted again.
      const missing: number[] = [];
      for (const at of times) if (!((await lstat(join(framesDir, frameName(at))).catch(() => null))?.isFile())) missing.push(at);
      await extractFrames(this.ff, abs, missing, framesDir, signal);
      const frames: Array<{ name: string; at: number }> = [];
      for (const at of times) if ((await lstat(join(framesDir, frameName(at))).catch(() => null))?.isFile()) frames.push({ name: frameName(at), at });
      if (frames.length === 0) throw new Error('no frame could be extracted');
      if (signal.aborted) return 'cancelled';

      let transcript: TranscriptSegment[] = [];
      let kind: TranscriptKind = 'none-no-speech';
      let language: string | null = null;
      let method: Active['transcribe'] = null;
      if (info.audio) {
        tmp = await mkdtemp(join(tmpdir(), 'ms-analysis-'));
        const wav = join(tmp, 'audio.wav');
        if (await extractWav(this.ff, abs, wav, signal, duration)) {
          if ((await silenceRatio(this.ff, wav, duration, signal)) >= SILENCE_NO_SPEECH) kind = 'none-no-speech';
          else if (this.deps.transcriber && (method = entry.transcribe ?? (entry.automatic ? await this.savedMethod(duration) : entry.askPaid ? await this.freeMethod(duration) : null)) !== 'none') {
            // The transcriber's failures are written for the user (its own translated lines, the provider's errors): kept as they are.
            const tr = await this.deps.transcriber.transcribe({ ref, file: primary, jobId, wav, durationSec: duration, signal, ...(method ? { method } : {}) })
              .catch((err: unknown) => { throw (err as Error)?.name === 'AbortError' || signal.aborted ? err : new AnalysisFailure(errText(err)); });
            ({ kind, language } = tr);
            transcript = tr.segments;
          } else kind = 'none-skipped';
        } else kind = 'none-skipped';
      }
      if (signal.aborted) return 'cancelled';

      const model = (await this.deps.model().catch(() => null)) ?? undefined;
      const meta = { durationSec: duration, width: info.width, height: info.height, fps: info.fps ?? null, hasAudio: info.audio === true };
      const note = transcript.length ? null : kind === 'none-skipped' ? 'none-skipped' as const : 'none-no-speech' as const;
      const common = { ref, entry, jobId, signal, framesDir, model, meta, transcript, note, file: primary };
      let content: { timeline: SidecarScene[]; final: VideoAnalysisWrite };
      if (frames.length <= CHUNK_FRAMES) {
        const w = await this.agentRun({ ...common, pass: 'whole', from: 0, to: duration, frames });
        content = { timeline: mergeTranscript((w.timeline ?? []).map((s) => ({ ...s, onScreenText: s.onScreenText ?? [] })), transcript), final: w };
      } else {
        const count = Math.ceil(frames.length / CHUNK_FRAMES);
        const scenes: SidecarScene[] = [];
        for (let k = 0; k < count; k++) {
          const part = frames.slice(k * CHUNK_FRAMES, (k + 1) * CHUNK_FRAMES);
          const from = part[0]!.at, to = frames[(k + 1) * CHUNK_FRAMES]?.at ?? duration;
          const w = await this.agentRun({ ...common, pass: 'chunk', from, to, frames: part, span: { from, to, index: k, count } });
          scenes.push(...(w.timeline ?? []).map((s) => ({ ...s, onScreenText: s.onScreenText ?? [], speech: [] })));
        }
        const timeline = mergeTranscript(scenes, transcript);
        const w = await this.agentRun({ ...common, pass: 'final', from: 0, to: duration, frames: [], timeline });
        content = { timeline, final: w };
      }
      if (signal.aborted) return 'cancelled';

      // The video may have changed (or gone) while the agent looked at it: no sidecar for content it did not see (review focus 1).
      const written: string[] = [];
      let keptEdit = false;
      for (const file of [...entry.files]) {
        // Under the library's lock (decision 1540): a rename or a delete of the file is either over (its file is gone, its
        // analysis file moved or removed) or not started, and a user edit of the analysis file is not half written.
        const outcome = await withLibraryLock(ref.projectDir, async (): Promise<'written' | 'skipped' | 'edited'> => {
          if (entry.cancelled || signal.aborted || !entry.files.includes(file)) return 'skipped';
          const now = await hashVideo(join(ref.projectDir, file)).catch(() => null);
          if (!now) return 'skipped';
          if (now.sha256 !== entry.sha) { await this.again(entry, file); this.failures.set(fileKey(ref, file), { message: t().errors.analysisChanged, sha: entry.sha }); return 'skipped'; }
          // A file the user edited is kept (decision 1494), unless they confirmed overwriting exactly that edit (decision 1539).
          const existing = await readSidecar(ref.projectDir, file);
          if (existing?.header.edited && (!entry.overwrite || existing.text !== entry.baseline.get(file))) return 'edited';
          const header: SidecarHeader = {
          format: 'motion-studio-video-analysis/1', asset: file, sha256: entry.sha, bytes: now.bytes, durationSec: Number(duration.toFixed(3)),
          width: info.width, height: info.height, fps: info.fps ? Number(info.fps.toFixed(3)) : null, hasAudio: info.audio === true,
          transcript: kind, language, generator: `Motion Studio · ${model ?? 'default model'}`, createdAt: new Date().toISOString(), edited: false,
        };
          await writeSidecar(ref.projectDir, file, renderSidecar(header, {
            summary: content.final.summary ?? '', timeline: content.timeline, usableMoments: content.final.usableMoments ?? [],
            look: content.final.look ?? null, transcript, tags: content.final.tags ?? [],
          }));
          return 'written';
        });
        if (outcome === 'edited') keptEdit = true;
        if (outcome !== 'written') continue;
        this.failures.delete(fileKey(ref, file));
        written.push(file);
      }
      if (entry.cancelled || signal.aborted) return 'cancelled';
      if (written.length === 0) {
        if (keptEdit) return;
        throw new AnalysisFailure(t().errors.analysisChanged);
      }
      await this.deps.git.commitAll(ref.projectDir, t().videoAnalysis.commit({ file: written.map((f) => basename(f)).join(', ') })).catch((err: Error) => {
        console.warn(`Motion Studio: the video analysis could not be committed in project ${ref.projectSlug}: ${err.message}`);
      });
      this.deps.broadcast({ type: 'library', project: ref.projectSlug });
    } catch (err) {
      if (signal.aborted || (err as Error).name === 'AbortError') return 'cancelled';
      const message = shownText(err, primary);
      for (const f of entry.files) if (!this.failures.has(fileKey(ref, f))) this.failures.set(fileKey(ref, f), { message, sha: entry.sha });
      throw new JobFailedError(t().videoAnalysis.failed({ file: basename(primary), reason: message }));
    } finally {
      if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * `askPaid` with no choice made (the audio check asked nothing, failed or ran out of time): what the settings give now when
   * it is free, else no transcript. Told to the transcriber by name, so it resolves nothing itself.
   */
  /** Service API: an automatic analysis's transcription: the saved method when it runs as it is, else none (nobody to ask). */
  private async savedMethod(duration: number): Promise<TranscribeMethod | 'none'> {
    const plan = await this.deps.transcriber?.plan(duration).catch(() => null);
    return plan && 'run' in plan ? plan.run : 'none';
  }

  private async freeMethod(duration: number): Promise<'whisper' | 'none'> {
    const plan = await this.deps.transcriber?.plan(duration, { askPaid: true }).catch(() => null);
    return plan && 'run' in plan && plan.run === 'whisper' ? 'whisper' : 'none';
  }

  /** The video changed during its analysis: it is analysed again, once (review focus 1). */
  private async again(entry: Active, file: string): Promise<void> {
    if (entry.retried) return;
    entry.files = entry.files.filter((f) => f !== file);
    // After this job is forgotten (its key is free again), not now.
    void this.deps.queue.whenSettled(entry.jobId).then(() => this.ensure(entry.ref, [file], { retried: true, askPaid: entry.askPaid, ...(entry.language ? { language: entry.language } : {}) })).catch(() => {});
  }

  /** One agent run of the analysis; its validated write, or an error (no write: `analysisNoWrite`). */
  private async agentRun(i: {
    ref: ProjectRef; entry: Active; jobId: string; signal: AbortSignal; framesDir: string; model: string | undefined; file: string;
    meta: { durationSec: number; width: number; height: number; fps: number | null; hasAudio: boolean };
    transcript: TranscriptSegment[]; note: 'none-skipped' | 'none-no-speech' | null;
    pass: 'whole' | 'chunk' | 'final'; from: number; to: number; frames: Array<{ name: string; at: number }>;
    span?: { from: number; to: number; index: number; count: number }; timeline?: SidecarScene[];
  }): Promise<VideoAnalysisWrite> {
    if (i.signal.aborted) throw abortedError();
    let written: VideoAnalysisWrite | null = null;
    const spanTranscript = i.pass === 'chunk' ? i.transcript.filter((s) => s.to > i.from && s.from < i.to) : i.transcript;
    const prompt = buildAnalysisPrompt({
      language: i.entry.language ?? currentLocale(), pass: i.pass, file: i.file, meta: i.meta, framesDir: i.framesDir, frames: i.frames, transcript: spanTranscript,
      transcriptNote: i.note, ...(i.timeline ? { timeline: i.timeline } : {}), ...(i.span ? { span: i.span } : {}),
    });
    const run = await this.deps.launcher.start({
      signal: i.signal, // Task 5: a cancel while the run waits for a Claude account stops it
      kind: 'video-analysis', jobId: i.jobId, projectSlug: i.ref.projectSlug, projectDir: i.ref.projectDir, creativeSlug: null,
      readDirs: [i.framesDir],
      videoAnalysisScope: {
        root: i.ref.root, projectSlug: i.ref.projectSlug, projectDir: i.ref.projectDir, file: i.file, sha256: i.entry.sha,
        pass: i.pass, from: i.from, to: i.to, frames: i.frames.map((f) => f.name), write: (w) => { written = w; },
      },
      request: { prompt, ...(i.model ? { model: i.model } : {}) },
      onEvent: (event) => { try { this.deps.broadcast({ type: 'agent', jobId: i.jobId, event }); } catch { /* listener */ } },
    });
    const onAbort = () => run.cancel();
    i.signal.addEventListener('abort', onAbort, { once: true });
    if (i.signal.aborted) run.cancel();
    const result = await run.done.finally(() => i.signal.removeEventListener('abort', onAbort));
    if (i.signal.aborted || result.status === 'cancelled') throw abortedError();
    if (result.status === 'failed' && !written) throw new AnalysisFailure(result.error ?? t().errors.analysisNoWrite);
    if (!written) throw new AnalysisFailure(t().errors.analysisNoWrite);
    return written;
  }
}
