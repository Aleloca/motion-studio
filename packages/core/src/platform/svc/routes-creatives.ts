import type { FastifyRequest } from 'fastify';
import type { CreativeDetail, JobSummary } from '@motion-studio/shared';
import { z } from 'zod';
import type { TurnOutcome } from '../../creatives/creative-turns.ts';
import { KeyedMutex } from '../../keyed-mutex.ts';
import { McpToolError } from '../mcp/tools/registry.ts';
import { SVC_KIND_FORMATS, svcCreativeBody, svcCreativeInput, type SvcCreativeInput } from './brief.ts';
import { purgedError, refPurgedError, SVC_MESSAGES, SvcError } from './errors.ts';
import { recordedExportJob, svcExportFiles, type SvcFile } from './export-files.ts';
import { registerSvcRoute, type SvcContext } from './facade.ts';
import type { SvcKind, SvcObject } from './objects.ts';

/**
 * Service API (spec §4–§6): creatives composed by the server's agent, change turns, each job's status with its cost, and
 * usage. Every handler resolves the client's own objects first (`ctx.objects.get`, else 404) and calls the core only inside
 * their project, as the client's actor.
 *
 * A job object's `internalId` is the core's job id; its `meta.creativeId` is the public id of the creative it belongs to.
 * A creative object's `internalId` is the creative's slug; its `meta` holds `kind`, `format` (the preset) and `slides`.
 */

const enc = encodeURIComponent;

/** At most this many jobs of one client queued or running at once (spec "My calls"). */
export const SVC_JOB_LIMIT = 4;
/** A turn whose job ended this recently without a recorded outcome is still settling: it answers `running` meanwhile. */
const SETTLE_GRACE_MS = 30_000;

export type SvcJobStatus = 'queued' | 'running' | 'done' | 'failed' | 'needs_confirmation' | 'cancelled';

/** The version's public id: the creative's public id, a dot and the version number. */
export const versionIdOf = (creativeId: string, n: number): string => `${creativeId}.v${n}`;
/** The version number of `versionId` when it is one of `creativeId`'s; null for anything else (the routes answer 404). */
export function parseVersionId(creativeId: string, versionId: string): number | null {
  const prefix = `${creativeId}.v`;
  if (!versionId.startsWith(prefix)) return null;
  const rest = versionId.slice(prefix.length);
  return /^[1-9][0-9]{0,8}$/.test(rest) ? Number(rest) : null;
}

/** What the core's `GET …/creatives/:c/jobs/:id` answers. */
interface CoreJobRead { job: JobSummary | null; outcome: TurnOutcome | null; costUsd: number; final: boolean }

const ERROR_MESSAGES: Record<string, string> = {
  'timeout': 'The job took longer than its 45-minute ceiling.',
  'no-claude-account': 'The workspace has no Claude account.',
  'claude-unavailable': 'Every Claude account of the workspace is limited until after the job\'s ceiling: retry after retryAfter.',
  'budget-exceeded': 'The workspace budget refused a paid call.',
  'project-quarantined': 'The project is quarantined by an integrity check: a workspace admin must review it.',
  'interrupted': 'The job was interrupted (the server restarted before it ended).',
};

/**
 * The API's view of a job. `job` is the core's job while its queue knows it (null after a restart or once forgotten);
 * `outcome` is how the turn ended, when recorded. A job that ended without a recorded outcome is still settling for a few
 * seconds (`running`); a job the core no longer knows at all was interrupted (`failed`, code `interrupted`).
 */
