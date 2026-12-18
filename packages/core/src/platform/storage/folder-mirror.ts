/**
 * Folder mirror (server phase 3): a folder on disk ⇄ content-addressed blobs plus a manifest in the bucket.
 *
 *   <prefix>/blobs/<sha256>   one object per distinct file content
 *   <prefix>/manifest.json    the folder's shape; written last, only after every blob it names is in the bucket
 *
 * The disk is a cache: `snapshotUnit` uploads what changed, `hydrateUnit` rebuilds a folder from the bucket.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmod, link, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, rmdir, symlink, writeFile, type FileHandle } from 'node:fs/promises';
import { constants, createReadStream, type Stats } from 'node:fs';
import { dirname, join, posix, sep } from 'node:path';
import { SLUG_RE } from '../../workspace-store.ts';
import type { ObjectStore } from './object-store.ts';
import { MAX_OBJECT_BYTES } from './s3-object-store.ts';

export type MirrorErrorCode =
  | 'empty' // the folder is missing or holds no file: never uploaded over a manifest
  | 'exists' // hydrate target is a non-empty folder (or not a folder)
  | 'too-large' // a file is over the single-PUT limit
  | 'bad-manifest' // the manifest is unreadable or names an unsafe path
  | 'missing-blob' // the manifest names a blob that is not in the bucket
  | 'corrupt' // a blob's content does not match its sha256
  | 'diverged' // the manifest in the bucket is not the one this disk last synced from: never overwritten
  | 'unsafe'; // a restored project's repository is not safe to run git on (decisions log 2067): never moved into place

export class MirrorError extends Error {
  readonly code: MirrorErrorCode;
  constructor(code: MirrorErrorCode, message: string) {
    super(message);
    this.name = 'MirrorError';
    this.code = code;
  }
}

export interface MirrorUnit {
  /** Key prefix in the bucket, e.g. `workspaces/<ws>/projects/<slug>` (no trailing slash). */
  prefix: string;
  dir: string;
  /** True for a path that is not mirrored; `rel` is POSIX and relative to `dir`. An excluded folder is not walked. */
  exclude(rel: string, isDir: boolean): boolean;
  /** Local hash cache (path → size, mtimeMs, ino, sha256). Disposable. */
  cacheFile: string;
}

export const MANIFEST_SCHEMA = 'motion-studio/mirror@1';
export interface ManifestFile { path: string; sha256: string; size: number; exec: boolean }
export interface ManifestLink { path: string; target: string }
export interface Manifest { schema: typeof MANIFEST_SCHEMA; createdAt: string; files: ManifestFile[]; links: ManifestLink[]; dirs: string[] }

// ---------------------------------------------------------------- excludes

const ANYWHERE_DIRS = new Set(['node_modules', '.venv', '.cache']);

/** The standard excludes of a project unit: caches and dependencies, which can be rebuilt, and drafts. `outputs/` is mirrored. */
export function projectExclude(rel: string, isDir: boolean): boolean {
  const name = posix.basename(rel);
  if (isDir && ANYWHERE_DIRS.has(name)) return true;
  // Decision 2244: Claude's drafts are temporary; a restore from the bucket loses the ones not saved yet.
  if (isDir && (/^creatives\/[^/]+\/work\/tmp$/.test(rel) || rel === '.studio/cache' || rel === '.studio/drafts')) return true;
  if (name.endsWith('.tmp') || /^\..*\.part$/.test(name)) return true;
  if (!isDir && rel.startsWith('.git/') && name.endsWith('.lock')) return true;
  return false;
}

/**
 * The workspace root unit: the project excludes, plus every project folder (each is its own unit), `tmp/` and the codebase
 * store's work folders (`codebases/.stage-*`, `.old-*`, `.upload-*`: a sync in progress, removed at start).
 */
export function rootExclude(rel: string, isDir: boolean): boolean {
  if (isDir && rel === 'tmp') return true;
  if (/^codebases\/\.(?:stage|old|upload)-[^/]*$/.test(rel)) return true;
  const m = /^projects\/([^/]+)$/.exec(rel);
  if (isDir && m && SLUG_RE.test(m[1]!)) return true;
  return projectExclude(rel, isDir);
}

