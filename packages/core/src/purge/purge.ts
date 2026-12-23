import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { versionsFileSchema } from '@motion-studio/shared';
import { removeSidecar } from '../analysis/sidecar.ts';
import { isCreativeFolderShape } from '../creatives/creative-store.ts';
import type { DownloadArea } from '../creatives/download-area.ts';
import type { Git } from '../git.ts';
import { writeJsonFileAtomic } from '../json-file.ts';
import { LibraryStore } from '../library/library-store.ts';
import { NoMediaTools } from '../media/media-tools.ts';
import { PendingVideos } from '../providers/higgsfield-pending.ts';
import { CodedError, WorkspaceError } from '../workspace-store.ts';

/**
 * Service API (spec §7): true deletion. A client's picture may show a patient: once purged, no copy of its bytes is left in
 * the project folder (the asset, the copies the agent made, the outputs of the versions that used it, the caches), in the
 * export downloads, in the bucket mirror, or in git. A purge is a recoverable job: an idempotent list of steps, each recorded
 * in a journal once done, so a purge cut by a restart resumes where it stopped (`pendingPurges`, then `purge` with its id).
 *
 * The journal lives in `journalDir`, outside the project (never mirrored, never committed, and still there once a whole
 * project's folder is gone). It names ids, hashes and version numbers; the file names it may hold go with it at the end.
 */

export interface PurgeTarget {
  kind: 'asset' | 'creative' | 'project';
  projectSlug: string;
  /** The asset's file inside `assets/`, or the creative's slug; absent for a project. */
  id?: string;
}

export interface PurgeDeps {
  /** The project's folder (`…/projects/<projectSlug>`). */
  projectDir: string;
  /** Where the journals are kept. */
  journalDir: string;
  git: Pick<Git, 'blobIdOf' | 'dropBlob' | 'commitAll'>;
  /**
   * Cancels the jobs that may still write into the target (the whole project's for an asset or a project, the creative's
   * for a creative) and resolves once they ended: no agent may write a purged file back.
   */
  cancelJobs(target: PurgeTarget): Promise<void>;
  /** The workspace's export downloads. */
  downloads: Pick<DownloadArea, 'discardFrom'>;
  /** The bucket mirror of the project's unit; null when storage is off. */
  storage: {
    /** Snapshots the folder's unit, then deletes its blobs no manifest names (with their old versions); how many. */
    purgeBlobs(dir: string): Promise<number>;
    /** Forgets the project's unit and deletes all its objects (with their old versions); how many. */
    purgeUnit(): Promise<number>;
    /** The project's folder is gone: a new project of that slug is mirrored again. */
    releaseUnit(): void;
  } | null;
  /** The records kept beside the files (job outcomes, locks, integrity...). Idempotent. */
  forgetRecords(target: PurgeTarget): Promise<void>;
  /** The target is gone for good: its ownership rows are marked purged and its event is written. Idempotent. */
  onPurged(target: PurgeTarget): Promise<void>;
  /** Test seam: after each step is recorded done. */
  afterStep?(step: PurgeStep): Promise<void>;
}

export type PurgeStep =
  | 'cancel-jobs' | 'hash' | 'remove-asset' | 'remove-copies' | 'remove-outputs' | 'remove-caches' | 'commit' | 'git-check'
  | 'remove-creative' | 'forget-unit' | 'remove-folder' | 'purge-unit' | 'blobs' | 'records' | 'purged';

const STEPS: Record<PurgeTarget['kind'], PurgeStep[]> = {
  asset: ['cancel-jobs', 'hash', 'remove-asset', 'remove-copies', 'remove-outputs', 'remove-caches', 'commit', 'git-check', 'blobs', 'records', 'purged'],
  creative: ['cancel-jobs', 'remove-creative', 'remove-caches', 'commit', 'blobs', 'records', 'purged'],
  // No Cestino (spec §3): the bucket forgets the unit first (no snapshot may bring it back), the folder goes, then every
  // object of the unit (again: a restart between the two may have let the periodic scan upload it once more).
  project: ['cancel-jobs', 'forget-unit', 'remove-folder', 'purge-unit', 'remove-caches', 'records', 'purged'],
};

