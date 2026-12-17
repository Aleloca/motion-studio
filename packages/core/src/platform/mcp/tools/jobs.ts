import type { ExportDownload, JobSummary } from '@motion-studio/shared';
import { z } from 'zod';
import { downloadLink } from '../links.ts';
import { workspaceId } from './account.ts';
import { jsonResult, projectArg, routes, wsArg, wsPath, type AtWs } from './common.ts';
import { errorResult, McpToolError, textResult, type AddMcpTool, type McpContext, type McpResult } from './registry.ts';

/**
 * Remote MCP (spec §5.9): long work. Renders, exports, generations and subtitles are jobs of the workspace's core. A tool
 * that starts one waits for it at most `JOB_WAIT_MS` (under claude.ai's 240 s per call); a job still running then is
 * answered `{ job, done: false }`, and `wait_job` waits another slice.
 */

/** Global Constraints: the longest a tool waits for a job it started. */
export const JOB_WAIT_MS = 200_000;

/** How a job is waited for: polled every `pollMs`, for at most `maxMs` (tests shorten both). */
export const jobWait = { pollMs: 2000, maxMs: JOB_WAIT_MS };

/** A job as the tools read it: the workspace's job list's entry. */
export type JobView = JobSummary;

const ENDED = new Set(['succeeded', 'failed', 'cancelled']);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const JOBS_ROUTE = 'GET /api/w/:ws/jobs';

/**
 * Waits for job `jobId` of workspace `ws` (its id), polling `GET /api/w/<ws>/jobs` every `jobWait.pollMs`, for at most
 * `ms`: `done` once it ended (succeeded, failed or cancelled), else the job as it is when the time is up. A job the list
 * no longer shows (three polls in a row) is a 404. `stop`: a job it says yes to is answered at once (not done).
 */
export async function waitForJob(ctx: McpContext, ws: string, jobId: string, ms: number = jobWait.maxMs, stop?: (job: JobView) => boolean): Promise<{ done: boolean; job: JobView }> {
  const deadline = Date.now() + ms;
  let missing = 0;
  for (;;) {
    const job = (await ctx.call<JobSummary[]>('GET', `/api/w/${encodeURIComponent(ws)}/jobs`)).find((j) => j.id === jobId);
    if (!job) {
      if (++missing >= 3) throw new McpToolError(404, 'job-gone', 'The server no longer lists this job (it may have restarted). For a video analysis, call get_video_analysis with the same video: it gives the result, or says what to do. For anything else, check the result in the app.');
    } else {
      missing = 0;
      if (ENDED.has(job.state)) return { done: true, job };
      if (Date.now() >= deadline || stop?.(job)) return { done: false, job };
    }
    await sleep(Math.max(0, Math.min(jobWait.pollMs, deadline - Date.now())));
  }
}

/** A video analysis that asks the person something (its length, its transcription): it goes on only once answered. */
const analysisAsks = (job: JobView): boolean =>
  job.kind === 'video-analysis' && job.state === 'queued' && (job.waitReason === 'video-long' || job.waitReason === 'transcription-choice');

/** The job's id when it is still running: what the person's Claude passes to `wait_job`. `then`: what to call once it is done. */
export function stillRunning(job: JobView, what: string, then = ''): McpResult {
  return jsonResult(`${what} is still running on the server. Call wait_job with this job to wait more (nothing to redo)${then}.`, { job: job.id, done: false, state: job.state, label: job.label });
}

/** A job that ended without succeeding, as an error. */
export function jobFailed(job: JobView): McpResult {
  return errorResult(job.state === 'cancelled' ? `The job was cancelled${job.error ? `: ${job.error}` : ''}.` : `The job failed: ${job.error ?? 'no reason given'}`);
}

/**
 * Spec §5.8: an export's files as signed links on the platform origin, valid while the download exists (its own
 * `expiresAt`, 24 h): one per file, and one for the zip of them all when there is one.
 */