// ---------------------------------------------------------------- remote state

/**
 * What this process knows of a unit in the bucket: the blob set (learned once from a listing, then kept current) and
 * the body of the last manifest (without `createdAt`). Whoever deletes blobs (GC) must call `forgetRemoteState`.
 */
interface RemoteState {
  blobs: Set<string>; lastManifest: string | null; lastFiles: Map<string, ManifestFile>;
  /** sha256 of the manifest object's bytes as in the bucket (null: none). */
  manifestSha: string | null;
}
const remote = new Map<string, RemoteState>();

/** Drops what this process knows of `prefix` in the bucket; the next snapshot lists it again. */
export function forgetRemoteState(prefix: string): void { remote.delete(prefix); }

async function remoteState(store: ObjectStore, prefix: string): Promise<RemoteState> {
  const known = remote.get(prefix);
  if (known) return known;
  const blobs = new Set<string>();
  for await (const o of store.list(`${prefix}/blobs/`)) blobs.add(o.key.slice(prefix.length + '/blobs/'.length));
  let lastManifest: string | null = null;
  let lastFiles = new Map<string, ManifestFile>();
  const body = await store.get(`${prefix}/manifest.json`);
  const manifestSha = body ? sha256(body) : null;
  if (body) {
    try {
      const m = JSON.parse(body.toString('utf8')) as Manifest;
      lastManifest = contentOf(m);
      lastFiles = new Map(m.files.filter((f) => blobs.has(f.sha256)).map((f) => [f.path, f]));
    } catch { /* unreadable: rewrite it */ }
  }
  const state = { blobs, lastManifest, lastFiles, manifestSha };
  remote.set(prefix, state);
  return state;
}

/** sha256 of the unit's manifest in the bucket (null: none), as this process last read or wrote it. */
export async function remoteManifestSha(store: ObjectStore, prefix: string): Promise<string | null> {
  return (await remoteState(store, prefix)).manifestSha;
}

/** The manifest minus `createdAt`: two snapshots of the same content compare equal. */
const contentOf = (m: Pick<Manifest, 'schema' | 'files' | 'links' | 'dirs'>) =>
  JSON.stringify({ schema: m.schema, files: m.files, links: m.links, dirs: m.dirs });

// ---------------------------------------------------------------- snapshot

interface CacheEntry { size: number; mtimeMs: number; ino: number; sha256: string }
interface Walked { files: { path: string; abs: string; st: Stats }[]; links: ManifestLink[]; dirs: string[] }

/**
 * Files read whole into memory (hash and upload from the same bytes); larger ones are streamed, hashed and uploaded from
 * one handle opened without following links (`openStable`).
 */
const BUFFER_LIMIT = 8 * 1024 * 1024;
/** An mtime this recent may still change within the same tick: such a file is hashed but not cached. */
const RACY_MS = 2000;

const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const sameFile = (a: Stats, b: Stats) => a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;

async function walk(unit: MirrorUnit): Promise<Walked> {
  const out: Walked = { files: [], links: [], dirs: [] };
  /** Whether the folder holds anything kept; null when it vanished (or became a file) between its lstat and this readdir. */
  const visit = async (rel: string): Promise<boolean | null> => {
    let names: string[];
    try { names = await readdir(rel ? join(unit.dir, rel) : unit.dir); } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!rel && code === 'ENOENT') return false;
      if (rel && (code === 'ENOENT' || code === 'ENOTDIR')) return null; // removed while walking, like a vanished file
      throw err;
    }
    let kept = false;
    for (const name of names) {
      const r = rel ? `${rel}/${name}` : name;
      const abs = join(unit.dir, r);
      const st = await lstat(abs).catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return null; throw err; });
      if (!st) continue; // removed while walking
      if (st.isSymbolicLink()) {
        if (unit.exclude(r, false)) continue;
        out.links.push({ path: r, target: await readlink(abs) });
      } else if (st.isDirectory()) {
        if (unit.exclude(r, true)) continue;
        const inner = await visit(r);
        if (inner === null) continue;
        if (!inner) out.dirs.push(r);
      } else if (st.isFile()) {
        if (unit.exclude(r, false)) continue;
        if (st.size > MAX_OBJECT_BYTES) throw new MirrorError('too-large', `"${r}" is ${st.size} bytes: one upload holds at most 5 GiB`);
        out.files.push({ path: r, abs, st });
      } else continue; // sockets, fifos, devices
      kept = true;
    }
    return kept;
  };
  await visit('');
  out.files.sort(byPath);
  out.links.sort(byPath);
  out.dirs.sort();
  return out;
}