export function svcJobView(job: JobSummary | null, outcome: TurnOutcome | null, cost: { costUsd: number }, obj: SvcObject, now: number = Date.now()): {
  jobId: string; status: SvcJobStatus; creativeId?: string; versionId?: string; costUsd: number; estimatedUsd?: number;
  error?: { code: string; message: string; retryAfter?: string }; note?: 'no-change';
} {
  const creativeId = typeof obj.meta?.creativeId === 'string' ? obj.meta.creativeId : undefined;
  let status: SvcJobStatus;
  if (outcome) status = outcome.outcome;
  else if (!job) status = 'failed';
  else if (job.state === 'queued' || job.state === 'running') status = job.state;
  else if (job.kind === 'creative' && job.finishedAt && now - Date.parse(job.finishedAt) < SETTLE_GRACE_MS) status = 'running';
  else status = job.state === 'succeeded' ? 'done' : job.state;
  // A turn that changed nothing keeps the latest version: no new versionId, the note `no-change`.
  const unchanged = outcome !== null && (outcome.savedVersion === null || outcome.unchanged === true);
  const versionId = creativeId && outcome?.savedVersion && !unchanged ? versionIdOf(creativeId, outcome.savedVersion) : undefined;
  const code = status === 'failed' ? (outcome?.errorCode ?? (job ? 'failed' : 'interrupted')) : null;
  return {
    jobId: obj.publicId, status, ...(creativeId ? { creativeId } : {}), ...(versionId ? { versionId } : {}), costUsd: cost.costUsd,
    ...(status === 'needs_confirmation' && outcome?.estimatedUsd !== undefined ? { estimatedUsd: outcome.estimatedUsd } : {}),
    ...(code ? { error: { code, message: ERROR_MESSAGES[code] ?? 'The job failed.', ...(outcome?.retryAfter ? { retryAfter: outcome.retryAfter } : {}) } } : {}),
    ...(status === 'done' && unchanged ? { note: 'no-change' as const } : {}),
  };
}

const notFound = () => new SvcError(404, 'not-found', 'Not found.');
const conflict = (message: string) => new SvcError(409, 'conflict', message);

/** The client's own live object of that kind in its workspace (410 `purged` for one purged, 404 for anything else). */
export function own(ctx: SvcContext, kind: SvcKind, publicId: string): SvcObject {
  const o = ctx.objects.getAny(ctx.client.id, kind, publicId);
  if (!o || o.workspaceId !== ctx.client.workspaceId) throw notFound();
  if (o.purgedAt !== null) throw purgedError();
  return o;
}

/**
 * The client's live object with that externalRef (null: none). One whose object was purged refuses the new one (409
 * `external-ref-taken`): refs of purged objects are never reused.
 */
export function existingByRef(ctx: SvcContext, kind: SvcKind, ref: string): SvcObject | null {
  const o = ctx.objects.byRefAny(ctx.client.id, kind, ref);
  if (o && o.purgedAt !== null) throw refPurgedError();
  return o;
}

/** 409 `conflict` while a purge of the project runs: nothing new starts in it meanwhile. */
export function notPurging(ctx: SvcContext, o: Pick<SvcObject, 'workspaceId' | 'projectSlug'>): void {
  if (ctx.purges.busy(o.workspaceId, o.projectSlug)) throw new SvcError(409, 'conflict', SVC_MESSAGES.purging);
}
export const param = (req: FastifyRequest, name: string): string => (req.params as Record<string, string>)[name] ?? '';
export const projectPath = (o: SvcObject) => `/api/w/${enc(o.workspaceId)}/projects/${enc(o.projectSlug)}`;
export const creativePath = (c: SvcObject) => `${projectPath(c)}/creatives/${enc(c.internalId)}`;

/** The creative a job of the client belongs to (404 when it is gone). */
function creativeOfJob(ctx: SvcContext, job: SvcObject): SvcObject {
  const creative = typeof job.meta?.creativeId === 'string' ? own(ctx, 'creative', job.meta.creativeId) : null;
  if (!creative || creative.projectSlug !== job.projectSlug) throw notFound();
  return creative;
}

/** What `GET /jobs/:j` answers of a job. */
export type SvcJobBody = ReturnType<typeof svcJobView> & { files?: SvcFile[] };

/**
 * A job of the client as `GET /jobs/:j` answers it (the webhooks send the same body), and whether its cost is final (the job
 * and its children ended, every cost known).
 */
export async function readSvcJob(ctx: SvcContext, job: SvcObject): Promise<{ body: SvcJobBody; final: boolean }> {
  if (job.meta?.purge) {
    const p = await ctx.purges.status(job);
    const status: SvcJobStatus = p.status === 'running' ? 'running' : p.status === 'done' ? 'done' : 'failed';
    return { body: { jobId: job.publicId, status, costUsd: 0, ...(p.status === 'failed' ? { error: { code: p.error.code, message: p.error.message } } : {}) }, final: true };
  }
  const creative = creativeOfJob(ctx, job);
  const r = await ctx.call<CoreJobRead>('GET', `${creativePath(creative)}/jobs/${enc(job.internalId)}`);
  // Final review I3: an export the core's queue forgot (evicted, or a restart) reads as it was recorded when it settled.
  const core = r.job ?? (job.meta?.export ? recordedExportJob(job) : null);
  const view = svcJobView(core, r.outcome, { costUsd: r.costUsd }, job);
  const download = core?.export?.download;
  const files: SvcFile[] | undefined = job.meta?.export && view.status === 'done' && download ? await svcExportFiles(ctx, job, creative, download) : undefined;
  return { body: files ? { ...view, files } : view, final: r.final };
}

