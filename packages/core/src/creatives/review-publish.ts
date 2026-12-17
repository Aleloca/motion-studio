import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import {
  effectiveLinks, formatDisplayName, renderState, reviewPublishJobKey, type FormatPreset, type JobSummary, type PlatformActor, type ReviewFile,
  type ReviewLinkStatus, type ReviewRoundView, type AuditEntryInput,
} from '@motion-studio/shared';
import { withConfinedFile } from '../brand/agent-guard.ts';
import { noteCoreChange } from '../core-changes.ts';
import { noteCoreTemp } from '../core-temps.ts';
import { currentLocale, t } from '../i18n.ts';
import type { JobQueue } from '../jobs/job-queue.ts';
import { assertLocalesInBrief, checkedLocale } from '../localization/validate.ts';
import { RenderError } from '../render/errors.ts';
import { subtitleHashes } from '../subtitles/store.ts';
import { CodedError, WorkspaceError } from '../workspace-store.ts';
import { realDirChain } from './core-files.ts';
import type { CreativeStore } from './creative-store.ts';
import type { CreativeRef } from './creative-turns.ts';
import { plainName } from './export.ts';
import type { PrepareExportBody, PreparedRender } from './export-prepare.ts';

/**
 * Server phase 5 (spec §2.13): client review links. The platform owns the review data; the core renders and copies. This
 * is the seam a workspace core gets from the platform (`ServerDeps.review`, filled by WorkspaceHost); without it (the
 * single-user core) the review routes and tools do not exist.
 */
export interface ReviewHooks {
  /** Whether the creative's group (`lockScopeOf(creative)`) has a review link (the route answers 409 before any job). */
  hasLink(project: string, creative: string): boolean;
  /**
   * Records a published round whose files were copied under `outputs/review/<id>/`; called only after the copies are in the
   * bucket. Throws 409 review-no-link without a link.
   */
  publish(input: { id: string; project: string; creative: string; version: number; files: ReviewFile[]; changelog: string;
    actor: PlatformActor }): Promise<ReviewRoundView>;
  /** Saves the project to the bucket now; false when it could not. */
  persist(projectDir: string): Promise<boolean>;
  /** The client's view of the group now (newest round and the one before), or null without a link or a round. */
  feedback(project: string, creative: string): ReviewFeedback | null;
  /**
   * Answers notes of one round of the link the client sent (`sent` or `imported`, also an older one; 409 review-round-closed
   * for an open round, a note of another link or notes of several rounds); that round as it is now.
   * `actor.userId`: the team member answering (or who started the agent), for the audit; `actor.audit`: the audit row's
   * actor when it is not `actor` itself (remote MCP: the person through their connector, client `mcp`).
   */
  reply(project: string, creative: string, actor: { type: 'user' | 'agent'; label: string; userId?: string; audit?: Pick<AuditEntryInput, 'actorType' | 'actorId' | 'actorLabel' | 'ip' | 'client'> },
    replies: Array<{ note: string; status: 'resolved' | 'answered'; text: string }>): ReviewRoundView;
  /**
   * Task 4: the display name of a team member (the agent's replies are signed with its starter's name, never the e-mail the
   * core's actor carries); null when unknown. Absent: no name is known.
   */
  userName?(userId: string): string | null;
  /** Task 4: the language the client reads the group's link in (null without a link), also before any round. */
  linkLocale?(project: string, creative: string): 'it' | 'en' | null;
}
export interface ReviewFeedback { link: { status: ReviewLinkStatus; locale: 'it' | 'en' }; round: ReviewRoundView; previous: ReviewRoundView | null }

export const REVIEW_PUBLISH_MAX_FILES = 20;
/** `POST …/creatives/:c/review/publish`. `locales` absent: the primary language only. */
export const reviewPublishBodySchema = z.object({
  version: z.number().int().min(1),
  formats: z.array(z.string().min(1).max(200)).min(1).max(REVIEW_PUBLISH_MAX_FILES),
  locales: z.array(z.string().min(1).max(64)).min(1).max(REVIEW_PUBLISH_MAX_FILES).optional(),
  changelog: z.string().max(20_000).optional(),
}).strict();
export type ReviewPublishBody = z.infer<typeof reviewPublishBodySchema>;