async function loadCache(file: string): Promise<Record<string, CacheEntry>> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, CacheEntry>;
  } catch { /* missing or corrupt: rebuilt */ }
  return {};
}

async function saveCache(file: string, cache: Record<string, CacheEntry>): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(cache));
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

async function hashStream(file: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest('hex');
}

/** sha256 of the first `size` bytes of an open handle, from offset 0; the handle stays open. */
async function hashHandle(fh: FileHandle, size: number): Promise<string> {
  const h = createHash('sha256');
  if (size > 0) for await (const chunk of fh.createReadStream({ start: 0, end: size - 1, autoClose: false })) h.update(chunk as Buffer);
  return h.digest('hex');
}

/**
 * Opens a large file once, never through a link (O_NOFOLLOW: a link swapped in after the walk fails with ELOOP), and
 * checks the handle is the regular file the walk saw (same inode and size). Null (handle closed) when it is not.
 */
async function openStable(file: string, walked: Stats): Promise<FileHandle | null> {
  const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = await fh.stat();
    if (st.isFile() && st.ino === walked.ino && st.size === walked.size) return fh;
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
  await fh.close().catch(() => {});
  return null;
}

/** Reads a small file whole; null when it changed while being read. */
async function readStable(file: string): Promise<{ body: Buffer; st: Stats } | null> {
  const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await fh.stat();
    const body = await fh.readFile();
    const after = await fh.stat();
    return sameFile(before, after) && body.length === after.size ? { body, st: after } : null;
  } finally { await fh.close(); }
}

export interface SnapshotResult {
  uploaded: number; bytes: number; changed: boolean;
  /** sha256 of the unit's manifest in the bucket after the snapshot (the one written, or the unchanged one). */
  manifestSha: string | null;
}

/**
 * Uploads the blobs the bucket lacks, then the manifest if the content differs from the last one.
 * Throws `MirrorError('empty')` before any bucket call when `dir` is missing or holds no file.
 * `basis` (the sha256 of the manifest this disk last wrote or hydrated; null: unknown): when given, a different manifest
 * already in the bucket is never overwritten (`MirrorError('diverged')`, after the blobs). Same content is not a write.
 * `alsoAccept`: a second sha the guard accepts (the pending basis: a manifest this disk was about to write when it stopped).
 * `beforeManifest(sha)` runs before the manifest PUT with the sha of the bytes about to be written (crash safety: the
 * caller records it as pending first); a throw there aborts the write.
 */
