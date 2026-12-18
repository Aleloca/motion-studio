import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { DEFAULT_EXPORT_QUALITY, scaledSize, type Composition, type ExportQuality, type FormatPreset, type LocaleTag, type RenderEngineKind } from '@motion-studio/shared';
import { RUNTIME_DIST_DIR } from '@motion-studio/composition-runtime/dist';
import type { RuntimeSubtitles } from '@motion-studio/composition-runtime/page';
import { startCompositionServer, type CompositionServer, type CompositionSession, type SessionMedia } from '../compositions/composition-server.ts';
import { readRegularFile } from '../safe-read.ts';
import { noteCoreTemp } from '../core-temps.ts';
import { makeOwnedTempDir } from './owner.ts';
import { mixAudio, mixClips } from './audio-mix.ts';
import { CdpError } from './cdp-pipe.ts';
import { captureFrame, encodeSegment, splitSegments } from './capture.ts';
import {
  ChromeProvider, RenderError, type CaptureFormat, type ChromiumProvider, type ChromiumProviderFactory, type PageTimeouts,
  type RenderPage, type RuntimeErrorInfo,
} from './chromium-provider.ts';
import { cftPlatform, findInstalledCft } from './cft-download.ts';
import { chooseEncoder, concatLine, countVideoFrames, finalMuxArgs, findFfmpeg, h264Args, hostArch, qualitySettings, spawnFfmpeg, targetKbps, type FfmpegInfo, type SoftSubtitle, type VideoEncoder } from './encode.ts';
import { findSystemChrome } from './system-chrome.ts';
import { renderFrames, type RenderFramesOptions, type RenderFramesResult } from './frames.ts';
import { flattenPng, STORE_AUDIO_KBPS, withSilentAudio } from '../store-pack/flatten.ts';
import type { WatchdogLimits } from './watchdog.ts';

/**
 * The core renderer (spec §5.3): composition → final media, outside the agent sandbox, through the isolated composition
 * server and an isolated Chromium (isolation.ts), with the phase 8 encoding targets.
 *
 * - **Video:** `round(duration × fps)` frames at `t = i / fps`, split into `parallel` contiguous segments (default 4), one
 *   page each, every page streaming its frames (JPEG, or PNG for quality `max`) into its own ffmpeg (image2pipe → H.264
 *   segment; a page that gives raw frames, the desktop's, streams them as BGRA instead, report 53); then the concat
 *   demuxer with the audio mix muxed as AAC 128k, `+faststart`. The frame count of the result is checked exactly. Quality and resolution (decision 974): `qualitySettings` picks the encode; another short side keeps the
 *   page's layout and rasterises it at the scale (`deviceScaleFactor`), the encode landing it on the exact even size.
 * - **Still** (`duration` 0): one capture at t = 0, PNG (or JPEG/WebP when `out` asks for it).
 * - Everything is written to temp files; the output is renamed to `out` only on success. On cancel, a time limit, a crash,
 *   a watchdog trip or an ffmpeg failure, the browser group and every ffmpeg are killed and the temp files removed.
 * - Any runtime error (missing asset, font, layer timeout…) fails the render, except `audioBlocked` (preview only) and
 *   `videoFrameMismatch` (a warning: an untrusted source showed a frame its metadata does not place at the target),
 *   returned in `warnings`. A video frame that cannot be drawn (`videoSeekTimeout`) rejects the seek at once, so the
 *   render stops on it instead of waiting out every later seek.
 */

export interface RenderResult {
  file: string; sha256: string; width: number; height: number; durationSec: number | null; frames: number; encoder: VideoEncoder | null; audio: boolean;
  /** A video's quality (decision 974); absent for a still. */
  quality?: ExportQuality;
  /** A video's frame rate (report 39, decision 1234): `fps` when asked for, else the composition's; absent for a still. */
  fps?: Composition['fps'];
  /** Non-fatal runtime reports (`videoFrameMismatch`: an untrusted source's frame drawn on stability), at most 50. */
  warnings: RuntimeErrorInfo[];
  /**
   * Advisory `textOverflow` reports (Phase 12, Ruling I): text clips whose laid-out text needs more room than their box.
   * Never a failure; only a localized render turns them into problems. Absent from engines that do not measure.
   */
  textOverflows?: RuntimeErrorInfo[];
  /** The languages of the soft `mov_text` tracks in the file (subtitles Task 20); absent when there are none. */
  softSubtitles?: LocaleTag[];
}