export interface PurgeJournal {
  schemaVersion: 1;
  id: string;
  target: PurgeTarget;
  startedAt: string;
  done: PurgeStep[];
  /** The asset's sha256 and its git blob id (null: the file was already gone when the purge started). */
  sha256?: string | null;
  gitOid?: string | null;
  /** The versions whose outputs held a copy of the asset. */
  versions?: Array<{ creative: string; n: number }>;
  removedFiles: number;
  removedBlobs: number;
  /** Who asked, in the caller's own terms (the platform: the purged object's public id, the purge job's, the actor). */
  owner?: Record<string, unknown>;
  /** The last failure (`purge-incomplete` or another code); the purge is retried at the next start. */
  error?: { code: string; message: string };
}

export interface PurgeResult { removedFiles: number; removedBlobs: number }

const PURGE_ID = /^[0-9a-f]{24}$/;
export const newPurgeId = (): string => randomBytes(12).toString('hex');
const journalFile = (dir: string, id: string) => join(dir, `purge-${id}.json`);

/** The purges not finished (cut by a restart, or failed), oldest first. */
export async function pendingPurges(journalDir: string): Promise<PurgeJournal[]> {
  const out: PurgeJournal[] = [];
  for (const name of await readdir(journalDir).catch(() => [] as string[])) {
    const m = /^purge-([0-9a-f]{24})\.json$/.exec(name);
    if (!m) continue;
    const j = await readJournal(journalDir, m[1]!);
    if (j) out.push(j);
  }
  return out.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

export async function readJournal(journalDir: string, id: string): Promise<PurgeJournal | null> {
  if (!PURGE_ID.test(id)) return null;
  try {
    const j = JSON.parse(await readFile(journalFile(journalDir, id), 'utf8')) as PurgeJournal;
    return j && j.schemaVersion === 1 && j.id === id && Array.isArray(j.done) && j.target && typeof j.target.projectSlug === 'string' ? j : null;
  } catch { return null; }
}

async function saveJournal(journalDir: string, j: PurgeJournal): Promise<void> {
  await mkdir(journalDir, { recursive: true, mode: 0o700 });
  const file = journalFile(journalDir, j.id);
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(j), { mode: 0o600 });
  await rename(tmp, file);
}

const sha256Of = (abs: string): Promise<string> => new Promise((resolve, reject) => {
  const h = createHash('sha256');
  createReadStream(abs).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')));
});