/** The client's asset ids of this project → their file inside `assets/`. */
const assetFilesOf = (ctx: SvcContext, project: Pick<SvcObject, 'projectSlug'>) =>
  new Map(ctx.objects.listForProject(ctx.client.id, project.projectSlug).filter((o) => o.kind === 'asset').map((o) => [o.publicId, o.internalId]));

/** The jobs each client started and may still be queued or running (checked against the core before a new one starts). */
const tracked = new Map<string, Map<string, { internalId: string; creativePath: string }>>();
const slots = new KeyedMutex();

/**
 * Whether a tracked job still takes a place. Fails closed: only `not-found` (its creative or project is gone) frees the
 * place; any other error counts the job as still active.
 */
async function stillActive(ctx: SvcContext, e: { internalId: string; creativePath: string }): Promise<boolean> {
  try {
    const r = await ctx.call<CoreJobRead>('GET', `${e.creativePath}/jobs/${enc(e.internalId)}`);
    return r.job !== null && (r.job.state === 'queued' || r.job.state === 'running');
  } catch (err) {
    return !(err instanceof McpToolError && err.status === 404);
  }
}

/**
 * Starts a job within the client's limit of concurrent jobs (spec §1, "Limits"): with `SVC_JOB_LIMIT` jobs already queued or
 * running, 429 `rate-limited`. The check and the start are one step per client. Export (Task 6) starts its jobs here too.
 */
export async function withJobSlot<T>(ctx: SvcContext, start: () => Promise<{ job: SvcObject; creative: SvcObject; result: T }>): Promise<T> {
  return slots.run(ctx.client.id, async () => {
    let mine = tracked.get(ctx.client.id);
    if (!mine) { mine = new Map(); tracked.set(ctx.client.id, mine); }
    for (const [id, e] of [...mine]) if (!(await stillActive(ctx, e))) mine.delete(id);
    if (mine.size >= SVC_JOB_LIMIT) {
      throw new SvcError(429, 'rate-limited', `This client already has ${SVC_JOB_LIMIT} jobs queued or running (the limit is ${SVC_JOB_LIMIT} concurrent jobs): retry when one ends.`);
    }
    const out = await start();
    mine.set(out.job.publicId, { internalId: out.job.internalId, creativePath: creativePath(out.creative) });
    return out.result;
  });
}

/** Two requests with one externalRef never both create (the check and the add are one step per client and reference). */
const creating = new KeyedMutex();

const ref = z.string().trim().min(1).max(200);
const id = z.string().min(1).max(100);
const turnBody = z.object({
  instruction: z.string().trim().min(1).max(10_000), externalRef: ref.optional(), assetIds: z.array(id).max(50).optional(),
  maxUsd: z.number().positive().max(10_000).optional(),
}).strict();
const listQuery = z.object({ externalRef: ref.optional() });
const isoTime = z.iso.datetime({ offset: true });
const usageQuery = z.object({ projectId: id.optional(), creativeId: id.optional(), from: isoTime.optional(), to: isoTime.optional(), groupBy: z.string().max(400).optional() });

const createdOut = z.object({ creativeId: z.string(), jobId: z.string() });
const creativeOut = z.object({
  creativeId: z.string(), externalRef: z.string(), kind: z.enum(['carousel', 'single', 'story', 'reel']), format: z.string(), slides: z.number().nullable(),
  versions: z.array(z.object({ versionId: z.string(), createdAt: z.string(), status: z.enum(['complete', 'incomplete']) })),
});
const jobOut = z.object({
  jobId: z.string(), status: z.enum(['queued', 'running', 'done', 'failed', 'needs_confirmation', 'cancelled']), creativeId: z.string().optional(),
  versionId: z.string().optional(), costUsd: z.number(), estimatedUsd: z.number().optional(),
  error: z.object({ code: z.string(), message: z.string(), retryAfter: z.string().optional() }).optional(), note: z.literal('no-change').optional(),
  files: z.array(z.object({ slide: z.number().nullable(), format: z.string(), url: z.string(), expiresAt: z.string(), sha256: z.string(), bytes: z.number() })).optional(),
});
const usageOut = z.object({
  totalUsd: z.number(), byJob: z.array(z.object({ jobId: z.string(), creativeId: z.string().optional(), costUsd: z.number(), at: z.string() })),
  llm: z.object({
    totalUsd: z.number(), calls: z.number(),
    groups: z.array(z.object({
      tags: z.record(z.string(), z.string()), provider: z.string().optional(), model: z.string().optional(),
      calls: z.number(), inputTokens: z.number(), outputTokens: z.number(), costUsd: z.number(), webSearches: z.number(),
    })),
  }),
});
const LLM_GROUP_KEY = /^(provider|model|[a-z][a-z0-9_]{0,31})$/;