export interface RenderProgress { frames: number; total: number }

export interface RenderCompositionOptions {
  /** The creative folder. */
  dir: string;
  /** The version folder under it (`outputs/v3`); the composition folder is `<dir>/<versionDir>/compositions/<format.id>`. */
  versionDir: string;
  /** The normalised, validated composition. */
  composition: Composition;
  format: FormatPreset;
  /** The final file (`…/outputs/vN/<format>.<ext>`): `.mp4`/`.mov`/`.m4v` for a video, `.png`/`.jpg`/`.jpeg`/`.webp` for a still. */
  out: string;
  /** The browser for this render; always closed at the end. */
  provider: ChromiumProvider;
  /** Pages in parallel (video); default 4, clamped to 1–16 and to the frame count. */
  parallel?: number;
  signal: AbortSignal;
  onProgress?(p: RenderProgress): void;
  /** A running composition server; by default the render starts its own and closes it. */
  server?: CompositionServer;
  /** The built runtime (default `RUNTIME_DIST_DIR`), for a server the render starts and for `clock.js`. */
  distDir?: string;
  ffmpeg?: FfmpegInfo;
  /** Overrides the quality's encoder (tests); `auto`: VideoToolbox on macOS when its quality check passes, else libx264. */
  encoder?: 'auto' | VideoEncoder;
  /** libx264 preset; default the quality's (`fast`, `medium` for `max`). */
  x264Preset?: string;
  /** JPEG quality of the intermediate frames; default the quality's (90 standard, 95 high; `max` captures PNG). */
  jpegQuality?: number;
  /** A video's quality (decision 974, `qualitySettings`); default `high`. */
  quality?: ExportQuality;
  /**
   * A video at another resolution (decision 974): the output's short side, the ratio kept (`scaledSize`). The page is laid
   * out at the composition's size and rasterised at the scale (`deviceScaleFactor`), so text and shapes stay sharp.
   */
  short?: number;
  /** Wall-clock limit of the whole render, ms; default 5 min + 5 s per frame. */
  timeLimitMs?: number;
  /** Where the work folder goes; default the OS temp folder. */
  tempDir?: string;
  /**
   * The normalised video media (`MediaNormalizer.prepare`), given to the composition server session: the page plays those
   * files, with the trusted source fields. The audio mix still reads the composition's own sources.
   */
  media?: SessionMedia;
  /** Called with the finished temp file just before it is renamed to `out` (render jobs note its stamp first, Task 5 M1). */
  beforeRename?: (temp: string) => Promise<void>;
  /**
   * A store screenshot (Phase 12, spec §4.2): the PNG still is flattened onto this composition colour, so it has no alpha
   * channel (`store-pack/flatten.ts`). Needs ffmpeg. Ignored for a video or a non-PNG still.
   */
  flattenOnto?: string;
  /** An App Store preview (Phase 12): the audio is muxed at 256 kbps, and a silent track is added when there is no audio. */
  storeAudio?: boolean;
  /**
   * Renders at this frame rate in place of the composition's (final wave P7: the App Store preview at 30 fps; report 39: the
   * export's frame rate). The page gets the composition with this `fps`, so every frame count, sampling time (t = i / fps)
   * and encoder setting (the target bitrate +50% above 45 fps) follows it; the duration and the audio mix do not change.
   */
  fps?: Composition['fps'];
  /**
   * The subtitle set the composition's `subtitles` clip draws (subtitles Task 18, `stageSubtitles`), inlined in the page's
   * data by the composition server. Absent (a composition without the track): the session is minted as before.
   */
  subtitles?: RuntimeSubtitles;
  /**
   * Soft subtitle tracks added at the final mux without re-encoding (subtitles Task 20): `srt` is an absolute path in the render's
   * work dir. Every video container the renderer writes (.mp4, .mov, .m4v) takes mov_text; a store preview ignores them with a warning. Absent: the argv is as before.
   */
  softSubtitles?: SoftSubtitle[];
}