export async function snapshotUnit(
  store: ObjectStore, unit: MirrorUnit,
  opts: { basis?: string | null; alsoAccept?: string | null; beforeManifest?: (sha256: string) => Promise<void> } = {},
): Promise<SnapshotResult> {
  const tree = await walk(unit);
  if (tree.files.length === 0) throw new MirrorError('empty', `Nothing to mirror in ${unit.dir}`);

  const state = await remoteState(store, unit.prefix);
  const blobKey = (sha: string) => `${unit.prefix}/blobs/${sha}`;
  const oldCache = await loadCache(unit.cacheFile);
  const cache: Record<string, CacheEntry> = {};
  const files: ManifestFile[] = [];
  let uploaded = 0;
  let bytes = 0;
  const upload = async (sha: string, body: Buffer | { handle: FileHandle; size: number }) => {
    if (state.blobs.has(sha)) return;
    await store.put(blobKey(sha), body);
    state.blobs.add(sha);
    uploaded += 1;
    bytes += Buffer.isBuffer(body) ? body.length : body.size;
  };
  const remember = (path: string, st: Stats, sha: string) => {
    if (Date.now() - st.mtimeMs > RACY_MS) cache[path] = { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, sha256: sha };
  };
  /** A file that changed while it was read keeps its previous entry (if any); the next snapshot catches up. */
  const keepPrevious = (path: string, exec: boolean) => {
    const prev = state.lastFiles.get(path);
    if (prev && state.blobs.has(prev.sha256)) files.push({ ...prev, exec });
  };

  try {
    for (const f of tree.files) {
      const exec = (f.st.mode & 0o111) !== 0;
      const hit = oldCache[f.path];
      if (hit && hit.size === f.st.size && hit.mtimeMs === f.st.mtimeMs && hit.ino === f.st.ino && state.blobs.has(hit.sha256)) {
        cache[f.path] = hit;
        files.push({ path: f.path, sha256: hit.sha256, size: hit.size, exec });
        continue;
      }
      if (f.st.size <= BUFFER_LIMIT) {
        // Hash and upload the same bytes, so a concurrent write can never put the wrong content under a sha.
        const read = await readStable(f.abs).catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT' || err.code === 'ELOOP') return 'gone' as const; throw err; });
        if (read === 'gone') continue;
        if (!read) { keepPrevious(f.path, exec); continue; }
        const sha = sha256(read.body);
        await upload(sha, read.body);
        remember(f.path, read.st, sha);
        files.push({ path: f.path, sha256: sha, size: read.body.length, exec });
      } else {
        // One handle, opened without following links, is both hashed and uploaded: a link put in the file's place after
        // the walk is never read through (decisions log 2068).
        const fh = await openStable(f.abs, f.st).catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT' || err.code === 'ELOOP') return 'gone' as const; throw err; });
        if (fh === 'gone') continue;
        if (!fh) { keepPrevious(f.path, exec); continue; }
        try {
          const sha = hit && hit.size === f.st.size && hit.mtimeMs === f.st.mtimeMs && hit.ino === f.st.ino ? hit.sha256 : await hashHandle(fh, f.st.size);
          const isNew = !state.blobs.has(sha);
          await upload(sha, { handle: fh, size: f.st.size });
          const after = await fh.stat();
          if (!sameFile(f.st, after)) {
            // Changed while hashed or uploaded: the blob may not match its sha. Drop it; the next snapshot retries.
            if (isNew) {
              await store.delete(blobKey(sha));
              state.blobs.delete(sha);
            }
            keepPrevious(f.path, exec);
            continue;
          }
          // The blob matches its sha; the path itself may meanwhile be removed or replaced (by a link too: only lstat).
          const now = await lstat(f.abs).catch(() => null);
          if (!now || !sameFile(f.st, now)) {
            if (now) keepPrevious(f.path, exec);
            continue;
          }
          remember(f.path, after, sha);
          files.push({ path: f.path, sha256: sha, size: f.st.size, exec });
        } finally {
          await fh.close().catch(() => {});
        }
      }
    }
  } finally {
    // Hashing is the slow part: keep what was learned even when an upload failed.
    const next: Record<string, CacheEntry> = {};
    for (const f of tree.files) { const e = cache[f.path] ?? oldCache[f.path]; if (e) next[f.path] = e; }
    if (JSON.stringify(next) !== JSON.stringify(oldCache)) await saveCache(unit.cacheFile, next).catch(() => {});
  }

  if (files.length === 0) throw new MirrorError('empty', `Nothing to mirror in ${unit.dir}`); // everything vanished meanwhile
  const content = { schema: MANIFEST_SCHEMA, files, links: tree.links, dirs: tree.dirs } as const;
  const body = contentOf(content);
  if (body === state.lastManifest) return { uploaded, bytes, changed: false, manifestSha: state.manifestSha };
  if (opts.basis !== undefined && state.manifestSha !== null && state.manifestSha !== opts.basis
    && (opts.alsoAccept == null || state.manifestSha !== opts.alsoAccept)) {
    throw new MirrorError('diverged', 'diverged: the copy in the bucket changed since this disk last synced it; it is not overwritten');
  }
  const manifest: Manifest = { schema: MANIFEST_SCHEMA, createdAt: new Date().toISOString(), files, links: tree.links, dirs: tree.dirs };
  const bytesOut = Buffer.from(JSON.stringify(manifest));
  await opts.beforeManifest?.(sha256(bytesOut));
  try {
    await store.put(`${unit.prefix}/manifest.json`, bytesOut);
  } catch (err) {
    // The PUT may have landed before the error (a lost reply): what this process knows of the manifest is no longer
    // sure. Forgotten, so the next snapshot reads the bucket again and promotes a landed pending write to the basis
    // instead of overwriting its record with a new pending sha (decisions log 2063).
    forgetRemoteState(unit.prefix);
    throw err;
  }
  state.lastManifest = body;
  state.lastFiles = new Map(files.map((f) => [f.path, f]));
  state.manifestSha = sha256(bytesOut);
  return { uploaded, bytes, changed: true, manifestSha: state.manifestSha };
}