export function downloadLinks(ctx: McpContext, ws: string, project: string, d: ExportDownload): { files: Array<{ name: string; url: string }>; zip: string | null; expiresAt: string } {
  return {
    files: d.files.map((name) => ({ name, url: downloadLink(ctx.origin, ws, project, d.id, name, d.expiresAt) })),
    zip: d.zipBytes === null ? null : downloadLink(ctx.origin, ws, project, d.id, 'zip', d.expiresAt),
    expiresAt: new Date(d.expiresAt).toISOString(),
  };
}

/** The download route `exportDone` asks first, as the person (members only, as the app's downloads). */
export const DOWNLOAD_ROUTE = 'GET /api/w/:ws/projects/:slug/downloads/:id';

/**
 * A finished export job: its links (or the reason there are none). The job list is every role's and every job's, so the
 * links are signed only after the person's own request for that download, in that project, passes: the core's route
 * policy (members only, as the app's downloads: a viewer gets the UI's 403) and its project/download check.
 */
export async function exportDone(ctx: McpContext, ws: string, project: string, job: JobView): Promise<McpResult> {
  if (job.state !== 'succeeded') return jobFailed(job);
  const d = job.export?.download;
  if (!d) return textResult('The export finished but made no download: check it in the app.');
  await ctx.call('GET', `/api/w/${encodeURIComponent(ws)}/projects/${encodeURIComponent(project)}/downloads/${encodeURIComponent(d.id)}`);
  const links = downloadLinks(ctx, ws, project, d);
  const notes = [...(job.export?.skipped ?? []).map((s) => `Left out: ${s}`), ...(job.export?.excluded ?? []).map((x) => `Not copied (render problems): ${x.format} v${x.version}: ${x.problems.join('; ')}`)];
  return jsonResult([
    `Exported ${d.files.length} file(s). Give the person these links (any browser, no login) until ${links.expiresAt}${links.zip ? '; `zip` has them all in one file' : ''}.`,
    ...notes,
  ].join('\n'), links);
}

export function registerJobTools(add: AddMcpTool): void {
  add({
    name: 'wait_job',
    description: 'Waits again (up to about 200 s) for a job a tool answered with `done: false` (an export, a render, a generation, subtitles, a video analysis). '
      + 'Pass `project` for an export: its answer then carries the download links. After a video analysis, call get_video_analysis for the result.',
    routes: routes(JOBS_ROUTE, DOWNLOAD_ROUTE),
    input: {
      workspace: wsArg, job: z.string().describe('the job id the tool answered'),
      project: projectArg.optional().describe('the project slug (for an export: to sign its download links)'),
    },
    run: async (ctx, a: AtWs & { job: string; project?: string }) => {
      const ws = await workspaceId(ctx, a.workspace);
      const { done, job } = await waitForJob(ctx, ws, a.job, jobWait.maxMs, analysisAsks);
      if (!done && analysisAsks(job)) {
        return jsonResult(`${job.label}: it is on hold. If the person already chose transcription "whisper", its model is being downloaded: do not ask again, call analyze_video with the same video, without redo, and the same transcription value. Otherwise it waits for their answer: call analyze_video with the same video, without redo, to read the question.`, { job: job.id, done: false, state: job.state });
      }
      if (!done) return stillRunning(job, job.label);
      if (job.kind === 'export' && a.project !== undefined) return exportDone(ctx, ws, a.project, job);
      if (job.state !== 'succeeded') return jobFailed(job);
      return jsonResult(`Done: ${job.label}.${job.kind === 'export' ? ' Call wait_job again with `project` for the download links.' : job.kind === 'video-analysis' ? ' Call get_video_analysis with the same video for the result and its links.' : ''}`, { job: job.id, done: true, kind: job.kind });
    },
  });

  add({
    name: 'cancel_job',
    description: 'Stops a job of the workspace (an export, a render, a generation, subtitles, a video analysis) that is queued or running. Only the person who started it, or an admin, may.',
    routes: routes('POST /api/w/:ws/jobs/:id/cancel'),
    input: { workspace: wsArg, job: z.string().describe('the job id') },
    run: async (ctx, a: AtWs & { job: string }) => {
      await ctx.call('POST', `${await wsPath(ctx, a)}/jobs/${encodeURIComponent(a.job)}/cancel`);
      return textResult(`Asked the server to cancel job ${a.job}.`);
    },
  });
}
