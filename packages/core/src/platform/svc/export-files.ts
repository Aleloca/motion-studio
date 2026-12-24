import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { slugToken, type ExportDownload, type JobSummary } from '@motion-studio/shared';
import { downloadLink } from '../mcp/links.ts';
import type { SvcContext } from './facade.ts';
import type { ServiceObjects, SvcObject } from './objects.ts';

/** One exported file, as the service API answers it (spec §4, export). */
export interface SvcFile { slide: number | null; format: string; url: string; expiresAt: string; sha256: string; bytes: number }

/**
 * The name every service export gives its files: the format instance's id, slugged (`instagram-post-4x5-2` for
 * `instagram-post-4x5@2`). The files of a job are matched to their format by it, never by guessing from the extension.
 */
export const SVC_EXPORT_PATTERN = '{format}';

/** The stem a format's file has in the download (before its extension). */
export const exportStemOf = (format: string): string => slugToken(format);

const sums = new Map<string, Promise<string>>();
const SUMS_MAX = 2000;

/** The sha256 of a download's file, read once from the very file the link serves (a download's files never change). */
function sha256Of(key: string, path: string): Promise<string> {
  const known = sums.get(key);
  if (known) return known;
  const sum = new Promise<string>((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
  sum.catch(() => sums.delete(key));
  if (sums.size >= SUMS_MAX) sums.delete(sums.keys().next().value!);
  sums.set(key, sum);
  return sum;
}

/**
 * The files of a finished export job of the client: the download's files in the order of the creative's formats, each with
 * its slide (the 1-based position of its instance for a carousel, else null), a signed link valid as long as the download
 * (24 h), its sha256 and its size. An expired or unknown download has no files. `job.meta.export.formats` are the formats
 * the job exported, in the creative's order.
 */
export async function svcExportFiles(ctx: SvcContext, job: SvcObject, creative: SvcObject, download: ExportDownload): Promise<SvcFile[]> {
  const recorded = job.meta?.export as { formats?: unknown; slides?: unknown } | undefined;
  const formats = recorded?.formats;
  const slides = Array.isArray(recorded?.slides) ? recorded.slides as number[] : [];
  if (!Array.isArray(formats)) return [];
  const area = ctx.downloads(job.workspaceId);
  const view = area.list(download.id);
  if (!view) return [];
  const carousel = creative.meta?.kind === 'carousel';
  const expiresAt = new Date(view.expiresAt).toISOString();
  const files: SvcFile[] = [];
  for (const [i, format] of (formats as string[]).entries()) {
    const stem = exportStemOf(format);
    const file = view.files.find((f) => f.name.slice(0, f.name.lastIndexOf('.')) === stem);
    const path = file ? area.file(download.id, file.name)?.path : undefined;
    if (!file || !path) continue;
    files.push({
      slide: carousel ? slides[i] ?? i + 1 : null, format, url: downloadLink(ctx.origin, job.workspaceId, job.projectSlug, download.id, file.name, view.expiresAt),
      expiresAt, sha256: await sha256Of(`${download.id}/${file.name}`, path), bytes: file.size,
    });
  }
  return files;
}

/** How a client's export job ended, kept in its job object (`meta.exportOutcome`): read once the core's queue forgot it. */
export interface SvcExportOutcome { state: 'succeeded' | 'failed' | 'cancelled'; download: ExportDownload | null; finishedAt: string; error?: string }

/**
 * Final review I3: records how a client's export job ended in its job object, as it settles (the core's queue keeps 100 jobs
 * and none across a restart): `GET /jobs/:j` and its webhook still answer `done` with the files afterwards. A job that is not
 * a client's export, or not settled, is left alone.
 */
export function recordSvcExportOutcome(objects: Pick<ServiceObjects, 'jobByInternal' | 'mergeMeta'>, workspaceId: string, job: JobSummary | null): void {
  if (!job || job.kind !== 'export' || (job.state !== 'succeeded' && job.state !== 'failed' && job.state !== 'cancelled')) return;
  const obj = objects.jobByInternal(workspaceId, job.id);
  if (!obj?.meta?.export) return;
  const outcome: SvcExportOutcome = {
    state: job.state, download: job.export?.download ?? null, finishedAt: job.finishedAt ?? new Date().toISOString(),
    ...(job.state === 'failed' && job.error ? { error: job.error.slice(0, 500) } : {}),
  };
  objects.mergeMeta(obj.publicId, { exportOutcome: outcome });
}

/** The job as the core last told it, from the recorded outcome (the queue forgot it); null when none was recorded. */
export function recordedExportJob(obj: SvcObject): JobSummary | null {
  const o = obj.meta?.exportOutcome as SvcExportOutcome | undefined;
  if (!o || (o.state !== 'succeeded' && o.state !== 'failed' && o.state !== 'cancelled')) return null;
  return {
    id: obj.internalId, key: '', kind: 'export', label: '', state: o.state, createdAt: obj.createdAt, finishedAt: o.finishedAt,
    ...(o.error ? { error: o.error } : {}),
    ...(o.download ? { export: { stage: 'done' as const, pct: 100, download: o.download } } : {}),
  };
}