// ---------------------------------------------------------------- hydrate

const SHA_RE = /^[0-9a-f]{64}$/;

/** A relative POSIX path with no empty, `.`, `..` or NUL segment and no backslash. */
function safeRel(p: unknown): p is string {
  if (typeof p !== 'string' || p === '' || p.includes('\\') || p.includes('\0') || p.startsWith('/')) return false;
  return p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

function parseManifest(body: Buffer): Manifest {
  let m: Manifest;
  try { m = JSON.parse(body.toString('utf8')) as Manifest; } catch { throw new MirrorError('bad-manifest', 'The manifest is not valid JSON'); }
  if (!m || m.schema !== MANIFEST_SCHEMA || !Array.isArray(m.files) || !Array.isArray(m.links) || !Array.isArray(m.dirs)) {
    throw new MirrorError('bad-manifest', 'The manifest is not a mirror manifest');
  }
  const seen = new Set<string>();
  const claim = (p: unknown) => {
    if (!safeRel(p)) throw new MirrorError('bad-manifest', `The manifest names an unsafe path: ${JSON.stringify(p)}`);
    if (seen.has(p)) throw new MirrorError('bad-manifest', `The manifest names "${p}" twice`);
    seen.add(p);
  };
  for (const f of m.files) {
    claim(f?.path);
    if (typeof f.sha256 !== 'string' || !SHA_RE.test(f.sha256) || !Number.isSafeInteger(f.size) || f.size < 0) {
      throw new MirrorError('bad-manifest', `The manifest entry for "${f.path}" is malformed`);
    }
  }
  for (const l of m.links) {
    claim(l?.path);
    if (typeof l.target !== 'string') throw new MirrorError('bad-manifest', `The link "${l.path}" has no target`);
  }
  for (const d of m.dirs) claim(d);
  // Nothing may sit under a link: creating it would resolve through the link, possibly outside the folder.
  const links = new Set(m.links.map((l) => l.path));
  for (const p of seen) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) {
      const ancestor = parts.slice(0, i).join('/');
      if (links.has(ancestor)) throw new MirrorError('bad-manifest', `The manifest puts "${p}" under the link "${ancestor}"`);
    }
  }
  return m;
}

/** Lexically, a relative link target that stays inside the unit. */
function linkInside(path: string, target: string): boolean {
  if (target === '' || target.includes('\0') || target.includes('\\') || posix.isAbsolute(target)) return false;
  const resolved = posix.normalize(posix.join(posix.dirname(path), target));
  return resolved !== '..' && !resolved.startsWith('../');
}

/**
 * Creates `relDir` under `root` one component at a time, refusing any existing component that is a link or not a
 * folder: nothing is ever created through a link, whatever the filesystem's case folding or normalization.
 */
async function ensureDirInside(root: string, relDir: string): Promise<void> {
  if (relDir === '.' || relDir === '') return;
  let at = root;
  for (const part of relDir.split('/')) {
    at = join(at, part);
    const st = await lstat(at).catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return null; throw err; });
    if (!st) await mkdir(at);
    else if (!st.isDirectory()) throw new MirrorError('bad-manifest', `The manifest puts an entry under "${relDir}", which is not a folder`);
  }
}

