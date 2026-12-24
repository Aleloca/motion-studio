import { effectiveLinks, EXPORT_QUALITIES, type CreativeDetail, type JobSummary } from '@motion-studio/shared';
import { z } from 'zod';
import { SvcError } from './errors.ts';
import { SVC_EXPORT_PATTERN } from './export-files.ts';
import { registerSvcRoute } from './facade.ts';
import { creativePath, notPurging, own, param, parseVersionId, SVC_JOB_LIMIT, withJobSlot } from './routes-creatives.ts';

/**
 * Service API (spec §4, export): a version of the client's creative exported as a job. The job is the core's own export job
 * (rendering first what is not rendered yet, then staging the files in a download that lasts 24 h); its files come back in
 * `GET /jobs/:j` (routes-creatives.ts, `svcExportFiles`). `job.meta.export` has the formats exported (in the creative's order) and each one's slide: its
 * 1-based position in the creative's full list of formats, whichever of them the version lacks.
 */

const exportBody = z.object({
  versionId: z.string().min(1).max(200),
  image: z.enum(['png', 'jpg']).default('png'),
  video: z.literal('mp4').default('mp4'),
  quality: z.enum(EXPORT_QUALITIES).optional(),
}).strict();

registerSvcRoute({
  method: 'POST', path: '/creatives/:c/export', schema: exportBody,
  openapi: {
    summary: 'Export a version of a creative',
    description: `Exports every format of the version (a carousel's slides in order, or the single or the video) as a job: the answer is the job, and GET /jobs/:j then carries files [{ slide, format, url, expiresAt, sha256, bytes }] (links last 24 hours). image is png (the default; jpg is not available yet: 400), video is mp4. quality is standard, high or max for the videos (default: the creative's own renders). Exporting renders what is not rendered yet, so it can take minutes. A version that used a purged asset cannot be exported (409 conflict): start a new turn. At most ${SVC_JOB_LIMIT} jobs of a client queued or running at once (429 rate-limited).`,
    responses: { 202: { description: 'Started', schema: z.object({ jobId: z.string() }) } },
  },
  handler: async (ctx, req) => {
    const creative = own(ctx, 'creative', param(req, 'c'));
    const b = req.body as z.infer<typeof exportBody>;
    const n = parseVersionId(creative.publicId, b.versionId);
    if (n === null) throw new SvcError(404, 'not-found', 'Not found.');
    if (b.image === 'jpg') throw new SvcError(400, 'invalid-request', 'image: jpg is not available yet: images are exported as png.');
    const base = creativePath(creative);
    const detail = await ctx.call<CreativeDetail>('GET', base);
    const version = detail.versions.find((v) => v.n === n);
    if (!version) throw new SvcError(404, 'not-found', 'Not found.');
    if (version.assetRemoved) throw new SvcError(409, 'conflict', 'An asset this version used was purged, and its outputs with it: start a new turn, then export the new version.');
    const has = new Set([...(version.compositions ?? []).map((c) => c.format), ...version.outputs.map((o) => o.format)]);
    const brief = detail.creative.brief;
    const wanted = brief.formats.filter((f) => has.has(f));
    if (!wanted.length) throw new SvcError(409, 'conflict', 'This version has nothing to export.');
    // Linked formats follow their primary (the app's export rule): picked through it, never on their own.
    const links = effectiveLinks(brief.links, brief.formats);
    const picks = Object.fromEntries(wanted.filter((f) => !Object.hasOwn(links, f)).map((f) => [f, n]));
    const followers = wanted.filter((f) => Object.hasOwn(links, f));
    const follow = followers.every((f) => Object.hasOwn(picks, links[f]!)) ? followers : Object.fromEntries(followers.map((f) => [f, n]));
    return withJobSlot(ctx, async () => {
      notPurging(ctx, creative);
      const { job: started } = await ctx.call<{ job: JobSummary | null }>('POST', `${base}/export`, {
        background: true, pattern: SVC_EXPORT_PATTERN, ...(Object.keys(picks).length ? { picks } : {}), ...(followers.length ? { follow } : {}),
        ...(b.quality !== undefined ? { quality: b.quality } : {}),
      });
      if (!started) throw new SvcError(500, 'internal', 'Something went wrong on the server.');
      const job = ctx.objects.add({
        clientId: ctx.client.id, kind: 'job', externalRef: null, workspaceId: creative.workspaceId, projectSlug: creative.projectSlug, internalId: started.id,
        meta: { creativeId: creative.publicId, export: { versionId: b.versionId, formats: wanted, slides: wanted.map((f) => brief.formats.indexOf(f) + 1) } },
      });
      return { job, creative, result: { status: 202, body: { jobId: job.publicId } } };
    });
  },
});