/** The hidden temp file a render writes next to its output (`.<name>.render-<hex>.tmp`): the startup sweep removes old ones. */
export const RENDER_TEMP_RE = /^\..+\.render-[0-9a-f]{12}\.tmp$/;
export { RENDER_OWNER_FILE } from './owner.ts';

export const DEFAULT_PARALLEL = 4;
/**
 * Runtime reports that never fail a render: `audioBlocked` (preview only), `videoFrameMismatch` and `subtitlesInvalid`
 * (warnings), `textOverflow` (advisory).
 */
const IGNORED_RUNTIME_ERRORS = new Set(['audioBlocked', 'videoFrameMismatch', 'textOverflow', 'subtitlesInvalid']);
const VIDEO_EXT: Record<string, string> = { '.mp4': 'mp4', '.m4v': 'mp4', '.mov': 'mov' };
const STILL_EXT: Record<string, CaptureFormat> = { '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.webp': 'webp' };

/** A RenderError for anything thrown during a render (a CDP timeout during a frame is a `frameTimeout`). */
export function toRenderError(e: unknown): RenderError {
  if (e instanceof RenderError) return e;
  if (e instanceof CdpError) return new RenderError(e.code === 'timeout' ? 'frameTimeout' : e.code === 'closed' ? 'crashed' : 'loadFailed', e.message);
  return new RenderError('loadFailed', e instanceof Error ? e.message : String(e));
}

/** How long a failed render waits for the browser's crash report (see `reason`). */
const CRASH_REPORT_MS = 1_000;

const failing = (errors: RuntimeErrorInfo[]) => errors.filter((e) => !IGNORED_RUNTIME_ERRORS.has(e.code));
const warningsOf = (lists: RuntimeErrorInfo[][]) => {
  const seen = new Set<string>();
  return lists.flat().filter((e) => e.code === 'videoFrameMismatch' && !seen.has(e.message) && (seen.add(e.message), true)).slice(0, 50);
};
/** The advisory `textOverflow` reports (Phase 12, Ruling I), one per clip, at most 50. */
const overflowsOf = (lists: RuntimeErrorInfo[][]) => {
  const seen = new Set<string>();
  return lists.flat().filter((e) => e.code === 'textOverflow' && !seen.has(e.clipId ?? e.message) && (seen.add(e.clipId ?? e.message), true)).slice(0, 50);
};

async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256');
  await pipeline(createReadStream(file), h);
  return h.digest('hex');
}

async function clockSource(distDir: string): Promise<string | undefined> {
  const r = await readRegularFile(join(distDir, 'clock.js'), 1024 * 1024).catch(() => null);
  return r && r.kind === 'file' ? r.data.toString('utf8') : undefined;
}

