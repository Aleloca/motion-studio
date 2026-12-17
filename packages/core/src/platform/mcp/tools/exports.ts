import { effectiveLinks, type CreativeDetail, type JobSummary } from '@motion-studio/shared';
import { z } from 'zod';
import { workspaceId } from './account.ts';
import { creativeArg, creativePath, projectArg, routes, wsArg, type AtCreative } from './common.ts';
import { DOWNLOAD_ROUTE, exportDone, JOBS_ROUTE, stillRunning, waitForJob } from './jobs.ts';
import { errorResult, type AddMcpTool } from './registry.ts';

/**
 * Remote MCP, Task 7 (spec §5.8, §5.9): `export` makes a creative's files on the server, as the app's Export does (rendering
 * first what is not rendered yet), as a background export job. Waited for up to `JOB_WAIT_MS`; then its download's files
 * come back as signed links (valid while the download exists, 24 h), or the job's id for `wait_job`.
 */

const C = '/api/w/:ws/projects/:slug/creatives/:c';

export function registerExportTools(add: AddMcpTool): void {
  add({
    name: 'export',
    description: 'Exports a creative\'s files (rendering first what is not rendered yet: this can take minutes) and answers download links for the person '
      + '(any browser, no login, valid 24 hours), one per file and a zip. `version` defaults to the latest, `formats` to every format of that version. '
      + 'If it is not done in about 200 s the answer is `{ job, done: false }`: call wait_job with it and `project`.',
    routes: routes(`GET ${C}`, `POST ${C}/export`, JOBS_ROUTE, DOWNLOAD_ROUTE),
    input: {
      workspace: wsArg, project: projectArg, creative: creativeArg, version: z.number().int().min(1).optional(),
      formats: z.array(z.string().min(1)).min(1).optional().describe('format ids (default: every format of that version)'),
    },
    run: async (ctx, a: AtCreative & { version?: number; formats?: string[] }) => {
      const base = await creativePath(ctx, a);
      const detail = await ctx.call<CreativeDetail>('GET', base);
      const n = a.version ?? Math.max(0, ...detail.versions.map((v) => v.n));
      const v = detail.versions.find((x) => x.n === n);
      if (!v) return errorResult(n ? `${a.creative} has no v${n}.` : `${a.creative} has no version yet.`);
      const has = new Set([...(v.compositions ?? []).map((c) => c.format), ...v.outputs.map((o) => o.format)]);
      const brief = detail.creative.brief;
      const wanted = a.formats ?? brief.formats.filter((f) => has.has(f));
      const missing = wanted.filter((f) => !has.has(f));
      if (missing.length) return errorResult(`${a.creative} v${n} has no ${missing.join(', ')}. It has: ${[...has].join(', ') || 'nothing to export'}.`);
      if (!wanted.length) return errorResult(`${a.creative} v${n} has nothing to export.`);
      // Linked formats follow their primary (the app's export rule): picked through it, never on their own. A follower whose
      // primary is exported too follows that pick (the list form); alone, it names its version (the record form).
      const links = effectiveLinks(brief.links, brief.formats);
      const picks = Object.fromEntries(wanted.filter((f) => !Object.hasOwn(links, f)).map((f) => [f, n]));
      const followers = wanted.filter((f) => Object.hasOwn(links, f));
      const follow = followers.every((f) => Object.hasOwn(picks, links[f]!)) ? followers : Object.fromEntries(followers.map((f) => [f, n]));
      const { job } = await ctx.call<{ job: JobSummary }>('POST', `${base}/export`, {
        background: true, ...(Object.keys(picks).length ? { picks } : {}), ...(followers.length ? { follow } : {}),
      });
      const ws = await workspaceId(ctx, a.workspace);
      const { done, job: now } = await waitForJob(ctx, ws, job.id);
      if (!done) return stillRunning(now, `The export of ${a.creative} v${n}`);
      return exportDone(ctx, ws, a.project, now);
    },
  });
}