async function creativeView(ctx: SvcContext, creative: SvcObject): Promise<z.infer<typeof creativeOut>> {
  const d = await ctx.call<CreativeDetail>('GET', creativePath(creative));
  const kind = (typeof creative.meta?.kind === 'string' ? creative.meta.kind : 'single') as SvcCreativeInput['kind'];
  return {
    creativeId: creative.publicId, externalRef: creative.externalRef ?? '', kind,
    format: typeof creative.meta?.format === 'string' ? creative.meta.format : SVC_KIND_FORMATS[kind][0]!,
    slides: typeof creative.meta?.slides === 'number' ? creative.meta.slides : null,
    versions: d.versions.map((v) => ({ versionId: versionIdOf(creative.publicId, v.n), createdAt: v.createdAt, status: v.status })),
  };
}

registerSvcRoute({
  method: 'POST', path: '/projects/:p/creatives', schema: svcCreativeInput,
  openapi: {
    summary: 'Create a creative',
    description: `Starts the server's agent on it at once (an automatic turn: nobody is asked anything). kind and format pair as: carousel and single take ${SVC_KIND_FORMATS.single.join(', ')} (the first is the default); story and reel take ${SVC_KIND_FORMATS.reel.join(', ')}. A carousel has 1 to 20 slides, one format instance per slide in order. assetIds are this client's assets of the project. maxUsd caps the job's paid services: going over ends it needs_confirmation. One creative per externalRef: a repeat answers 200 with the existing creative and its first job; the externalRef of a purged creative stays taken (409 external-ref-taken). At most ${SVC_JOB_LIMIT} jobs of a client queued or running at once (429 rate-limited).`,
    responses: { 201: { description: 'Created; the job runs', schema: createdOut }, 200: { description: 'Already there', schema: createdOut } },
  },
  handler: async (ctx, req) => {
    const project = own(ctx, 'project', param(req, 'p'));
    const b = req.body as SvcCreativeInput;
    return creating.run(`${ctx.client.id}\0creative\0${b.externalRef}`, async () => {
      const existing = existingByRef(ctx, 'creative', b.externalRef);
      if (existing) {
        if (existing.projectSlug !== project.projectSlug) throw conflict('This externalRef is already used for a creative of another project.');
        const first = ctx.objects.listForProject(ctx.client.id, project.projectSlug).find((o) => o.kind === 'job' && o.meta?.creativeId === existing.publicId);
        return { status: 200, body: { creativeId: existing.publicId, jobId: first?.publicId ?? null } };
      }
      const body = svcCreativeBody(b, assetFilesOf(ctx, project));
      return withJobSlot(ctx, async () => {
        notPurging(ctx, project);
        const made = await ctx.call<{ slug: string; job: JobSummary | null }>('POST', `${projectPath(project)}/creatives`, { ...body, ...(b.maxUsd !== undefined ? { maxUsd: b.maxUsd } : {}) });
        // Checked before the creative is recorded: a retry never finds a creative without its job.
        if (!made.job) throw new SvcError(500, 'internal', 'Something went wrong on the server.');
        const creative = ctx.objects.add({
          clientId: ctx.client.id, kind: 'creative', externalRef: b.externalRef, workspaceId: project.workspaceId, projectSlug: project.projectSlug, internalId: made.slug,
          meta: { kind: b.kind, format: b.format ?? SVC_KIND_FORMATS[b.kind][0]!, slides: b.kind === 'carousel' ? body.brief.formats.length : null },
        });
        const job = ctx.objects.add({
          clientId: ctx.client.id, kind: 'job', externalRef: null, workspaceId: project.workspaceId, projectSlug: project.projectSlug, internalId: made.job.id,
          meta: { creativeId: creative.publicId },
        });
        return { job, creative, result: { status: 201, body: { creativeId: creative.publicId, jobId: job.publicId } } };
      });
    });
  },
});