/** Renders one format of a composition version (see the module comment). */
export async function renderComposition(o: RenderCompositionOptions): Promise<RenderResult> {
  const c = o.fps !== undefined && o.fps !== o.composition.fps ? { ...o.composition, fps: o.fps } : o.composition;
  const still = !(c.duration > 0);
  const ext = extname(o.out).toLowerCase();
  const ctl = new AbortController();
  const onOuterAbort = () => ctl.abort(new RenderError('cancelled', 'cancelled'));
  // Cancel, the time limit or a failing segment: the browser goes at once, as a whole group. A call in flight on a page
  // (a seek stuck in a layer) would otherwise wait for its own timeout.
  ctl.signal.addEventListener('abort', () => {
    const r: unknown = ctl.signal.reason;
    if (!(r instanceof RenderError && r.message === 'render finished')) void o.provider.close().catch(() => {});
  }, { once: true });
  if (o.signal.aborted) onOuterAbort(); else o.signal.addEventListener('abort', onOuterAbort, { once: true });
  const frames = still ? 1 : Math.max(1, Math.round(c.duration * c.fps));
  const deadline = setTimeout(() => ctl.abort(new RenderError('timeLimit', 'the render took too long')), o.timeLimitMs ?? 300_000 + frames * 5_000);
  const tempOut = join(dirname(o.out), `.${basename(o.out)}.render-${randomBytes(6).toString('hex')}.tmp`);
  noteCoreTemp(tempOut);
  let work: string | null = null;
  let server: CompositionServer | null = null;
  let session: CompositionSession | null = null;
  const pages: RenderPage[] = [];
  let warnings: RuntimeErrorInfo[] = [];
  let overflows: RuntimeErrorInfo[] = [];
  /**
   * The error the render reports: the browser's own failure, a user cancel, the time limit, else the first error. A call
   * that failed on a page (not a timeout) may be a renderer that crashed: the crash report is waited for, up to
   * CRASH_REPORT_MS, before the browser is closed and stops reporting.
   */
  const reason = async (e: unknown): Promise<RenderError> => {
    const lost = (e instanceof CdpError && e.code !== 'timeout') || (e instanceof RenderError && e.code === 'loadFailed');
    if (lost && !o.provider.failure && !o.signal.aborted && !ctl.signal.aborted) await o.provider.settle?.(CRASH_REPORT_MS);
    const f = o.provider.failure;
    if (f) return new RenderError(f.code, f.message);
    if (o.signal.aborted) return new RenderError('cancelled', 'cancelled');
    const r: unknown = ctl.signal.aborted ? ctl.signal.reason : null;
    if (r instanceof RenderError && r.code === 'timeLimit') return r;
    if (e instanceof RenderError && e.code !== 'cancelled') return e;
    if (r instanceof Error && !(r instanceof RenderError && r.code === 'cancelled')) return toRenderError(r);
    return toRenderError(e);
  };
  try {
    if (c.width !== o.format.width || c.height !== o.format.height) {
      throw new RenderError('compositionMismatch', `the composition is ${c.width}×${c.height}, the format ${o.format.width}×${o.format.height}`);
    }
    if (still ? !(ext in STILL_EXT) : !(ext in VIDEO_EXT)) throw new RenderError('unsupportedOutput', `cannot render ${still ? 'a still' : 'a video'} to ${ext || 'a file without extension'}`);
    const flatten = still && ext === '.png' && o.flattenOnto !== undefined;
    const ff = still && !flatten ? null : (o.ffmpeg ?? await findFfmpeg());
    if (!still && !ff) throw new RenderError('noFfmpeg', 'ffmpeg is needed to render a video');
    if (flatten && !ff) throw new RenderError('noFfmpeg', 'ffmpeg is needed to flatten a store screenshot');
    const distDir = o.distDir ?? RUNTIME_DIST_DIR;
    server = o.server ?? await startCompositionServer({ uiOrigins: [], distDir });
    session = await server.mintSession({ creativeDir: o.dir, versionDir: o.versionDir, format: o.format.id, composition: c, mode: 'render', ttlMs: (o.timeLimitMs ?? 300_000 + frames * 5_000) + 60_000,
      ...(o.media ? { media: o.media } : {}), ...(o.format.safeZone ? { safeZone: o.format.safeZone } : {}), ...(o.subtitles ? { subtitles: o.subtitles } : {}) });
    const clock = await clockSource(distDir);
    // A video at another resolution (decision 974): the output size, and the page's raster scale to reach it.
    const size = still ? { width: c.width, height: c.height } : scaledSize(c, o.short);
    const scaled = size.width !== c.width || size.height !== c.height;
    const dsf = size.width / c.width;
    const openPage = async () => {
      const p = await o.provider.open({ width: c.width, height: c.height, url: session!.url, signal: ctl.signal, purpose: 'render', ...(still ? {} : { rawFrames: true }), ...(clock ? { clockSource: clock } : {}),
        ...(scaled ? { deviceScaleFactor: dsf } : {}) });
      pages.push(p);
      const bad = failing(p.info.errors);
      if (bad.length) throw new RenderError('runtimeErrors', `the composition has errors: ${bad.map((e) => e.code).join(', ')}`, bad);
      if (p.info.frames !== frames || p.info.fps !== c.fps) throw new RenderError('compositionMismatch', 'the page and the composition disagree on frames');
      return p;
    };
    const progress = { frames: 0, total: frames };
    const tick = () => { progress.frames++; o.onProgress?.({ ...progress }); };
    o.onProgress?.({ ...progress });

    if (still) {
      const page = await openPage();
      const buf = await captureFrame(page, 0, { format: STILL_EXT[ext]!, ...(ext === '.png' ? {} : { quality: 95 }), width: c.width, height: c.height });
      const all = await page.errors();
      const bad = failing(all);
      if (bad.length) throw new RenderError('runtimeErrors', `the composition has errors: ${bad.map((e) => e.code).join(', ')}`, bad);
      warnings = warningsOf([all]);
      overflows = overflowsOf([page.info.errors, all]);
      tick();
      if (flatten) {
        // Store screenshot: the capture goes to a second temp file, flattened into `tempOut` (no alpha channel).
        const capture = join(dirname(o.out), `.${basename(o.out)}.render-${randomBytes(6).toString('hex')}.tmp`);
        noteCoreTemp(capture);
        try {
          await writeFile(capture, buf, { flag: 'wx', mode: 0o644 });
          await flattenPng(ff!, capture, tempOut, { width: c.width, height: c.height, background: o.flattenOnto! }, ctl.signal)
            .catch((e: unknown) => { throw new RenderError('ffmpegFailed', e instanceof Error ? e.message : String(e)); });
        } finally {
          await rm(capture, { force: true }).catch(() => {});
        }
      } else {
        await writeFile(tempOut, buf, { flag: 'wx', mode: 0o644 });
      }
    } else {
      work = await makeOwnedTempDir(join(o.tempDir ?? tmpdir(), 'ms-render-'));
      // The phase 8 target of the output size (scaled by its pixels), then the quality's encode (decision 974).
      const quality = o.quality ?? DEFAULT_EXPORT_QUALITY;
      const qs = qualitySettings(quality, Math.max(100, Math.round(targetKbps(o.format, c.fps) * (size.width * size.height) / (c.width * c.height))));
      const kbps = qs.kbps;
      const encoder = await chooseEncoder(ff!, o.encoder ?? qs.encoder, size.width, size.height, c.fps, kbps);
      const capture = { format: qs.capture, ...(qs.capture === 'jpeg' ? { quality: o.jpegQuality ?? qs.jpegQuality ?? 90 } : {}),
        width: Math.round(c.width * dsf), height: Math.round(c.height * dsf), ...(scaled ? { tolerance: 1 } : {}) };
      const segments = splitSegments(frames, Math.min(16, Math.max(1, Math.floor(o.parallel ?? DEFAULT_PARALLEL))));
      const wav = join(work, 'mix.wav');
      const audio = mixAudio({ ff: ff!, compDir: join(o.dir, ...o.versionDir.split('/'), 'compositions', o.format.id), clips: mixClips(c), durationSec: c.duration, outWav: wav, workDir: work, signal: ctl.signal });
      audio.catch((e: unknown) => { if (!ctl.signal.aborted) ctl.abort(toRenderError(e)); });
      const opened = await Promise.allSettled(segments.map(() => openPage()));
      const failed = opened.find((r) => r.status === 'rejected');
      if (failed) throw (failed as PromiseRejectedResult).reason;
      // Report 53: pages that give raw frames (the desktop's render windows) skip the PNG/JPEG encode, which there runs on
      // the app's UI thread; the pixels are the same as a PNG's, so the video is too.
      const raw = pages.every((p) => p.captureRaw !== undefined);
      const segFiles = await Promise.all(segments.map(async (seg, j) => {
        const page = (opened[j] as PromiseFulfilledResult<RenderPage>).value;
        const file = join(work!, `seg-${String(seg.index).padStart(2, '0')}.mp4`);
        const start = (input: string[]) => spawnFfmpeg(ff!, [...input,
          ...h264Args(encoder, kbps, c.fps, o.x264Preset ?? qs.preset, { crf: qs.crf, cap: qs.cap, ...(scaled ? { size } : {}) }), '-an', '-f', 'mp4', file], { signal: ctl.signal, stdin: true });
        try {
          await encodeSegment(page, seg, { fps: c.fps, encoded: qs.capture, ...capture, signal: ctl.signal, raw, start, onFrame: tick });
        } catch (e) {
          ctl.abort(await reason(e)); // stop the other segments at once
          throw e;
        }
        return file;
      }));
      const reports: RuntimeErrorInfo[][] = [];
      for (const p of pages) {
        const all = await p.errors();
        reports.push(all);
        const bad = failing(all);
        if (bad.length) throw new RenderError('runtimeErrors', `the composition has errors: ${bad.map((e) => e.code).join(', ')}`, bad);
      }
      warnings = warningsOf(reports);
      overflows = overflowsOf([...pages.map((p) => p.info.errors), ...reports]);
      await Promise.all(pages.splice(0).map((p) => p.close().catch(() => {})));
      const hasAudio = await audio;
      const list = join(work, 'segments.txt');
      await writeFile(list, segFiles.map(concatLine).join('\n') + '\n');
      // Soft subtitles (subtitles Task 20): mov_text in .mp4/.mov/.m4v only; a store preview keeps its own audio re-mux, so none there.
      const wanted = o.softSubtitles ?? [];
      const softOk = wanted.length > 0 && !o.storeAudio;
      if (wanted.length && !softOk) warnings = [...warnings, { code: 'softSubtitlesIgnored', message: 'soft subtitle tracks are not added to a store preview' }];
      await spawnFfmpeg(ff!, finalMuxArgs({ list, wav, hasAudio, storeAudio: o.storeAudio === true, storeKbps: STORE_AUDIO_KBPS, format: VIDEO_EXT[ext]!,
        out: hasAudio || !o.storeAudio ? tempOut : join(work, `muted${ext}`), ...(softOk ? { soft: wanted } : {}) }), { signal: ctl.signal }).done;
      // An App Store preview without audio gets a silent track of the video's length (Phase 12, spec §4.2).
      if (!hasAudio && o.storeAudio) await withSilentAudio(ff!, join(work, `muted${ext}`), tempOut, { durationSec: frames / c.fps, container: VIDEO_EXT[ext] as 'mp4' | 'mov' }, ctl.signal);
      const audioOut = hasAudio || o.storeAudio === true;
      const check = await countVideoFrames(ff!, tempOut);
      if (!check || check.frames !== frames || check.width !== size.width || check.height !== size.height) {
        throw new RenderError('ffmpegFailed', `the output has ${check ? `${check.frames} frames at ${check.width}×${check.height}` : 'no readable video'}, expected ${frames} at ${size.width}×${size.height}`);
      }
      const sha256 = await sha256File(tempOut);
      await o.beforeRename?.(tempOut);
      await rename(tempOut, o.out);
      return { file: o.out, sha256, width: size.width, height: size.height, durationSec: c.duration, frames, encoder, quality, fps: c.fps, audio: audioOut, warnings, ...(softOk ? { softSubtitles: wanted.map((t) => t.lang) } : {}), ...(overflows.length ? { textOverflows: overflows } : {}) };
    }
    const sha256 = await sha256File(tempOut);
    await o.beforeRename?.(tempOut);
    await rename(tempOut, o.out);
    return { file: o.out, sha256, width: c.width, height: c.height, durationSec: null, frames: 1, encoder: null, audio: false, warnings, ...(overflows.length ? { textOverflows: overflows } : {}) };
  } catch (e) {
    const err = await reason(e);
    // Failed: the browser goes first, as a whole group (a page may be stuck in a loop; closing it politely would wait).
    await o.provider.close().catch(() => {});
    throw err;
  } finally {
    clearTimeout(deadline);
    o.signal.removeEventListener('abort', onOuterAbort);
    if (!ctl.signal.aborted) ctl.abort(new RenderError('cancelled', 'render finished'));
    await Promise.all(pages.map((p) => p.close().catch(() => {})));
    await o.provider.close().catch(() => {});
    session?.revoke();
    if (server && !o.server) await server.close().catch(() => {});
    await rm(tempOut, { force: true }).catch(() => {});
    if (work) await rm(work, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

export interface RenderEngineOptions {
  /**
   * An injected provider factory: a **test seam** (fake providers), wins over everything else. Server phase 6: the
   * desktop app's Electron provider is gone; the server renders with system Chrome or Chrome for Testing.
   */
  provider?: ChromiumProviderFactory;
  /** The app data folder: an installed Chrome for Testing is looked for in `<appDataDir>/chromium/`. */
  appDataDir?: string;
  limits?: Partial<WatchdogLimits>;
  timeouts?: PageTimeouts;
  env?: NodeJS.ProcessEnv;
}

export interface RenderEngineInfo {
  kind: RenderEngineKind | null;
  exe?: string;
  version?: string;
}

/**
 * Which Chromium renders, resolved at each use (Chrome may be installed or Chrome for Testing downloaded meanwhile):
 * the injected factory, else system Chrome, else an installed Chrome for Testing, else none (the UI offers the download).
 */
export function createRenderEngine(o: RenderEngineOptions = {}) {
  const limits = (): WatchdogLimits => ({ timeLimitMs: 4 * 60 * 60 * 1000, ...o.limits });
  async function resolve(): Promise<{ info: RenderEngineInfo; factory: ChromiumProviderFactory | null }> {
    if (o.provider) return { info: { kind: o.provider.kind ?? 'injected' }, factory: o.provider };
    const sys = await findSystemChrome({ env: o.env });
    if (sys) return { info: { kind: 'system', exe: sys.exe, version: sys.version }, factory: async () => new ChromeProvider({ exe: sys.exe, kind: 'system', limits: limits(), timeouts: o.timeouts }) };
    if (o.appDataDir) {
      let platform;
      try { platform = cftPlatform(process.platform, await hostArch()); } catch { platform = null; }
      const cft = platform ? await findInstalledCft(o.appDataDir, platform) : null;
      if (cft) return { info: { kind: 'cft', exe: cft.exe, version: cft.version }, factory: async () => new ChromeProvider({ exe: cft.exe, kind: 'cft', limits: limits(), timeouts: o.timeouts }) };
    }
    return { info: { kind: null }, factory: null };
  }
  return {
    /** The render engine that would be used now (System check, Task 8). */
    info: async () => (await resolve()).info,
    /** A provider for one render; throws `noBrowser` when there is none. */
    async provider(): Promise<ChromiumProvider> {
      const { factory } = await resolve();
      if (!factory) throw new RenderError('noBrowser', 'no Chromium available: install Chrome, or download Chrome for Testing');
      return factory();
    },
    /** Renders with a fresh provider from this engine. */
    async render(opts: Omit<RenderCompositionOptions, 'provider'>): Promise<RenderResult> {
      return renderComposition({ ...opts, provider: await this.provider() });
    },
    /** A few small frames (storyboards, the agent's `preview_frames`) with a fresh provider from this engine. */
    async frames(opts: Omit<RenderFramesOptions, 'provider'>): Promise<RenderFramesResult> {
      return renderFrames({ ...opts, provider: await this.provider() });
    },
  };
}
export type RenderEngine = ReturnType<typeof createRenderEngine>;