/** Every regular file under `dir` (POSIX paths relative to it), links never followed; `skip` prunes paths. */
async function filesUnder(dir: string, skip: (rel: string) => boolean = () => false): Promise<string[]> {
  const out: string[] = [];
  const visit = async (rel: string) => {
    const entries = await readdir(rel === '' ? dir : join(dir, rel), { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const r = rel === '' ? e.name : `${rel}/${e.name}`;
      if (skip(r)) continue;
      if (e.isDirectory()) await visit(r);
      else if (e.isFile()) out.push(r);
    }
  };
  await visit('');
  return out;
}

/** The project's files a copy of an asset may be in: all but git's own, the library's assets (each a client object of its own), and the caches (removed whole). */
const copyScope = (rel: string) => rel === '.git' || rel === 'assets' || rel === '.studio/cache';

/** `assets/<file>` inside the project, or a refusal for a name that would leave it. */
function assetPath(projectDir: string, file: string): string {
  const parts = file.split('/');
  if (file === '' || file.includes('\\') || file.includes('\0') || parts.some((p) => p === '' || p === '.' || p === '..')) throw new Error(`not an asset file: ${JSON.stringify(file)}`);
  return join(projectDir, 'assets', ...parts);
}

function creativeDir(projectDir: string, slug: string): string {
  if (!isCreativeFolderShape(slug)) throw new Error(`not a creative: ${JSON.stringify(slug)}`);
  return join(projectDir, 'creatives', slug);
}

const exists = async (p: string) => (await lstat(p).catch(() => null)) !== null;

const incomplete = (message: string) => new CodedError(409, message, 'purge-incomplete');

/**
 * Purges `target` for good (spec §7), or resumes the purge `id` (its journal) where it stopped. The steps are idempotent:
 * any of them may run again after a restart. Throws CodedError `purge-incomplete` when the asset's bytes are still in the
 * project's git history (only a history rewrite could remove them: never claimed done); the journal keeps the failure and
 * the purge is tried again later.
 */
export async function purge(deps: PurgeDeps, target: PurgeTarget, id: string = newPurgeId(), owner?: Record<string, unknown>): Promise<PurgeResult> {
  if (target.kind !== 'project' && !target.id) throw new Error(`a ${target.kind} purge needs the ${target.kind}`);
  if (basename(deps.projectDir) !== target.projectSlug) throw new Error('the purge target is not this project');
  const j: PurgeJournal = (await readJournal(deps.journalDir, id)) ?? {
    schemaVersion: 1, id, target, startedAt: new Date().toISOString(), done: [], removedFiles: 0, removedBlobs: 0, ...(owner ? { owner } : {}),
  };
  delete j.error;
  await saveJournal(deps.journalDir, j);
  const dir = deps.projectDir;
  const slug = target.projectSlug;
  try {
    for (const step of STEPS[target.kind]) {
      if (j.done.includes(step)) continue;
      await runStep(deps, j, step, dir, slug);
      j.done.push(step);
      await saveJournal(deps.journalDir, j);
      await deps.afterStep?.(step);
    }
  } catch (err) {
    const code = err instanceof CodedError ? err.apiCode : 'error';
    j.error = { code, message: err instanceof Error ? err.message : String(err) };
    await saveJournal(deps.journalDir, j).catch(() => {});
    throw err;
  }
  await rm(journalFile(deps.journalDir, id), { force: true });
  return { removedFiles: j.removedFiles, removedBlobs: j.removedBlobs };
}

async function runStep(deps: PurgeDeps, j: PurgeJournal, step: PurgeStep, dir: string, slug: string): Promise<void> {
  const target = j.target;
  const hasGit = () => exists(join(dir, '.git'));
  switch (step) {
    case 'cancel-jobs':
      await deps.cancelJobs(target);
      return;

    case 'hash': {
      const abs = assetPath(dir, target.id!);
      const st = await lstat(abs).catch(() => null);
      if (!st?.isFile()) { j.sha256 = null; j.gitOid = null; j.versions = []; return; }
      const sha = await sha256Of(abs);
      j.sha256 = sha;
      j.gitOid = (await hasGit()) ? await deps.git.blobIdOf(dir, abs) : null;
      // The versions whose outputs (compositions and renders) hold a copy: their whole outputs go.
      const versions = new Map<string, { creative: string; n: number }>();
      for (const rel of await filesUnder(dir, copyScope)) {
        const m = /^creatives\/([^/]+)\/outputs\/v([1-9][0-9]*)\//.exec(rel);
        if (!m || !isCreativeFolderShape(m[1]!)) continue;
        if (await sha256Of(join(dir, rel)).catch(() => null) === sha) versions.set(`${m[1]}/${m[2]}`, { creative: m[1]!, n: Number(m[2]) });
      }
      j.versions = [...versions.values()];
      return;
    }

    case 'remove-asset': {
      const file = target.id!;
      const abs = assetPath(dir, file);
      if (await exists(abs)) j.removedFiles++;
      await new LibraryStore(dir, NoMediaTools).removeAsset(file).catch((err: unknown) => {
        if (!(err instanceof WorkspaceError && err.status === 404)) throw err;
      });
      await rm(abs, { force: true });
      await removeSidecar(dir, `assets/${file}`).catch(() => false);
      // The describe jobs' answers (transient, never versioned): all of them.
      await rm(join(dir, 'assets', '.describe'), { recursive: true, force: true });
      return;
    }

    case 'remove-copies': {
      if (!j.sha256) return;
      for (const rel of await filesUnder(dir, copyScope)) {
        const abs = join(dir, rel);
        if (await sha256Of(abs).catch(() => null) !== j.sha256) continue;
        await rm(abs, { force: true });
        j.removedFiles++;
      }
      return;
    }

    case 'remove-outputs': {
      const byCreative = new Map<string, Set<number>>();
      for (const v of j.versions ?? []) byCreative.set(v.creative, (byCreative.get(v.creative) ?? new Set()).add(v.n));
      for (const [creative, ns] of byCreative) {
        const cdir = creativeDir(dir, creative);
        for (const n of ns) {
          const out = join(cdir, 'outputs', `v${n}`);
          j.removedFiles += (await filesUnder(out)).length;
          await rm(out, { recursive: true, force: true });
        }
        const file = join(cdir, 'versions.json');
        let raw: unknown;
        try { raw = JSON.parse(await readFile(file, 'utf8')); } catch { continue; }
        const parsed = versionsFileSchema.safeParse(raw);
        if (!parsed.success) continue;
        let changed = false;
        const versions = parsed.data.versions.map((v) => {
          if (!ns.has(v.n) || v.assetRemoved) return v;
          changed = true;
          return { ...v, assetRemoved: true as const };
        });
        if (changed) await writeJsonFileAtomic(file, { ...parsed.data, versions });
      }
      return;
    }

    case 'remove-caches': {
      // Everything in the core's cache folder is derived and rebuilt on demand (normalised media, editor staging, analysis
      // frames, render stamps): all of it goes, with whatever it derived from the purged files.
      if (target.kind !== 'project') await rm(join(dir, '.studio', 'cache'), { recursive: true, force: true });
      const creatives = target.kind === 'project' ? null : target.kind === 'creative' ? [target.id!] : [...new Set((j.versions ?? []).map((v) => v.creative))];
      if (creatives === null || creatives.length > 0) await deps.downloads.discardFrom(slug, creatives);
      if (target.kind === 'creative') {
        const pending = new PendingVideos(dir);
        for (const p of await pending.list()) if (p.creativeSlug === target.id) await pending.remove(p.requestId);
      }
      return;
    }

    case 'remove-creative': {
      const cdir = creativeDir(dir, target.id!);
      j.removedFiles += (await filesUnder(cdir)).length;
      await rm(cdir, { recursive: true, force: true });
      return;
    }

    case 'commit':
      // The purged text (versions marked, the library, a creative's brief and compositions) leaves the working tree's
      // history from here on; media never entered an automatic project's history (Git's automatic policy).
      if (await hasGit()) await deps.git.commitAll(dir, 'Purged files');
      return;

    case 'git-check': {
      if (!j.gitOid || !(await hasGit())) return;
      const where = await deps.git.dropBlob(dir, j.gitOid);
      if (where === 'history') throw incomplete('The asset\'s bytes are in the project\'s git history: only a history rewrite can remove them.');
      if (where === 'stuck') throw incomplete('The asset\'s bytes could not be removed from the project\'s git repository.');
      return;
    }

    case 'blobs':
      if (deps.storage) j.removedBlobs += await deps.storage.purgeBlobs(dir);
      return;

    case 'forget-unit':
    case 'purge-unit':
      if (deps.storage) j.removedBlobs += await deps.storage.purgeUnit();
      if (step === 'purge-unit') deps.storage?.releaseUnit();
      return;

    case 'remove-folder':
      if (await exists(dir)) {
        j.removedFiles += (await filesUnder(dir, (rel) => rel === '.git')).length;
        await rm(dir, { recursive: true, force: true });
      }
      return;

    case 'records':
      await deps.forgetRecords(target);
      return;

    case 'purged':
      await deps.onPurged(target);
      return;
  }
}