registerSvcRoute({
  method: 'GET', path: '/projects/:p/creatives', schema: listQuery,
  openapi: { summary: 'List the project\'s creatives', description: 'Only the creatives this client made; `?externalRef=` narrows to one.', responses: { 200: { description: 'The creatives', schema: z.object({ creatives: z.array(creativeOut) }) } } },
  handler: async (ctx, req) => {
    const project = own(ctx, 'project', param(req, 'p'));
    const { externalRef } = req.query as z.infer<typeof listQuery>;
    const mine = ctx.objects.listForProject(ctx.client.id, project.projectSlug).filter((o) => o.kind === 'creative' && (externalRef === undefined || o.externalRef === externalRef));
    const creatives = [];
    for (const c of mine) creatives.push(await creativeView(ctx, c));
    return { status: 200, body: { creatives } };
  },
});

registerSvcRoute({
  method: 'GET', path: '/creatives/:c',
  openapi: { summary: 'Read a creative', description: 'Its kind, format, slides and versions (versionId is `<creativeId>.v<n>`).', responses: { 200: { description: 'The creative', schema: creativeOut } } },
  handler: async (ctx, req) => ({ status: 200, body: await creativeView(ctx, own(ctx, 'creative', param(req, 'c'))) }),
});

registerSvcRoute({
  method: 'POST', path: '/creatives/:c/turns', schema: turnBody,
  openapi: {
    summary: 'Change a creative',
    description: `A new turn of the server's agent with the instruction: a new version, or none when nothing changed (the job ends done with note no-change). assetIds are this client's assets of the project, given to the agent as attachments. One job per externalRef. A creative takes one turn at a time (409 conflict while one runs). At most ${SVC_JOB_LIMIT} jobs of a client queued or running at once (429 rate-limited).`,
    responses: { 202: { description: 'Started', schema: z.object({ jobId: z.string() }) }, 200: { description: 'Already there', schema: z.object({ jobId: z.string() }) } },
  },
  handler: async (ctx, req) => {
    const creative = own(ctx, 'creative', param(req, 'c'));
    const b = req.body as z.infer<typeof turnBody>;
    const start = async () => {
      const files = assetFilesOf(ctx, creative);
      const attachments = (b.assetIds ?? []).map((a) => {
        const file = files.get(a);
        if (file === undefined) throw notFound();
        return `assets/${file}`;
      });
      return withJobSlot(ctx, async () => {
        notPurging(ctx, creative);
        const started = await ctx.call<JobSummary>('POST', `${creativePath(creative)}/turns`, {
          text: b.instruction, ...(attachments.length ? { attachments } : {}), ...(b.maxUsd !== undefined ? { maxUsd: b.maxUsd } : {}),
        });
        const job = ctx.objects.add({
          clientId: ctx.client.id, kind: 'job', externalRef: b.externalRef ?? null, workspaceId: creative.workspaceId, projectSlug: creative.projectSlug, internalId: started.id,
          meta: { creativeId: creative.publicId },
        });
        return { job, creative, result: { status: 202, body: { jobId: job.publicId } } };
      });
    };
    const turnRef = b.externalRef;
    if (turnRef === undefined) return start();
    return creating.run(`${ctx.client.id}\0job\0${turnRef}`, async () => {
      const existing = existingByRef(ctx, 'job', turnRef);
      if (existing) {
        if (existing.meta?.creativeId !== creative.publicId) throw conflict('This externalRef is already used for a job of another creative.');
        return { status: 200, body: { jobId: existing.publicId } };
      }
      return start();
    });
  },
});

registerSvcRoute({
  method: 'GET', path: '/jobs/:j',
  openapi: {
    summary: 'Read a job',
    description: 'status is queued, running, done, failed, needs_confirmation or cancelled. An export job that is done carries files: [{ slide, format, url, expiresAt, sha256, bytes }] (slide is the 1-based position of a carousel\'s slide, else null; the links last 24 hours; sha256 is that of the bytes the link serves). costUsd is the job\'s cost so far (the agent\'s Claude estimate and the paid services, its children included). needs_confirmation carries estimatedUsd: start a new turn with a higher maxUsd. failed carries error { code, message, retryAfter? }.',
    responses: { 200: { description: 'The job', schema: jobOut } },
  },
  handler: async (ctx, req) => ({ status: 200, body: (await readSvcJob(ctx, own(ctx, 'job', param(req, 'j')))).body }),
});

