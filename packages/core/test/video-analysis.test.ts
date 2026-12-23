import { copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { messages } from '@motion-studio/shared';
import { execCommand, type CommandExec, type CommandResult } from '../src/exec.ts';
import { parseSidecar } from '../src/analysis/sidecar.ts';
import type { MediaTools } from '../src/media/media-tools.ts';
import { planFrames } from '../src/analysis/frames.ts';
import { hashVideo } from '../src/analysis/video-hash.ts';
import { analysisApp, analysisHelpers, wholeWrite, type AnalysisApp } from './helpers/analysis-app.ts';
import { hasFfmpeg, twoScenes } from './helpers/analysis-fixtures.ts';

const it_ = messages('it');
let fx: { silent: string; tone: string; other: string };
beforeAll(async () => {
  if (!hasFfmpeg) return;
  const dir = await mkdtemp(join(tmpdir(), 'ms-va-fx-'));
  fx = { silent: await twoScenes(join(dir, 'silent.mp4'), 'silent'), tone: await twoScenes(join(dir, 'tone.mp4'), 'tone'), other: await twoScenes(join(dir, 'other.mp4'), 'none') };
}, 60_000);

const sidecarOf = async (t: AnalysisApp, name: string) => {
  const text = await readFile(join(t.projectDir, 'assets', '.analysis', `${name}.md`), 'utf8').catch(() => null);
  return text === null ? null : parseSidecar(text);
};

/** Runs one whole analysis of `file` with a full write; returns the run. */
async function analyse(t: AnalysisApp, h: ReturnType<typeof analysisHelpers>, file: string, index = t.runner.runs.length) {
  const [v] = await t.analyses.ensure(t.ref, [file], { from: 'brief' });
  const run = await t.runner.next(index);
  expect((await h.tool(run, 'write_video_analysis', wholeWrite(8))).statusCode).toBe(200);
  run.finish({ write: false });
  await t.analyses.settled(v!.jobId!);
  return run;
}

/**
 * A stub ffmpeg (the chunked and long cases): scene detection prints the given cuts, each frame grab writes a small file,
 * audio extraction writes a wav and the silence report prints nothing (speech).
 */
function stubFf(cuts: number[], o: { audio?: boolean; wavs?: string[] } = {}): CommandExec {
  return async (cmd, args): Promise<CommandResult> => {
    const ok = (stderr = ''): CommandResult => ({ code: 0, stdout: '', stderr, notFound: false });
    if (cmd !== 'ffmpeg') return ok();
    const out = args.at(-1)!;
    if (args.includes('mjpeg')) { await writeFile(out, 'jpeg'); return ok(); }
    if (args.includes('pcm_s16le')) {
      if (!o.audio) return { code: 1, stdout: '', stderr: 'no audio', notFound: false };
      await writeFile(out, Buffer.alloc(1000));
      o.wavs?.push(out);
      return ok();
    }
    if (args.some((a) => a.startsWith('silencedetect'))) return ok('');
    return ok(cuts.map((c, n) => `[Parsed_showinfo_1 @ 0x1] n:${n} pts:${c * 25} pts_time:${c} duration:1`).join('\n'));
  };
}

describe.skipIf(!hasFfmpeg)('VideoAnalysisService', () => {
  it('a short video: one whole run, the sidecar is written and committed', async () => {
    const t = await analysisApp();
    const h = analysisHelpers(t);
    await copyFile(fx.silent, join(t.projectDir, 'assets', 'clip.mp4'));
    const [v] = await t.analyses.ensure(t.ref, ['assets/clip.mp4', 'assets/logo.png'], { from: 'brief' });
    expect(v).toMatchObject({ file: 'assets/clip.mp4' });
    expect((await h.analysisJobs()).map((j) => j.kind)).toEqual(['video-analysis']);
    const run = await t.runner.next(0);
    const sha = (await hashVideo(join(t.projectDir, 'assets', 'clip.mp4'))).sha256;
    const framesDir = join(t.projectDir, '.studio', 'cache', 'analysis', sha);
    expect(run.req.addDirs).toEqual([framesDir]);
    expect(run.req.prompt).toContain(join(framesDir, 'f-00000000.jpg'));
    expect(run.req.prompt).toContain(join(framesDir, 'f-00004000.jpg'));
    expect(existsSync(join(framesDir, 'f-00004000.jpg'))).toBe(true);
    expect((await h.tool(run, 'write_video_analysis', wholeWrite(8))).statusCode).toBe(200);
    run.finish({ write: false });
    await t.analyses.settled(v!.jobId!);
    const s = await sidecarOf(t, 'clip.mp4');
    expect(s!.header).toMatchObject({ asset: 'assets/clip.mp4', sha256: sha, transcript: 'none-no-speech', hasAudio: true, width: 320, height: 240, edited: false });
    expect(s!.body).toContain('- [00:00–00:08] Logo on white');
    const log = await execCommand('git', ['-C', t.projectDir, 'log', '-1', '--format=%s']);
    expect(log.stdout.trim()).toBe(it_.videoAnalysis.commit({ file: 'clip.mp4' }));
    // The job settles before its last broadcast reaches the socket: wait for it.
    await vi.waitFor(() => expect(h.views().filter((m) => m.file === 'assets/clip.mp4').at(-1)!.view.state).toBe('ready'), { timeout: 10_000 });
    await vi.waitFor(async () => expect((await h.analysisJobs())[0]!.state).toBe('succeeded'), { timeout: 10_000 });
  }, 60_000);

  it('speech without a transcription method: none-skipped', async () => {
    const t = await analysisApp();
    const h = analysisHelpers(t);
    await copyFile(fx.tone, join(t.projectDir, 'assets', 'tone.mp4'));
    await analyse(t, h, 'assets/tone.mp4');
    expect((await sidecarOf(t, 'tone.mp4'))!.header.transcript).toBe('none-skipped');
  }, 60_000);

  it('same content twice: one job, every copy gets its own sidecar; a fresh sidecar is not analysed again', async () => {
    const t = await analysisApp();
    const h = analysisHelpers(t);
    await copyFile(fx.silent, join(t.projectDir, 'assets', 'clip.mp4'));
    await copyFile(fx.silent, join(t.projectDir, 'assets', 'copy.mp4'));
    await t.analyses.ensure(t.ref, ['assets/clip.mp4'], { from: 'brief' });
    await t.analyses.ensure(t.ref, ['assets/clip.mp4', 'assets/copy.mp4'], { from: 'brief' });
    expect(await h.analysisJobs()).toHaveLength(1);
    const run = await t.runner.next(0);
    await h.tool(run, 'write_video_analysis', wholeWrite(8));
    run.finish({ write: false });
    await t.analyses.settled((await h.analysisJobs())[0]!.id);
    expect((await sidecarOf(t, 'clip.mp4'))!.header.asset).toBe('assets/clip.mp4');
    expect((await sidecarOf(t, 'copy.mp4'))!.header.asset).toBe('assets/copy.mp4');
    const again = await t.analyses.ensure(t.ref, ['assets/clip.mp4', 'assets/copy.mp4'], { from: 'brief' });
    expect(again.map((v) => v.state)).toEqual(['ready', 'ready']);
    expect(await h.analysisJobs()).toHaveLength(1);
  }, 60_000);

  it('a changed file is analysed again', async () => {
    const t = await analysisApp();
    const h = analysisHelpers(t);
    await copyFile(fx.silent, join(t.projectDir, 'assets', 'clip.mp4'));
    await analyse(t, h, 'assets/clip.mp4');
    await copyFile(fx.other, join(t.projectDir, 'assets', 'clip.mp4'));
    expect((await t.analyses.view(t.ref, 'assets/clip.mp4')).state).toBe('stale');
    await analyse(t, h, 'assets/clip.mp4', 1);
    expect(await h.analysisJobs()).toHaveLength(2);
    expect((await sidecarOf(t, 'clip.mp4'))!.header).toMatchObject({ hasAudio: false, transcript: 'none-no-speech' });
  }, 60_000);

  it('the video changes during the analysis: the sidecar is not written, the analysis is queued again', async () => {
    const t = await analysisApp();
    const h = analysisHelpers(t);
    await copyFile(fx.silent, join(t.projectDir, 'assets', 'clip.mp4'));
    const [v] = await t.analyses.ensure(t.ref, ['assets/clip.mp4'], { from: 'brief' });
    const run = await t.runner.next(0);
    await copyFile(fx.other, join(t.projectDir, 'assets', 'clip.mp4'));
    await h.tool(run, 'write_video_analysis', wholeWrite(8));
    run.finish({ write: false });
    await t.analyses.settled(v!.jobId!);
    expect(await sidecarOf(t, 'clip.mp4')).toBeNull();
    await vi.waitFor(async () => expect(await h.analysisJobs()).toHaveLength(2));
    const second = await t.runner.next(1);
    expect(second.req.prompt).toContain((await hashVideo(join(t.projectDir, 'assets', 'clip.mp4'))).sha256);
  }, 60_000);
});

describe('VideoAnalysisService with a stub ffmpeg', () => {
  const longMedia = (durationSec: number, audio = false) => (real: MediaTools): MediaTools => ({
    ...real, available: true, probe: async () => ({ width: 640, height: 360, durationSec, fps: 25, audio }),
  });

  it('90 frames: two chunk runs then a final run', async () => {
    const cuts = Array.from({ length: 89 }, (_, i) => i + 1);
    const t = await analysisApp({ media: longMedia(89.4), ffExec: stubFf(cuts) });
    const h = analysisHelpers(t);
    const file = await h.put('long.mp4', 'fake video');
    const [v] = await t.analyses.ensure(t.ref, [file], { from: 'brief' });
    const first = await t.runner.next(0);
    expect(first.req.prompt).toContain('part 1 of 2');
    expect(first.req.prompt).toContain('f-00079000.jpg');
    expect(first.req.prompt).not.toContain('f-00080000.jpg');
    expect((await h.tool(first, 'write_video_analysis', { summary: 'x' })).statusCode).toBe(400);
    expect((await h.tool(first, 'write_video_analysis', { timeline: [{ from: 0, to: 80, onScreen: 'First part', frame: 'f-00000000.jpg' }] })).statusCode).toBe(200);
    first.finish({ write: false });
    const second = await t.runner.next(1);
    expect(second.req.prompt).toContain('part 2 of 2, from 01:20 to 01:29');
    expect((await h.tool(second, 'write_video_analysis', { timeline: [{ from: 80, to: 89, onScreen: 'Second part', frame: 'f-00089000.jpg' }] })).statusCode).toBe(200);
    second.finish({ write: false });
    const final = await t.runner.next(2);
    expect(final.req.prompt).toContain('"First part"');
    expect(final.req.prompt).toContain('"Second part"');
    expect(final.req.prompt).not.toContain('.studio/cache/analysis');
    const { timeline: _t, ...rest } = wholeWrite(89);
    expect((await h.tool(final, 'write_video_analysis', rest)).statusCode).toBe(200);
    final.finish({ write: false });
    await t.analyses.settled(v!.jobId!);
    const s = await sidecarOf(t, 'long.mp4');
    expect(s!.body).toContain('- [00:00–01:20] First part');
    expect(s!.body).toContain('- [01:20–01:29] Second part');
    expect(s!.body).toContain('A short demo.');
  });

  it('is written in the language asked for, else in the app\'s; asked again after a replaced video too', async () => {
    const t = await analysisApp({ media: longMedia(5), ffExec: stubFf([]) });
    const h = analysisHelpers(t);
    const file = await h.put('clip.mp4', 'fake video');
    const [v] = await t.analyses.ensure(t.ref, [file], { from: 'library', language: 'fr' });
    const run = await t.runner.next(0);
    expect(run.req.prompt).toContain('in French');
    await h.put('clip.mp4', 'another video');
    await h.tool(run, 'write_video_analysis', wholeWrite(5));
    run.finish({ write: false });
    await t.analyses.settled(v!.jobId!);
    const second = await t.runner.next(1);
    expect(second.req.prompt).toContain('in French');
    await t.analyses.cancel(t.ref, file);
    const other = await h.put('other.mp4', 'a third video');
    await t.analyses.ensure(t.ref, [other], { from: 'library' });
    expect((await t.runner.next(2)).req.prompt).toContain('in Italian');
    await t.analyses.cancel(t.ref, other);
  });

  it('a chunk run without a write fails the analysis', async () => {
    const wavs: string[] = [];
    const t = await analysisApp({ media: longMedia(20, true), ffExec: stubFf([10], { audio: true, wavs }) });
    const h = analysisHelpers(t);
    const file = await h.put('clip.mp4', 'fake video');
    const [v] = await t.analyses.ensure(t.ref, [file], { from: 'brief' });
    const run = await t.runner.next(0);
    expect(run.req.prompt).toContain('not transcribed');
    run.finish({ write: false });
    await t.analyses.settled(v!.jobId!);
    const view = await t.analyses.view(t.ref, file);
    expect(view.state).toBe('error');
    expect(view.error).toBe(it_.errors.analysisNoWrite);
    expect(await sidecarOf(t, 'clip.mp4')).toBeNull();
    expect((await h.analysisJobs())[0]).toMatchObject({ state: 'failed' });
    expect(wavs).toHaveLength(1);
    expect(existsSync(wavs[0]!)).toBe(false);
  });

  it('an internal failure shows a plain translated line in the library, its detail only in the log (user report 95)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // Scene detection fails: frames.ts throws its English "scene detection failed (1)".
      const failing: CommandExec = async () => ({ code: 1, stdout: '', stderr: 'boom', notFound: false });
      const t = await analysisApp({ media: longMedia(20), ffExec: failing });
      const h = analysisHelpers(t);
      const file = await h.put('clip.mp4', 'fake video');
      const [v] = await t.analyses.ensure(t.ref, [file], { from: 'library' });
      await t.analyses.settled(v!.jobId!);
      const view = await t.analyses.view(t.ref, file);
      expect(view.state).toBe('error');
      expect(view.error).toBe(it_.errors.analysisInternal);
      expect(view.error).not.toContain('scene detection');
      const job = (await h.analysisJobs())[0] as { state: string; error?: string };
      expect(job.state).toBe('failed');
      expect(JSON.stringify(job)).not.toContain('scene detection');
      expect(warn.mock.calls.some((c) => String(c[0]).includes('scene detection failed (1)') && String(c[0]).includes(file))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('a long video waits for confirmation, then follows the reduced plan', async () => {
    const t = await analysisApp({ media: longMedia(1300), ffExec: stubFf([]) });
    const h = analysisHelpers(t);
    const file = await h.put('talk.mp4', 'fake long video');
    const [v] = await t.analyses.ensure(t.ref, [file], { from: 'brief' });
    const frames = planFrames([], 1300, 'full').length, reduced = planFrames([], 1300, 'reduced').length;
    expect(v).toMatchObject({ state: 'waiting', pending: { kind: 'long', frames, reducedFrames: reduced, tokens: frames * 800, reducedTokens: reduced * 800 } });
    expect((await h.analysisJobs())[0]).toMatchObject({ state: 'queued', waitReason: 'video-long' });
    expect(t.analyses.activeFor(t.ref, [file])).toEqual([]);
    expect(t.runner.runs).toHaveLength(0);
    await t.analyses.confirmLong(t.ref, file, 'reduced');
    const run = await t.runner.next(0);
    expect(run.req.prompt).toContain('f-00030000.jpg');
    expect(run.req.prompt).not.toContain('f-00010000.jpg');
    await t.analyses.cancel(t.ref, file);
  });

  it('without the studio tools nothing is queued', async () => {
    const t = await analysisApp({ media: longMedia(10), ffExec: stubFf([]), mcp: false });
    const h = analysisHelpers(t);
    const file = await h.put('clip.mp4', 'x');
    expect((await t.analyses.ensure(t.ref, [file]))[0]!.state).toBe('none');
    expect(await h.analysisJobs()).toHaveLength(0);
  });
});

describe('sweepAnalysisFrames', () => {
  it('removes old key frames, never a content in use', async () => {
    const { mkdir, utimes } = await import('node:fs/promises');
    const { sweepAnalysisFrames } = await import('../src/creatives/cache-sweep.ts');
    const dir = await mkdtemp(join(tmpdir(), 'ms-va-sweep-'));
    const root = join(dir, '.studio', 'cache', 'analysis');
    for (const sha of ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)]) {
      await mkdir(join(root, sha), { recursive: true });
      await writeFile(join(root, sha, 'f-00000000.jpg'), 'x');
    }
    const old = new Date(Date.now() - 40 * 24 * 3600 * 1000);
    for (const sha of ['a'.repeat(64), 'b'.repeat(64)]) { await utimes(join(root, sha, 'f-00000000.jpg'), old, old); await utimes(join(root, sha), old, old); }
    const removed = await sweepAnalysisFrames(dir, { inUse: (sha) => sha === 'b'.repeat(64) });
    expect(removed).toEqual([join(root, 'a'.repeat(64))]);
    expect(existsSync(join(root, 'b'.repeat(64)))).toBe(true);
    expect(existsSync(join(root, 'c'.repeat(64)))).toBe(true);
  });
});

describe('review round (decisions 1536-1540)', () => {
  const media = (durationSec: number) => (real: MediaTools): MediaTools => ({ ...real, available: true, probe: async () => ({ width: 640, height: 360, durationSec, fps: 25, audio: false }) });

  it('a cancel stops the scene detection at once: the job settles cancelled and frees the slot', async () => {
    const signals: AbortSignal[] = [];
    const hang: CommandExec = (_cmd, _args, o) => new Promise((res) => {
      if (o?.signal) signals.push(o.signal);
      o?.signal?.addEventListener('abort', () => res({ code: -1, stdout: '', stderr: '', notFound: false, aborted: true }));
    });
    const t = await analysisApp({ media: media(600), ffExec: hang });
    const h = analysisHelpers(t);
    const file = await h.put('clip.mp4', 'fake');
    const [v] = await t.analyses.ensure(t.ref, [file]);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(t.analyses.cancel(t.ref, file)).toBe(true);
    await t.analyses.settled(v!.jobId!);
    expect((await h.analysisJobs())[0]!.state).toBe('cancelled');
    expect(signals[0]!.aborted).toBe(true);
  });

  it('a video renamed during its analysis: the new name gets a new analysis, never the cancelled one', async () => {
    const t = await analysisApp({ media: media(8), ffExec: stubFf([]) });
    const h = analysisHelpers(t);
    const file = await h.put('a.mp4', 'same content');
    await t.analyses.ensure(t.ref, [file]);
    const first = await t.runner.next(0);
    const { rename } = await import('node:fs/promises');
    await rename(join(t.projectDir, 'assets', 'a.mp4'), join(t.projectDir, 'assets', 'b.mp4'));
    t.analyses.cancel(t.ref, file);
    const [b] = await t.analyses.ensure(t.ref, ['assets/b.mp4']);
    expect(first.cancelled).toBe(true);
    expect(b).toMatchObject({ state: expect.stringMatching(/queued|running/) });
    const states = (await h.analysisJobs()).map((j) => j.state);
    expect(states).toHaveLength(2);
    expect(states).toContain('cancelled');
    const second = await t.runner.next(1);
    expect((await h.tool(second, 'write_video_analysis', wholeWrite(8))).statusCode).toBe(200);
    second.finish({ write: false });
    await t.analyses.settled(b!.jobId!);
    expect((await sidecarOf(t, 'b.mp4'))!.header.asset).toBe('assets/b.mp4');
    expect(await sidecarOf(t, 'a.mp4')).toBeNull();
  });

  it('final review I4: the analyses a wait is for are handed to its link (an automatic turn makes them its children)', async () => {
    const t = await analysisApp({ media: media(8), ffExec: stubFf([]) });
    const h = analysisHelpers(t);
    const file = await h.put('clip.mp4', 'x');
    await t.analyses.ensure(t.ref, [file]);
    const [job] = await h.analysisJobs();
    const linked: string[] = [];
    const ac = new AbortController();
    const r = await t.analyses.waitForBrief(t.ref, 'c1', [file], ac.signal, { note: async () => { ac.abort(); }, link: (id) => linked.push(id) });
    expect(r).toBe('aborted');
    expect(linked).toEqual([job!.id]);
    t.analyses.cancel(t.ref, file);
  });

  it('a wait aborted while its chat line is written ends aborted', async () => {
    const t = await analysisApp({ media: media(8), ffExec: stubFf([]) });
    const h = analysisHelpers(t);
    const file = await h.put('clip.mp4', 'x');
    await t.analyses.ensure(t.ref, [file]);
    const ac = new AbortController();
    const r = await t.analyses.waitForBrief(t.ref, 'c1', [file], ac.signal, { note: async () => { ac.abort(); } });
    expect(r).toBe('aborted');
    expect(t.analyses.waitingFiles(t.ref, 'c1')).toEqual([]);
    t.analyses.cancel(t.ref, file);
  });
});