/** Refuses a leaf that already exists (a link there would be followed by the write). */
async function assertFreeLeaf(file: string, rel: string): Promise<void> {
  if (await lstat(file).then(() => true, () => false)) throw new MirrorError('bad-manifest', `The manifest names "${rel}" twice`);
}

async function assertHydratable(dir: string): Promise<void> {
  let st: Stats;
  try { st = await lstat(dir); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (!st.isDirectory() || (await readdir(dir)).length > 0) throw new MirrorError('exists', `${dir} already exists and is not empty`);
}

/**
 * Rebuilds `unit.dir` from the bucket: downloads into `<stagingRoot>/<random>` (same filesystem as `dir`), verifies
 * every blob, then renames into place. Only when `dir` is absent or an empty folder; otherwise `MirrorError('exists')`.
 * Links that are absolute or lead outside the unit are skipped and logged. On failure, the staging folder is removed.
 */
export async function hydrateUnit(
  store: ObjectStore, unit: Pick<MirrorUnit, 'prefix' | 'dir'>, stagingRoot: string,
  opts: {
    log?: (line: string) => void;
    /**
     * Runs on the complete staging folder before anything else of the commit (a restored project is sanitized there:
     * decisions log 2067). A throw fails the hydrate: the staging folder is removed and the target stays absent.
     */
    prepare?: (staging: string) => Promise<void>;
    /** Before the folder is renamed into place (crash safety: the caller records the sha as pending first). */
    beforeCommit?: (sha256: string) => Promise<void>;
    /** Once the folder is in place. */
    onManifest?: (sha256: string) => void;
  } = {},
): Promise<'hydrated' | 'no-manifest'> {
  const log = opts.log ?? ((line: string) => console.warn(line));
  const body = await store.get(`${unit.prefix}/manifest.json`);
  if (!body) return 'no-manifest';
  const manifest = parseManifest(body);
  const manifestSha = sha256(body);
  await assertHydratable(unit.dir);

  await mkdir(stagingRoot, { recursive: true });
  const staging = join(stagingRoot, randomBytes(8).toString('hex'));
  await mkdir(staging);
  try {
    for (const d of manifest.dirs) await ensureDirInside(staging, d);
    for (const f of manifest.files) {
      const file = join(staging, f.path);
      await ensureDirInside(staging, posix.dirname(f.path));
      await assertFreeLeaf(file, f.path);
      if (!(await store.getToFile(`${unit.prefix}/blobs/${f.sha256}`, file))) {
        throw new MirrorError('missing-blob', `The bucket lacks the content of "${f.path}"`);
      }
      const got = await hashStream(file);
      if (got !== f.sha256) throw new MirrorError('corrupt', `The content of "${f.path}" in the bucket is damaged (sha256 mismatch)`);
      await chmod(file, f.exec ? 0o755 : 0o644);
    }
    // Links last, so no file is ever written through one.
    const root = await realpath(staging);
    const insideRoot = (real: string) => real === root || real.startsWith(root + sep);
    const made: ManifestLink[] = [];
    for (const l of manifest.links) {
      if (!linkInside(l.path, l.target)) { log(`mirror: skipped link "${l.path}" → "${l.target}" (leads outside the folder)`); continue; }
      const at = join(staging, l.path);
      await ensureDirInside(staging, posix.dirname(l.path));
      if (!insideRoot(await realpath(dirname(at)))) throw new MirrorError('bad-manifest', `The link "${l.path}" would be created outside the folder`);
      await symlink(l.target, at); // never follows: fails if anything is already there
      made.push(l);
    }
    // A chain of links can escape even when each one looks inside (`self` → `.`, `x` → `self/..`): check where they really lead.
    for (let removed = true; removed;) {
      removed = false;
      for (const l of [...made]) {
        let real: string | null = null;
        try { real = await realpath(join(staging, l.path)); } catch { /* dangling */ }
        const inside = real !== null ? insideRoot(real) : !l.target.split('/').includes('..');
        if (inside) continue;
        log(`mirror: skipped link "${l.path}" → "${l.target}" (leads outside the folder)`);
        await rm(join(staging, l.path), { force: true });
        made.splice(made.indexOf(l), 1);
        removed = true;
      }
    }

    await opts.prepare?.(staging);
    await assertHydratable(unit.dir);
    await mkdir(dirname(unit.dir), { recursive: true });
    await opts.beforeCommit?.(manifestSha);
    await rmdir(unit.dir).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'ENOENT') throw err; });
    await rename(staging, unit.dir);
    opts.onManifest?.(manifestSha);
    return 'hydrated';
  } catch (err) {
    await rm(staging, { recursive: true, force: true });
    throw err;
  }
}