/**
 * The changelog as the client reads it. Agents sometimes pass a JSON-escaped quote (`\"`) inside the text, which the
 * client page would show with its backslash: a backslash right before a quote is dropped. Nothing else changes.
 */
export function cleanChangelog(text: string): string {
  return text.replace(/\\(["“”])/g, '$1');
}

export interface ReviewPublishDeps {
  queue: JobQueue;
  hooks: ReviewHooks;
  /** The export's preparation (`prepareExportRenders`): starts the render jobs the picks need. */
  prepare(ref: CreativeRef & { store: CreativeStore }, body: PrepareExportBody): Promise<{ renders: PreparedRender[] }>;
  presets(): Promise<FormatPreset[]>;
}

const VIDEO = new Set(['.mp4', '.webm']);
const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.webp']);
/** How long `wait` still answers for a job that ended (ms). */
const OUTCOME_TTL_MS = 30 * 60_000;

const invalid = () => new CodedError(400, t().review.invalidRequest, 'invalid-request');
const noLink = () => new CodedError(409, t().platform.reviewNoLink, 'review-no-link');

/** One file the round shows: a format in a language (`locale` null: a creative without languages). */
interface Wanted { key: string; format: string; locale: string | null; localized: boolean }

/**
 * The `review-publish` job (server phase 5): renders what is missing with the export's preparation and waits for those
 * render jobs (gated like every render; this kind is not, decisions 2081/2085), refuses a file with problems, copies each
 * file into `creatives/<c>/outputs/review/<roundId>/<name>` hashing it as it reads, waits until the project is in the bucket
 * (`persist`; else the copies are removed), then records the round (`publish`). `outputs/review/` is never touched by
 * renders, version clean-ups or sweeps (they work on `outputs/v<N>/` only).
 */
export class ReviewPublishService {
  private readonly outcomes = new Map<string, Promise<ReviewRoundView>>();

  constructor(private readonly deps: ReviewPublishDeps) {}

  /** Checks the request (400, 404, 409 review-no-link) and queues the job; the job's summary. */
  async start(ref: CreativeRef & { store: CreativeStore }, body: ReviewPublishBody, actor: PlatformActor): Promise<JobSummary> {
    const parsed = reviewPublishBodySchema.safeParse(body);
    if (!parsed.success) throw invalid();
    const b = { ...parsed.data, ...(parsed.data.changelog !== undefined ? { changelog: cleanChangelog(parsed.data.changelog) } : {}) };
    if (!this.deps.hooks.hasLink(ref.projectSlug, ref.creativeSlug)) throw noLink();
    const creative = await ref.store.get(ref.creativeSlug);
    if (!(await ref.store.readVersions(ref.creativeSlug)).some((v) => v.n === b.version)) throw new WorkspaceError(404, t().errors.versionNotFound);
    const formats = [...new Set(b.formats)];
    if (!formats.every((f) => creative.brief.formats.includes(f))) throw invalid();
    const primary = creative.brief.locales?.primary ?? null;
    const tags = b.locales ? [...new Set(b.locales.map((x) => checkedLocale(x, currentLocale())))] : null;
    if (tags) assertLocalesInBrief(creative.brief, tags, currentLocale());
    const wanted: Wanted[] = [];
    for (const format of formats) {
      for (const tag of tags ?? [primary]) {
        const localized = tag !== null && tag !== primary;
        wanted.push({ key: localized ? `${format}.${tag}` : format, format, locale: tag, localized });
      }
    }
    if (wanted.length > REVIEW_PUBLISH_MAX_FILES) throw invalid();
    let settle!: { resolve(r: ReviewRoundView): void; reject(e: unknown): void };
    const outcome = new Promise<ReviewRoundView>((resolve, reject) => { settle = { resolve, reject }; });
    outcome.catch(() => {});
    const queue = this.deps.queue;
    const job = queue.enqueue({
      key: reviewPublishJobKey(ref.root, ref.projectSlug, ref.creativeSlug, randomBytes(4).toString('hex')),
      kind: 'review-publish',
      lane: 'export',
      label: t().review.jobLabel({ title: creative.title }),
      run: async (signal) => {
        try {
          settle.resolve(await this.run(ref, b, formats, tags, wanted, actor, signal));
        } catch (e) {
          settle.reject(e);
          throw e;
        }
      },
    });
    this.outcomes.set(job.id, outcome);
    // A job cancelled before it ran never calls `run`: its wait ends with the job.
    void queue.whenSettled(job.id).then((j) => {
      settle.reject(new Error(j?.error ?? t().review.cancelled));
      setTimeout(() => this.outcomes.delete(job.id), OUTCOME_TTL_MS).unref?.();
    });
    return job;
  }

  /** The round a publish job recorded, once it ends; rejects with the job's error (or for a job this service does not know). */
  wait(jobId: string): Promise<ReviewRoundView> {
    return this.outcomes.get(jobId) ?? Promise.reject(new CodedError(404, t().errors.notFound, 'not-found'));
  }

  private async run(ref: CreativeRef & { store: CreativeStore }, body: ReviewPublishBody, formats: string[], tags: string[] | null,
    wanted: Wanted[], actor: PlatformActor, signal: AbortSignal): Promise<ReviewRoundView> {
    const { hooks } = this.deps;
    const project = ref.projectSlug;
    const slug = ref.creativeSlug;
    const n = body.version;
    // Before anything is rendered: the link may have gone since the request.
    if (!hooks.hasLink(project, slug)) throw noLink();
    const creative = await ref.store.get(slug);
    const creativeDir = ref.store.dir(slug);

    // 1. What is missing, rendered as for the export (a follower is its primary's file, so its primary is picked too).
    const links = effectiveLinks(creative.brief.links, creative.brief.formats);
    const picks: Record<string, number> = {};
    const follow: Record<string, number> = {};
    for (const f of formats) {
      const lead = Object.hasOwn(links, f) ? links[f]! : null;
      if (lead) { picks[lead] = n; follow[f] = n; } else picks[f] = n;
    }
    const { renders } = await this.deps.prepare(ref, { picks, ...(Object.keys(follow).length ? { follow } : {}), ...(tags ? { locales: tags } : {}) });
    const ended = await this.waitJobs(renders.map((r) => r.job.id), signal);
    const failed = ended.filter((j) => j.state === 'failed' || j.state === 'cancelled');
    if (failed.length > 0) throw new Error(failed.map((j) => j.error ?? j.label).join('; '));

    // 2. Every file there, current, with no problems.
    const version = (await ref.store.readVersions(slug)).find((v) => v.n === n);
    if (!version) throw new WorkspaceError(404, t().errors.versionNotFound);
    const presets = await this.deps.presets();
    const subs = await subtitleHashes(creativeDir);
    const label = (w: Wanted) => `${formatDisplayName(presets, w.format, currentLocale(), creative.brief.formatLabels)}${w.localized ? ` (${w.locale})` : ''} v${n}`;
    const missing: string[] = [];
    const problems: string[] = [];
    const unsupported: string[] = [];
    const found: Array<{ w: Wanted; file: string; width: number; height: number; durationSec: number | null; kind: ReviewFile['kind'] }> = [];
    for (const w of wanted) {
      let info: { file: string; width: number; height: number; durationSec: number | null; problems: string[] } | null = null;
      if (w.localized) {
        const row = version.localizations?.find((l) => l.locale === w.locale && l.instanceId === w.format);
        const r = row?.render;
        const comp = version.compositions?.find((c) => c.format === w.format);
        if (r && r.overlayHash === row.hash && (!comp || r.fromComposition === comp.hash)) info = { file: r.file, width: r.width, height: r.height, durationSec: r.durationSec, problems: r.problems ?? [] };
      } else {
        const o = version.outputs.find((x) => x.format === w.format);
        const current = !version.compositions?.some((c) => c.format === w.format) || renderState(version, w.format, subs) === 'rendered';
        if (o && current) info = { file: o.file, width: o.width, height: o.height, durationSec: o.durationSec, problems: o.problems ?? version.problems };
      }
      if (!info || !plainName(info.file)) { missing.push(label(w)); continue; }
      if (info.problems.length > 0) { problems.push(`${label(w)}: ${info.problems.join('; ')}`); continue; }
      const ext = extname(info.file).toLowerCase();
      const kind = VIDEO.has(ext) ? 'video' as const : IMAGE.has(ext) ? 'image' as const : null;
      if (!kind || found.some((x) => x.file === info.file)) { unsupported.push(label(w)); continue; }
      found.push({ w, file: info.file, width: info.width, height: info.height, durationSec: kind === 'video' ? info.durationSec : null, kind });
    }
    if (missing.length > 0) throw new CodedError(409, t().review.filesMissing({ list: missing.join(', ') }), 'review-file-missing');
    if (problems.length > 0) {
      const err = new CodedError(409, t().review.outputProblems({ list: problems.join(' · ') }), 'review-output-problems');
      err.problems = problems;
      throw err;
    }
    if (unsupported.length > 0) throw new CodedError(409, t().review.unsupported({ list: unsupported.join(', ') }), 'review-unsupported');

    // 3. The copies, hashed as they are read.
    const roundId = randomUUID();
    const dir = await realDirChain(creativeDir, ['outputs', 'review', roundId]);
    if (!dir) throw new CodedError(409, t().review.filesMissing({ list: found.map((f) => label(f.w)).join(', ') }), 'review-file-missing');
    const removeCopies = async () => {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      await noteCoreChange(join(creativeDir, 'outputs', 'review'));
    };
    const files: ReviewFile[] = [];
    try {
      for (const f of found) {
        if (signal.aborted) throw new RenderError('cancelled', 'cancelled');
        const sha256 = await copyHashed(creativeDir, n, dir, f.file);
        if (sha256 === null) throw new CodedError(409, t().review.filesMissing({ list: label(f.w) }), 'review-file-missing');
        files.push({ key: f.w.key, format: f.w.format, locale: f.w.locale, kind: f.kind, name: f.file, width: f.width, height: f.height, durationSec: f.durationSec, sha256 });
      }
      await noteCoreChange(dir);
      // 4. In the bucket before the client can see the round.
      const stored = await hooks.persist(ref.projectDir).catch(() => false);
      if (!stored) throw new CodedError(503, t().review.notStored, 'review-not-stored');
    } catch (e) {
      await removeCopies();
      throw e;
    }
    // 5. The round.
    try {
      return await hooks.publish({ id: roundId, project, creative: slug, version: n, files, changelog: body.changelog ?? '', actor });
    } catch (e) {
      await removeCopies();
      await hooks.persist(ref.projectDir).catch(() => false);
      throw e;
    }
  }

  private waitJobs(ids: string[], signal: AbortSignal): Promise<JobSummary[]> {
    const queue = this.deps.queue;
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new RenderError('cancelled', 'cancelled'));
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.all(ids.map((id) => queue.whenSettled(id))).then((list) => {
        signal.removeEventListener('abort', onAbort);
        resolve(list.filter((j): j is JobSummary => j !== null));
      }, (e: unknown) => { signal.removeEventListener('abort', onAbort); reject(e); });
    });
  }
}

/**
 * Copies `outputs/v<n>/<name>` of the creative to `<dir>/<name>` through a fresh temp name renamed into place, and returns
 * the sha256 of the bytes read. The read is confined as the export's (`withConfinedFile`, exact real path): a link anywhere
 * on the path, a hard-linked file or one resolving outside the creative is refused (null), never shown to a client.
 */
async function copyHashed(creativeDir: string, n: number, dir: string, name: string): Promise<string | null> {
  const temp = join(dir, `.${name}.${randomBytes(6).toString('hex')}.tmp`);
  noteCoreTemp(temp);
  try {
    const sha = await withConfinedFile(creativeDir, `outputs/v${n}/${name}`, true, async (fh) => {
      const hash = createHash('sha256');
      const tap = new Transform({ transform(chunk: Buffer, _enc, cb) { hash.update(chunk); cb(null, chunk); } });
      await pipeline(fh.createReadStream({ start: 0, autoClose: false }), tap, createWriteStream(temp, { flags: 'wx' }));
      return hash.digest('hex');
    });
    if (typeof sha !== 'string') return null;
    await rename(temp, join(dir, name));
    return sha;
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}
