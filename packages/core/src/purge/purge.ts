import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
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
 * the project folder (the asset, its duplicates, the copies the agent made, the outputs of the versions that used it and
 * every copy of those outputs, the caches), in the workspace's trash, in the export downloads, in the agents' session
 * transcripts, in the bucket mirror, or in git. A purge is a recoverable job: an idempotent list of steps, each recorded in
 * a journal once done, so a purge cut by a restart resumes where it stopped (`pendingPurges`, then `purge` with its id).
 *
 * The journal lives in `journalDir`, outside the project (never mirrored, never committed, and still there once a whole
 * project's folder is gone). It keeps ids, hashes and version numbers; an asset's file name only until its removal step.
 */

export interface PurgeTarget {
  kind: 'asset' | 'creative' | 'project';
  projectSlug: string;
  /** The asset's file inside `assets/`, or the creative's slug; absent for a project. */
  id?: string;
  /**
   * An asset's sha256 as recorded when it was added: when its file is already gone, the purge still hunts its copies by it
   * (outputs, copies, trash, downloads, blobs). Without the file and this, the purge cannot be complete.
   */
  sha256?: string;
}

export interface PurgeDeps {
  /** The project's folder (`…/projects/<projectSlug>`). */
  projectDir: string;
  /** Where the journals are kept. */
  journalDir: string;
  git: Pick<Git, 'blobIdOf' | 'dropBlob' | 'commitAll' | 'pruneUnreachable'>;
  /**
   * Cancels the jobs that may still write into the target (the whole project's for an asset or a project, the creative's
   * for a creative) and resolves once they ended: no agent may write a purged file back.
   */
  cancelJobs(target: PurgeTarget): Promise<void>;
  /** The workspace's export downloads. */
  downloads: Pick<DownloadArea, 'discardFrom' | 'root'>;
  /** The workspace's trash folder (`<dataDir>/trash/<ws>`): deleted files wait there 30 days. */
  trashDir: string;
  /** Removes the trash entries that came from the project (a project purge); how many. */
  purgeProjectTrash(): Promise<number>;
  /** The agents' session folders (`<claude config>/projects`): their transcripts keep what the agent read, pictures too. */
  sessionRoots(): Promise<string[]>;
  /**
   * The agent session ids recorded outside the project for the target (the platform's run records; a creative's side state:
   * a stopped turn's session, its group coordinator's, the brief session it forks).
   */
  sessionIdsOf(target: PurgeTarget): Promise<string[]>;
  /** Whether `assets/<file>`, a duplicate of the purged asset, is another live asset of the client: then it is kept. */
  keepDuplicate(file: string): boolean;
  /**
   * The live service asset object behind `assets/<file>` (an opaque id, never a file name), or null: a copy of the purged
   * content the purge removes from the library is that object's file, and the object is purged with the target.
   */
  assetObjectOf?(file: string): string | null;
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
  onPurged(target: PurgeTarget, info: { keptDuplicates: number; removedAssets: string[] }): Promise<void>;
  /** Test seam: after each step is recorded done. */
  afterStep?(step: PurgeStep): Promise<void>;
}

export type PurgeStep =
  | 'cancel-jobs' | 'collect' | 'hash' | 'remove-asset' | 'remove-copies' | 'remove-outputs' | 'remove-caches' | 'sweep-elsewhere'
  | 'remove-sessions' | 'commit' | 'git-check' | 'git-prune' | 'remove-creative' | 'forget-unit' | 'remove-folder' | 'purge-unit'
  | 'blobs' | 'records' | 'purged';

const STEPS: Record<PurgeTarget['kind'], PurgeStep[]> = {
  asset: ['cancel-jobs', 'hash', 'remove-asset', 'remove-copies', 'remove-outputs', 'remove-caches', 'sweep-elsewhere', 'remove-sessions', 'commit', 'git-check', 'blobs', 'records', 'purged'],
  creative: ['cancel-jobs', 'collect', 'remove-creative', 'remove-copies', 'remove-caches', 'sweep-elsewhere', 'remove-sessions', 'commit', 'git-prune', 'blobs', 'records', 'purged'],
  // No Cestino (spec §3): the bucket forgets the unit first (no snapshot may bring it back), the folder goes, then every
  // object of the unit (again: a restart between the two may have let the periodic scan upload it once more).
  project: ['cancel-jobs', 'collect', 'forget-unit', 'remove-folder', 'purge-unit', 'remove-caches', 'sweep-elsewhere', 'remove-sessions', 'records', 'purged'],
};

export interface PurgeJournal {
  schemaVersion: 1;
  id: string;
  target: PurgeTarget;
  startedAt: string;
  done: PurgeStep[];
  /** The asset's sha256 (its file's, or the one recorded when it was added) and its git blob id (null: unknown). */
  sha256?: string | null;
  gitOid?: string | null;
  /** The versions whose outputs held a copy of the asset. */
  versions?: Array<{ creative: string; n: number }>;
  /** The versions whose outputs were removed already. */
  removedVersions?: Array<{ creative: string; n: number }>;
  /**
   * The contents whose every copy goes: the asset's, those of the media in the outputs that used it (renders, which review
   * rounds and exports copy), a creative's or a project's media.
   */
  shas?: string[];
  /**
   * A creative's or a project's purge: contents never hunted (`protectedShas`), the project's library and brand files and
   * every composition input, as found when the purge started (the bucket step adds what it finds then). Unused by an asset's.
   */
  protectedShas?: string[];
  /** The project folder as the agents saw it (their sessions' `cwd`), and a creative's session ids. */
  cwds?: string[];
  sessions?: string[];
  /** Duplicates in `assets/` kept because they are other live assets of the client. */
  keptFiles?: string[];
  /** The service asset objects (`assetObjectOf`) whose library file the purge removed as a copy: purged with the target. */
  removedAssets?: string[];
  removedFiles: number;
  removedBlobs: number;
  /** Who asked, in the caller's own terms (the platform: the purged object's public id, the purge job's, the actor). */
  owner?: Record<string, unknown>;
  /** The last failure (`purge-incomplete`, or the step and the kind of error); the purge is retried later. */
  error?: { code: string; message: string };
}

export interface PurgeResult { removedFiles: number; removedBlobs: number; keptDuplicates: number }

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
const shaOrNull = (abs: string) => sha256Of(abs).catch(() => null);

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

/** Text that many folders share byte for byte (compositions, briefs, `.gitkeep`): never a media content to hunt down. */
const TEXT_EXT = new Set(['json', 'jsonl', 'md', 'txt', 'html', 'htm', 'css', 'js', 'mjs', 'cjs', 'ts', 'yml', 'yaml', 'csv', 'gitkeep', 'gitignore', 'gitattributes']);
async function isMedia(abs: string, rel: string): Promise<boolean> {
  const name = rel.split('/').pop()!.toLowerCase();
  const dot = name.lastIndexOf('.');
  if (dot >= 0 && TEXT_EXT.has(name.slice(dot + 1))) return false;
  return ((await lstat(abs).catch(() => null))?.size ?? 0) > 0;
}

/** The sha256 of every media file under `dir` (skipping `skip`). */
async function mediaShas(dir: string, skip?: (rel: string) => boolean): Promise<string[]> {
  const out = new Set<string>();
  for (const rel of await filesUnder(dir, skip)) {
    const abs = join(dir, rel);
    if (!(await isMedia(abs, rel))) continue;
    const s = await shaOrNull(abs);
    if (s) out.add(s);
  }
  return [...out];
}

/**
 * The sha256 of the core's rendered outputs under `outputsDir` (a creative's `outputs/` or one `outputs/vN`): renders,
 * posters, identity sets, localized renders, review copies. Never the compositions' inputs (`…/compositions/<format>/…`:
 * a brand logo, a font, music, another asset), which other folders share legitimately.
 */
async function renderShas(outputsDir: string): Promise<string[]> {
  return mediaShas(outputsDir, (rel) => rel === 'compositions' || /(^|\/)compositions$/.test(rel));
}

/**
 * The contents a creative's or a project's purge never hunts beyond the target's own folders (by construction, whatever a
 * render copies verbatim, an identity format's vector file for one): every file under `brand/`, `references/` and `assets/`,
 * and every file of every composition's input tree (`…/compositions/…`) of every creative, drafts included. An asset's
 * purge does not use it (`huntedRenders`).
 */
async function protectedShas(dir: string): Promise<Set<string>> {
  const out = new Set<string>();
  for (const rel of await filesUnder(dir, (r) => r === '.git' || r === '.studio/cache')) {
    const library = /^(?:brand|references|assets)\//.test(rel);
    const input = /^(?:creatives\/[^/]+\/outputs|\.studio\/drafts)\/(?:.*\/)?compositions\//.test(rel);
    if (!library && !input) continue;
    const x = await shaOrNull(join(dir, rel));
    if (x) out.add(x);
  }
  return out;
}

/** `shas` minus the protected contents. */
const unprotected = (shas: Iterable<string>, prot: ReadonlySet<string>): string[] => [...shas].filter((x) => !prot.has(x));

/**
 * The renders of one version that used a purged asset (`versionDir`, its `outputs/vN`) whose every copy goes: all of them
 * but a verbatim passthrough of one of that same version's own inputs (an identity format's vector file, the brand logo SVG
 * its composition took). Whatever else equals such a render (a library or brand file, another composition's input) is a copy
 * of the purged pixels and goes too.
 */
async function huntedRenders(versionDir: string): Promise<string[]> {
  const inputs = new Set<string>();
  for (const rel of await filesUnder(versionDir)) {
    if (!/(^|\/)compositions\//.test(rel)) continue;
    const x = await shaOrNull(join(versionDir, rel));
    if (x) inputs.add(x);
  }
  return unprotected(await renderShas(versionDir), inputs);
}

/** `assets/<file>` inside the project, or a refusal for a name that would leave it. */
function assetPath(projectDir: string, file: string): string {
  const parts = file.split('/');
  if (file === '' || file.includes('\\') || file.includes('\0') || parts.some((p) => p === '' || p === '.' || p === '..')) throw new Error('not an asset file');
  return join(projectDir, 'assets', ...parts);
}

function creativeDir(projectDir: string, slug: string): string {
  if (!isCreativeFolderShape(slug)) throw new Error('not a creative');
  return join(projectDir, 'creatives', slug);
}

const exists = async (p: string) => (await lstat(p).catch(() => null)) !== null;

const incomplete = (message: string) => new CodedError(409, message, 'purge-incomplete');

/** Claude Code's folder name for a working directory (every character but letters and digits becomes `-`). */
const sessionFolderOf = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/**
 * Removes the agents' sessions: those named in `ids`, and those that ran in one of `cwds` (their folder, or a transcript
 * whose lines name such a `cwd`), with what Claude Code keeps per session beside its config (file history, todos).
 */
async function removeSessions(roots: string[], ids: ReadonlySet<string>, cwds: readonly string[]): Promise<number> {
  let removed = 0;
  const folders = new Set(cwds.map(sessionFolderOf));
  const marks = cwds.flatMap((c) => [`"cwd":${JSON.stringify(c)}`, `"cwd":${JSON.stringify(`${c}/`).slice(0, -1)}`]);
  const dropSession = async (root: string, folder: string, id: string) => {
    await rm(join(root, folder, `${id}.jsonl`), { force: true });
    await rm(join(root, folder, id), { recursive: true, force: true });
    const config = dirname(root);
    await rm(join(config, 'file-history', id), { recursive: true, force: true });
    for (const t of await readdir(join(config, 'todos')).catch(() => [] as string[])) if (t.startsWith(id)) await rm(join(config, 'todos', t), { force: true });
    removed++;
  };
  for (const root of roots) {
    for (const folder of await readdir(root).catch(() => [] as string[])) {
      const files = await readdir(join(root, folder)).catch(() => [] as string[]);
      const whole = folders.has(folder);
      for (const f of files) {
        if (!f.endsWith('.jsonl')) continue;
        const id = f.slice(0, -'.jsonl'.length);
        let hit = whole || ids.has(id);
        if (!hit && marks.length > 0) {
          const text = await readFile(join(root, folder, f), 'utf8').catch(() => '');
          hit = marks.some((m) => text.includes(m));
        }
        if (hit) await dropSession(root, folder, id);
      }
      if (whole) await rm(join(root, folder), { recursive: true, force: true });
    }
  }
  return removed;
}

/**
 * Purges `target` for good (spec §7), or resumes the purge `id` (its journal) where it stopped. The steps are idempotent:
 * any of them may run again after a restart. Throws CodedError `purge-incomplete` when the asset's bytes are still in the
 * project's git history (only a history rewrite could remove them: never claimed done); the journal keeps the failure and
 * the purge is tried again later.
 */
export async function purge(deps: PurgeDeps, target: PurgeTarget, id: string = newPurgeId(), owner?: Record<string, unknown>): Promise<PurgeResult> {
  if (basename(deps.projectDir) !== target.projectSlug) throw new Error('the purge target is not this project');
  const known = await readJournal(deps.journalDir, id);
  if (!known && target.kind !== 'project' && !target.id) throw new Error(`a ${target.kind} purge needs the ${target.kind}`);
  const j: PurgeJournal = known ?? {
    schemaVersion: 1, id, target: { ...target }, startedAt: new Date().toISOString(), done: [], removedFiles: 0, removedBlobs: 0, ...(owner ? { owner } : {}),
  };
  delete j.error;
  await saveJournal(deps.journalDir, j);
  let current: PurgeStep = 'cancel-jobs';
  try {
    for (const step of STEPS[j.target.kind]) {
      if (j.done.includes(step)) continue;
      current = step;
      await runStep(deps, j, step);
      j.done.push(step);
      await saveJournal(deps.journalDir, j);
      await deps.afterStep?.(step);
    }
  } catch (err) {
    // Never a file name in the journal or the logs: our own refusal's words, else the step and the kind of error.
    const code = err instanceof CodedError ? err.apiCode : 'error';
    const kind = (err as NodeJS.ErrnoException | null)?.code ?? (err instanceof Error ? err.name : 'Error');
    j.error = { code, message: err instanceof CodedError ? err.message : `step ${current} failed (${kind})` };
    await saveJournal(deps.journalDir, j).catch(() => {});
    throw err instanceof CodedError ? err : new PurgeStepError(current, kind);
  }
  await rm(journalFile(deps.journalDir, id), { force: true });
  return { removedFiles: j.removedFiles, removedBlobs: j.removedBlobs, keptDuplicates: j.keptFiles?.length ?? 0 };
}

/** A purge step that failed, named by its step and the kind of error only (never a path: it could name a client's file). */
export class PurgeStepError extends Error {
  constructor(readonly step: PurgeStep, readonly kind: string) {
    super(`purge step ${step} failed (${kind})`);
    this.name = 'PurgeStepError';
  }
}

/** Removes every file of the project with one of `shas` (all but git's own and the caches); duplicates in `assets/` the client still owns stay. */
async function removeCopies(deps: PurgeDeps, j: PurgeJournal): Promise<void> {
  const dir = deps.projectDir;
  const shas = new Set(j.shas ?? []);
  if (shas.size === 0) return;
  const kept = new Set(j.keptFiles ?? []);
  for (const rel of await filesUnder(dir, (r) => r === '.git' || r === '.studio/cache')) {
    const abs = join(dir, rel);
    const s = await shaOrNull(abs);
    if (!s || !shas.has(s)) continue;
    const libraryFile = rel.startsWith('assets/') && !rel.startsWith('assets/.') ? rel.slice('assets/'.length) : null;
    if (libraryFile !== null && libraryFile !== j.target.id && s === j.sha256 && deps.keepDuplicate(libraryFile)) { kept.add(libraryFile); continue; }
    if (libraryFile !== null && !kept.has(libraryFile)) {
      // Recorded before the file goes: a restart in between still purges its object.
      const object = libraryFile !== j.target.id ? deps.assetObjectOf?.(libraryFile) ?? null : null;
      if (object !== null && !(j.removedAssets ?? []).includes(object)) {
        j.removedAssets = [...(j.removedAssets ?? []), object];
        await saveJournal(deps.journalDir, j);
      }
      await new LibraryStore(dir, NoMediaTools).removeAsset(libraryFile).catch((err: unknown) => { if (!(err instanceof WorkspaceError && err.status === 404)) throw err; });
      await removeSidecar(dir, rel).catch(() => false);
    }
    if (rel.startsWith('references/')) {
      await new LibraryStore(dir, NoMediaTools).removeReference(rel.slice('references/'.length)).catch(() => {});
    }
    await rm(abs, { force: true });
    j.removedFiles++;
  }
  if (kept.size > 0) j.keptFiles = [...kept];
}

/**
 * Removes, outside the project, every copy of `shas` (the purged asset and rendered outputs): files in the workspace's
 * trash, and whole downloads holding one. `shas` are already free of what the purge keeps (`protectedShas` for a
 * creative or a project, a version's verbatim passthroughs for an asset: `huntedRenders`).
 */
async function sweepElsewhere(deps: PurgeDeps, shas: ReadonlySet<string>): Promise<void> {
  if (shas.size === 0) return;
  for (const rel of await filesUnder(deps.trashDir)) {
    const abs = join(deps.trashDir, rel);
    const s = await shaOrNull(abs);
    if (s && shas.has(s)) await rm(abs, { force: true });
  }
  for (const id of await readdir(deps.downloads.root).catch(() => [] as string[])) {
    const folder = join(deps.downloads.root, id);
    for (const rel of await filesUnder(folder)) {
      const s = await shaOrNull(join(folder, rel));
      if (s && shas.has(s)) { await rm(folder, { recursive: true, force: true }); break; }
    }
  }
}

/** The folder as the agents saw it: as given and resolved (a link on the way gives another `cwd`). */
async function cwdsOf(dir: string): Promise<string[]> {
  const real = await realpath(dir).catch(() => null);
  return [...new Set([dir, ...(real ? [real] : [])])];
}

/**
 * Finds the versions whose outputs hold a copy of the asset (again, at the bucket step: a render made meanwhile) and adds
 * their rendered outputs' shas to the hunt (`huntedRenders`: all but a verbatim passthrough of the same version's inputs).
 * Then, until nothing new turns up, the versions derived from those: a version whose composition inputs (never its renders)
 * hold a hunted content (a render of an affected version the agent reused) is affected too, and its renders are hunted.
 * The hunt only grows: a sha once hunted stays hunted.
 *
 * The limit of a content hash: only exact copies are followed. A re-encoded, cropped, scaled or transcoded copy of the
 * purged content (made outside a version's renders) has other bytes and cannot be found this way.
 */
async function detectVersions(deps: PurgeDeps, j: PurgeJournal): Promise<void> {
  if (!j.sha256) return;
  const dir = deps.projectDir;
  const known = new Map((j.versions ?? []).map((v) => [`${v.creative}/${v.n}`, v]));
  const removed = new Set((j.removedVersions ?? []).map((v) => `${v.creative}/${v.n}`));
  // Every file of every version's outputs, hashed once: whose version, and whether it is a composition input.
  const files: Array<{ key: string; v: { creative: string; n: number }; input: boolean; sha: string }> = [];
  for (const rel of await filesUnder(dir, (r) => r === '.git' || r === 'assets' || r === '.studio/cache')) {
    const m = /^creatives\/([^/]+)\/outputs\/v([1-9][0-9]*)\/(.*)$/.exec(rel);
    if (!m || !isCreativeFolderShape(m[1]!)) continue;
    const key = `${m[1]}/${m[2]}`;
    if (known.has(key) && !removed.has(key)) continue;
    const x = await shaOrNull(join(dir, rel));
    if (x) files.push({ key, v: { creative: m[1]!, n: Number(m[2]) }, input: /(^|\/)compositions\//.test(m[3]!), sha: x });
  }
  const added = new Set<string>();
  for (const f of files) if (f.sha === j.sha256 && !added.has(f.key)) { added.add(f.key); known.set(f.key, f.v); }
  const shas = new Set(j.shas ?? []);
  const versionDir = (v: { creative: string; n: number }) => join(creativeDir(dir, v.creative), 'outputs', `v${v.n}`);
  for (const v of known.values()) for (const x of await huntedRenders(versionDir(v))) shas.add(x);
  shas.add(j.sha256);
  // The derived versions, matched on their inputs only, until a fixed point.
  for (let grew = true; grew;) {
    grew = false;
    for (const f of files) {
      if (!f.input || added.has(f.key) || !shas.has(f.sha)) continue;
      added.add(f.key);
      known.set(f.key, f.v);
      for (const x of await huntedRenders(versionDir(f.v))) shas.add(x);
      grew = true;
    }
  }
  j.versions = [...known.values()];
  j.shas = [...shas];
}

/** Removes the outputs of the versions that used the asset, marks them, then every other copy of their renders. */
async function removeOutputs(deps: PurgeDeps, j: PurgeJournal): Promise<void> {
  const dir = deps.projectDir;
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
  j.removedVersions = [...(j.versions ?? [])];
  // The renders' other copies in the project (a review round's, one registered in the library...).
  await removeCopies(deps, j);
}

/** The agents' sessions of the target: by id (recorded ones), and for an asset or a project every session run in it. */
async function sweepSessions(deps: PurgeDeps, j: PurgeJournal): Promise<void> {
  const ids = new Set([...(j.sessions ?? []), ...(await deps.sessionIdsOf(j.target))]);
  // An automatic turn never resumes a session it needs back: the project's sessions go (a creative: its own).
  await removeSessions(await deps.sessionRoots(), ids, j.target.kind === 'creative' ? [] : j.cwds ?? []);
}

async function runStep(deps: PurgeDeps, j: PurgeJournal, step: PurgeStep): Promise<void> {
  const target = j.target;
  const dir = deps.projectDir;
  const slug = target.projectSlug;
  const hasGit = () => exists(join(dir, '.git'));
  switch (step) {
    case 'cancel-jobs':
      await deps.cancelJobs(target);
      return;

    case 'hash': {
      j.cwds = await cwdsOf(dir);
      const abs = assetPath(dir, target.id!);
      const st = await lstat(abs).catch(() => null);
      if (st?.isFile()) {
        j.sha256 = await sha256Of(abs);
        j.gitOid = (await hasGit()) ? await deps.git.blobIdOf(dir, abs) : null;
      } else if (target.sha256 && /^[0-9a-f]{64}$/.test(target.sha256)) {
        // Final review I2: the file is gone (removed by hand, a person's delete...), its copies may not be: hunted by the
        // hash recorded when it was added. Its git blob id is unknown (an automatic project never commits media).
        j.sha256 = target.sha256;
        j.gitOid = null;
      } else {
        throw incomplete('The asset\'s file is gone and its content was never recorded: its copies cannot be looked for.');
      }
      j.versions = [];
      j.shas = [j.sha256];
      await detectVersions(deps, j);
      return;
    }

    case 'collect': {
      j.cwds = await cwdsOf(dir);
      if (target.kind === 'creative') {
        const cdir = creativeDir(dir, target.id!);
        // Its rendered outputs only (and their review copies), never a content the project keeps elsewhere (its library,
        // its brand, any composition's inputs, its own included): copies of those renders anywhere go too.
        const prot = await protectedShas(dir);
        j.protectedShas = [...prot];
        j.shas = unprotected(await renderShas(join(cdir, 'outputs')), prot);
        // The agent sessions of the creative's turns: in its versions and its conversation.
        const ids = new Set<string>();
        const text = [await readFile(join(cdir, 'versions.json'), 'utf8').catch(() => ''), await readFile(join(cdir, 'conversation.jsonl'), 'utf8').catch(() => ''), await readFile(join(cdir, 'creative.json'), 'utf8').catch(() => '')].join('\n');
        for (const m of text.matchAll(/"(?:sessionId|resumeFrom)"\s*:\s*"([A-Za-z0-9-]{8,80})"/g)) ids.add(m[1]!);
        for (const id of await deps.sessionIdsOf(target)) ids.add(id);
        j.sessions = [...ids];
      } else {
        // The rendered outputs of every creative (never its library, brand or composition inputs, which other projects may
        // share), for the trash and the downloads; its own marked trash entries go whole.
        const prot = await protectedShas(dir);
        const shas = new Set<string>();
        for (const c of await readdir(join(dir, 'creatives')).catch(() => [] as string[])) {
          if (isCreativeFolderShape(c)) for (const x of await renderShas(join(dir, 'creatives', c, 'outputs'))) shas.add(x);
        }
        j.protectedShas = [...prot];
        j.shas = unprotected(shas, prot);
        j.sessions = await deps.sessionIdsOf(target);
      }
      return;
    }

    case 'remove-asset': {
      const file = target.id;
      if (file) {
        const abs = assetPath(dir, file);
        if (await exists(abs)) j.removedFiles++;
        await new LibraryStore(dir, NoMediaTools).removeAsset(file).catch((err: unknown) => {
          if (!(err instanceof WorkspaceError && err.status === 404)) throw err;
        });
        await rm(abs, { force: true });
        await removeSidecar(dir, `assets/${file}`).catch(() => false);
      }
      // The describe jobs' answers (transient, never versioned): all of them.
      await rm(join(dir, 'assets', '.describe'), { recursive: true, force: true });
      // From here on the file's name is needed no more: the journal forgets it.
      delete j.target.id;
      return;
    }

    case 'remove-copies':
      await removeCopies(deps, j);
      return;

    case 'remove-outputs':
      await removeOutputs(deps, j);
      return;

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

    case 'sweep-elsewhere':
      if (target.kind === 'project') await deps.purgeProjectTrash();
      await sweepElsewhere(deps, new Set(j.shas ?? []));
      return;

    case 'remove-sessions':
      await sweepSessions(deps, j);
      return;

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

    case 'git-prune':
      if (await hasGit()) await deps.git.pruneUnreachable(dir);
      return;

    case 'blobs':
      // Right before the bucket, again: nothing may have written a copy back meanwhile (a job that slipped in, a resume after
      // a restart): the jobs, the versions that used the asset, the copies, the sessions.
      await deps.cancelJobs(target);
      if (target.kind === 'asset') {
        await detectVersions(deps, j);
        await removeOutputs(deps, j);
        await sweepElsewhere(deps, new Set(j.shas ?? []));
      }
      if (target.kind === 'creative') {
        await rm(creativeDir(dir, target.id!), { recursive: true, force: true });
        const prot = new Set([...(j.protectedShas ?? []), ...await protectedShas(dir)]);
        j.protectedShas = [...prot];
        j.shas = unprotected(j.shas ?? [], prot);
        await removeCopies(deps, j);
      }
      await sweepSessions(deps, j);
      await saveJournal(deps.journalDir, j);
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
      await deps.onPurged(target, { keptDuplicates: j.keptFiles?.length ?? 0, removedAssets: j.removedAssets ?? [] });
      return;
  }
}