/** True when `rel` or one of its folders is excluded from the unit. */
function excludedAlong(exclude: MirrorUnit['exclude'], rel: string, isDir: boolean): boolean {
  const parts = rel.split('/');
  for (let i = 1; i < parts.length; i++) if (exclude(parts.slice(0, i).join('/'), true)) return true;
  return exclude(rel, isDir);
}

/**
 * Merges the unit's manifest into a folder that is there (server phase 3: a workspace root that gained files before it was
 * first opened): every file and empty folder the folder lacks is downloaded (verified, then linked into place, never
 * replacing anything); every local file is kept. Excluded paths, paths that clash with a local entry (or sit under a
 * local link or a folder the server cannot write) and links are skipped, the last two logged. The manifest is validated
 * like `hydrateUnit`'s. Returns the sha256 of the merged manifest, null when the bucket has none.
 */
export async function hydrateMissing(
  store: ObjectStore, unit: Pick<MirrorUnit, 'prefix' | 'dir' | 'exclude'>, stagingRoot: string,
  opts: { log?: (line: string) => void } = {},
): Promise<string | null> {
  const log = opts.log ?? ((line: string) => console.warn(line));
  const body = await store.get(`${unit.prefix}/manifest.json`);
  if (!body) return null;
  const manifest = parseManifest(body);
  await mkdir(unit.dir, { recursive: true });
  await mkdir(stagingRoot, { recursive: true });
  const staging = join(stagingRoot, randomBytes(8).toString('hex'));
  await mkdir(staging);
  /** Creates the folders of `relDir`; false (logged) when a local entry is in the way. */
  const folder = async (relDir: string, what: string): Promise<boolean> => {
    try { await ensureDirInside(unit.dir, relDir); return true; } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (err instanceof MirrorError || code === 'EACCES' || code === 'EPERM' || code === 'EEXIST' || code === 'ENOTDIR') {
        log(`mirror: kept the local copy, skipped "${what}" from the bucket (a local entry is in the way)`);
        return false;
      }
      throw err;
    }
  };
  try {
    for (const d of manifest.dirs) {
      if (excludedAlong(unit.exclude, d, true)) continue;
      await folder(d, d);
    }
    let n = 0;
    for (const f of manifest.files) {
      if (excludedAlong(unit.exclude, f.path, false)) continue;
      const target = join(unit.dir, f.path);
      if (await lstat(target).then(() => true, () => false)) continue; // the local file wins
      if (!(await folder(posix.dirname(f.path), f.path))) continue;
      const tmp = join(staging, String(n++));
      if (!(await store.getToFile(`${unit.prefix}/blobs/${f.sha256}`, tmp))) {
        throw new MirrorError('missing-blob', `The bucket lacks the content of "${f.path}"`);
      }
      if ((await hashStream(tmp)) !== f.sha256) throw new MirrorError('corrupt', `The content of "${f.path}" in the bucket is damaged (sha256 mismatch)`);
      await chmod(tmp, f.exec ? 0o755 : 0o644);
      // A hard link never replaces an entry (EEXIST: created meanwhile, the local one wins) and never follows a link.
      await link(tmp, target).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'EEXIST') return;
        if (err.code === 'EACCES' || err.code === 'EPERM') { log(`mirror: kept the local copy, skipped "${f.path}" from the bucket (folder not writable)`); return; }
        throw err;
      });
      await rm(tmp, { force: true });
    }
    for (const l of manifest.links) {
      if (excludedAlong(unit.exclude, l.path, false)) continue;
      if (!(await lstat(join(unit.dir, l.path)).then(() => true, () => false))) log(`mirror: skipped link "${l.path}" (links are not merged into an existing folder)`);
    }
    return sha256(body);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