const JOB_COSTS_BATCH = 200;
const round = (usd: number) => Number(usd.toFixed(6));

registerSvcRoute({
  method: 'GET', path: '/usage', schema: usageQuery,
  openapi: {
    summary: 'Read the client\'s costs',
    description: 'What each job of this client cost and the total, in USD; narrowed by projectId, creativeId, and from/to (ISO times, on the job\'s start; both ends are included, so from equal to to is one instant). '
      + '`llm` adds the client\'s /llm calls in the same from/to, grouped by `groupBy`: a comma list of `provider`, `model` and tag keys ([a-z][a-z0-9_]{0,31}); without it, one group of all. '
      + 'A group\'s `tags` holds only the tag keys grouped by; a call without such a tag is its own group with the key absent. '
      + '`calls` and the tokens count only the calls answered (status ok); `costUsd` and `llm.totalUsd` count all the money spent, a cancelled call\'s included (an answer finished but not sent), so a cancelled call adds cost and no call. `webSearches` counts all the web searches billed, failed calls included. '
      + 'projectId and creativeId narrow the jobs only, never `llm`; top-level `totalUsd` and `byJob` are jobs only.',
    responses: { 200: { description: 'The costs', schema: usageOut } },
  },
  handler: async (ctx, req) => {
    const q = req.query as z.infer<typeof usageQuery>;
    const groupBy = q.groupBy === undefined ? [] : q.groupBy.split(',').map((k) => k.trim());
    for (const k of groupBy) if (!LLM_GROUP_KEY.test(k)) throw new SvcError(400, 'invalid-request', 'groupBy: a comma list of provider, model and tag keys ([a-z][a-z0-9_]{0,31}).');
    const projects = new Map(ctx.objects.listForClient(ctx.client.id, 'project').filter((o) => o.workspaceId === ctx.client.workspaceId).map((o) => [o.projectSlug, o]));
    let jobs = ctx.objects.listForClient(ctx.client.id, 'job').filter((o) => o.workspaceId === ctx.client.workspaceId && projects.has(o.projectSlug) && !o.meta?.purge);
    if (q.projectId !== undefined) {
      const project = own(ctx, 'project', q.projectId);
      jobs = jobs.filter((o) => o.projectSlug === project.projectSlug);
    }
    if (q.creativeId !== undefined) {
      const creative = own(ctx, 'creative', q.creativeId);
      jobs = jobs.filter((o) => o.meta?.creativeId === creative.publicId);
    }
    const from = q.from !== undefined ? Date.parse(q.from) : -Infinity;
    const to = q.to !== undefined ? Date.parse(q.to) : Infinity;
    jobs = jobs.filter((o) => { const at = Date.parse(o.createdAt); return at >= from && at <= to; });
    const costs = new Map<string, number>();
    const bySlug = new Map<string, SvcObject[]>();
    for (const o of jobs) bySlug.set(o.projectSlug, [...(bySlug.get(o.projectSlug) ?? []), o]);
    for (const [slug, list] of bySlug) {
      for (let i = 0; i < list.length; i += JOB_COSTS_BATCH) {
        const ids = list.slice(i, i + JOB_COSTS_BATCH).map((o) => o.internalId);
        const r = await ctx.call<{ costs: Record<string, { costUsd: number }> }>('GET', `${projectPath(projects.get(slug)!)}/job-costs?ids=${ids.map(enc).join(',')}`);
        for (const [jobId, c] of Object.entries(r.costs)) costs.set(`${slug}\0${jobId}`, c.costUsd);
      }
    }
    const byJob = jobs.map((o) => {
      const creativeId = typeof o.meta?.creativeId === 'string' ? o.meta.creativeId : undefined;
      return { jobId: o.publicId, ...(creativeId ? { creativeId } : {}), costUsd: costs.get(`${o.projectSlug}\0${o.internalId}`) ?? 0, at: o.createdAt };
    });
    const groups = ctx.llm ? ctx.llm.calls.groups(ctx.client.id, ctx.client.workspaceId, Number.isFinite(from) ? from : 0, Number.isFinite(to) ? to : Number.MAX_SAFE_INTEGER, groupBy) : [];
    const llm = { totalUsd: round(groups.reduce((sum, g) => sum + g.costUsd, 0)), calls: groups.reduce((sum, g) => sum + g.calls, 0), groups };
    return { status: 200, body: { totalUsd: round(byJob.reduce((sum, j) => sum + j.costUsd, 0)), byJob, llm } };
  },
});
