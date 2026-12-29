/**
 * Storage service (server phase 3): keeps every workspace folder mirrored to the bucket and rebuilds what the disk lacks.
 *
 * Units (folder-mirror.ts): `workspaces/<ws>/root` (the workspace folder minus its projects and `tmp/`) and
 * `workspaces/<ws>/projects/<slug>` (one per project). A unit is snapshotted a short while after a change (`markDirty`,
 * debounced; every git operation of the cores reports one), on a periodic scan of every workspace whose core is built,
 * and on `flush` when the server closes. A failed unit retries with exponential backoff; the work itself never waits
 * for the bucket. `hydrateWorkspace` runs before a workspace's core is built: a missing folder comes back from the bucket.
 */
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { StorageStatus } from '@motion-studio/shared';
import type { Git } from '../../git.ts';
import { SLUG_RE } from '../../workspace-store.ts';
import { makeReadOnly } from '../codebases.ts';
import { sanitizeProjectFolder } from '../project-sanitize.ts';
import {
  forgetRemoteState, hydrateMissing, hydrateUnit, MirrorError, projectExclude, remoteManifestSha, rootExclude, snapshotUnit, type MirrorUnit,
} from './folder-mirror.ts';
import { gcBlobs, purgeUnreferencedBlobs } from './blob-gc.ts';
import { StorageMarkerError, type DbBackups } from './db-backups.ts';
import { deleteForGood, StorageError, type ObjectStore } from './object-store.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_CAP_MS = 5 * 60_000;
const DAY = 24 * 60 * 60 * 1000;
/** A blob no manifest names is deleted once this old (a snapshot uploads its blobs before its manifest). */
export const BLOB_GC_AGE_MS = 7 * DAY;
const UNIT_MANIFEST_RE = /^workspaces\/([^/]+)\/(?:root|projects\/([^/]+))\/manifest\.json$/;

export interface StorageServiceOptions {
  /** null: storage off, every method is a no-op. */
  store: ObjectStore | null;
  dataDir: string;
  /** The cores' Git: its `onChanged` marks units dirty; project snapshots run under its per-dir lock. */
  git: Git;
  log: (line: string) => void;
  now?: () => number;
  /** Wait after a change before the snapshot (default 2 s). */
  debounceMs?: number;
  /** Period of the scan of every built workspace (default 60 s). */
  scanIntervalMs?: number;
  /** Snapshots running at once (default 4). */
  maxConcurrent?: number;
  /** Period of the blob clean-up of every unit in the bucket (default daily; the first one runs 10 minutes after start). */
  gcIntervalMs?: number;
  /** Wait after a workspace or membership change before the database backup it asks for (default 30 s). */
  backupDebounceMs?: number;
  /** Shown in `status()` (never the credentials). */
  endpoint?: string;
  bucket?: string;
}

interface UnitState {
  key: string;
  ws: string;
  /**
   * `<dataDir>/storage/basis/<ws>/<root | projects/<slug>>`: sha256 of the manifest this disk last wrote or hydrated, and
   * beside it `<…>.pending`, the sha about to be written (a crash between the PUT and the basis write leaves it). STATE,
   * not cache: deleting `<dataDir>/storage/basis/` makes every unit whose content differs from the bucket 'diverged'.
   */
  basisFile: string;
  unit: MirrorUnit;
  /** A project unit: snapshotted under `git.exclusive(dir)`. */
  isProject: boolean;
  /** First change not yet in the bucket (null: clean). Cleared when a snapshot starts; a later change sets it again. */
  dirtySince: number | null;
  /** While a snapshot runs: the oldest change it is uploading. */
  inflightSince: number | null;
  debounce: NodeJS.Timeout | null;
  retry: NodeJS.Timeout | null;
  failures: number;
  error: string | null;
  /** The failure behind `error`: its code, the bare message, when the unit started failing and when it last failed. */
  failure: { code: string; message: string; since: number; at: number } | null;
  running: Promise<void> | null;
  /** One more run asked for while one was running: shared by every caller that asked. */
  again: { promise: Promise<void>; resolve: () => void } | null;
}

const FAILING_UNITS_CAP = 20;

/** `backupNow` while storage is off or held: the admin route answers 409 with this code. */
export class StorageUnavailableError extends Error {
  constructor(readonly code: 'storage-off' | 'storage-held') {
    super(code === 'storage-off' ? 'storage is off' : 'the bucket is not verified: nothing is written to it');
    this.name = 'StorageUnavailableError';
  }
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class StorageService {
  private readonly store: ObjectStore | null;
  private readonly dataDir: string;
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly maxConcurrent: number;
  private readonly units = new Map<string, UnitState>();
  /** Units of deleted projects (`forgetProject`): never created, marked dirty or snapshotted until `rememberProject`. */
  private readonly forgotten = new Set<string>();
  /** Workspaces whose folders were hydrated (their core is built or being built): the periodic scan covers them. */
  private readonly tracked = new Set<string>();
  /** Tracked workspaces whose projects in the bucket could not be listed (bucket down): retried by the scan. */
  private readonly undiscovered = new Map<string, { error: string; since: number; at: number }>();
  private readonly waiting: Array<() => void> = [];
  private active = 0;
  private lastSyncAt: number | null = null;
  private scanTimer: NodeJS.Timeout | null = null;
  private gcTimer: NodeJS.Timeout | null = null;
  private gcRunning = false;
  private backups: DbBackups | null = null;
  private backupTimer: NodeJS.Timeout | null = null;
  /**
   * The bucket marker could not be checked at start (bucket down, credentials refused): nothing is written to the bucket
   * (no snapshot, no clean-up, no backup) until a retry verifies it. Changes stay pending meanwhile.
   */
  private hold: { error: string; failures: number; timer: NodeJS.Timeout | null } | null = null;
  private scanning = false;
  private closed = false;
  private readonly unsubscribe: (() => void) | null;

  constructor(private readonly opts: StorageServiceOptions) {
    this.store = opts.store;
    this.dataDir = resolve(opts.dataDir);
    this.now = opts.now ?? Date.now;
    this.debounceMs = opts.debounceMs ?? 2_000;
    this.maxConcurrent = Math.max(1, opts.maxConcurrent ?? 4);
    if (this.store) {
      this.unsubscribe = opts.git.onChanged((dir) => this.markDirty(dir));
      this.scanTimer = setInterval(() => { void this.scan(); }, opts.scanIntervalMs ?? 60_000);
      this.scanTimer.unref?.();
      const gcEvery = opts.gcIntervalMs ?? DAY;
      const gc = () => { void this.gcAll(BLOB_GC_AGE_MS).catch((err: unknown) => this.opts.log(`storage: blob clean-up failed: ${messageOf(err)}`)); };
      this.gcTimer = setTimeout(() => {
        gc();
        this.gcTimer = setInterval(gc, gcEvery);
        this.gcTimer.unref?.();
      }, Math.min(10 * 60_000, gcEvery));
      this.gcTimer.unref?.();
    } else this.unsubscribe = null;
  }

  private workspaceDir(ws: string): string { return join(this.dataDir, 'workspaces', ws); }

  /** The unit's state, created on first use. `slug` null: the workspace's root unit. */
  private state(ws: string, slug: string | null): UnitState {
    const key = slug === null ? `workspaces/${ws}/root` : `workspaces/${ws}/projects/${slug}`;
    let u = this.units.get(key);
    if (!u) {
      const cacheDir = join(this.dataDir, 'storage', 'cache', ws);
      const unit: MirrorUnit = slug === null
        ? { prefix: key, dir: this.workspaceDir(ws), exclude: rootExclude, cacheFile: join(cacheDir, 'root.json') }
        : { prefix: key, dir: join(this.workspaceDir(ws), 'projects', slug), exclude: projectExclude, cacheFile: join(cacheDir, 'projects', `${slug}.json`) };
      const basisDir = join(this.dataDir, 'storage', 'basis', ws);
      u = {
        key, ws, basisFile: slug === null ? join(basisDir, 'root') : join(basisDir, 'projects', slug), unit, isProject: slug !== null, dirtySince: null, inflightSince: null, debounce: null, retry: null,
        failures: 0, error: null, failure: null, running: null, again: null,
      };
      this.units.set(key, u);
    }
    return u;
  }

  /** The unit a path belongs to, or null when it is not inside `<dataDir>/workspaces/<ws>/`. */
  private unitOf(path: string): UnitState | null {
    const rel = relative(join(this.dataDir, 'workspaces'), resolve(path));
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
    const parts = rel.split(sep);
    const ws = parts[0]!;
    if (!UUID.test(ws)) return null;
    const slug = parts[1] === 'projects' && parts[2] !== undefined && SLUG_RE.test(parts[2]) ? parts[2] : null;
    if (slug !== null && this.forgotten.has(`workspaces/${ws}/projects/${slug}`)) return null;
    return this.state(ws, slug);
  }

  /** The root unit plus one unit per project folder whose name is a slug. */
  async unitsOf(ws: string): Promise<MirrorUnit[]> {
    return (await this.statesOf(ws)).map((u) => u.unit);
  }

  private async statesOf(ws: string): Promise<UnitState[]> {
    if (!UUID.test(ws)) return [];
    const out = [this.state(ws, null)];
    const entries = await readdir(join(this.workspaceDir(ws), 'projects'), { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
      throw err;
    });
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (e.isDirectory() && SLUG_RE.test(e.name) && !this.forgotten.has(`workspaces/${ws}/projects/${e.name}`)) out.push(this.state(ws, e.name));
    }
    return out;
  }

  /** Something under `path` changed: its unit is snapshotted after `debounceMs` (a burst of changes makes one snapshot). */
  markDirty(path: string): void {
    if (!this.store || this.closed) return;
    const u = this.unitOf(path);
    if (!u) return;
    u.dirtySince ??= this.now();
    // A failing unit keeps its backoff; its retry picks the change up.
    if (u.debounce || u.retry) return;
    u.debounce = setTimeout(() => { u.debounce = null; void this.run(u); }, this.debounceMs);
    u.debounce.unref?.();
  }

  /**
   * The bucket forgets a deleted project: waits for any snapshot of it running, cancels its debounce and retry, deletes its
   * manifest (so `hydrateWorkspace` no longer restores it), removes its basis and drops the unit. Its blobs are left to
   * `gcAll`. Throws when the store delete fails (the unit stays known; the caller retries). Storage off: a no-op; writes held: refused, like every other write.
   */
  async forgetProject(ws: string, slug: string): Promise<void> {
    if (!this.store) return;
    if (!UUID.test(ws) || !SLUG_RE.test(slug)) throw new Error(`not a project of a workspace: ${ws}/${slug}`);
    if (this.hold) throw new StorageUnavailableError('storage-held');
    const u = this.state(ws, slug);
    this.forgotten.add(u.key);
    try {
      await this.withTurn(u, async () => {
        if (u.debounce) { clearTimeout(u.debounce); u.debounce = null; }
        if (u.retry) { clearTimeout(u.retry); u.retry = null; }
        // A snapshot asked for while the last one ran would write the manifest back: it has nothing left to do.
        const again = u.again;
        u.again = null;
        again?.resolve();
        await this.store!.delete(`${u.key}/manifest.json`);
        forgetRemoteState(u.key);
        await rm(u.basisFile, { force: true });
        await rm(`${u.basisFile}.pending`, { force: true });
        // The mirror's stat cache lists the project's file names: it goes with the project.
        if (u.unit.cacheFile) await rm(u.unit.cacheFile, { force: true });
        u.dirtySince = null;
        u.error = null;
        u.failure = null;
        u.failures = 0;
        this.units.delete(u.key);
      });
    } catch (err) {
      this.forgotten.delete(u.key);
      throw err;
    }
  }

  /**
   * Service API (true deletion), after files were purged from the folder `dir`: its unit is snapshotted now (the manifest
   * no longer names what was removed), then every blob of the unit the new manifest does not name is deleted at once, with
   * its stored versions in a versioned bucket (blob-gc `purgeUnreferencedBlobs`). Blobs are per unit, so another project's
   * copy of the same bytes is never touched. Throws when the snapshot fails or writes are held: the purge retries. Returns
   * how many blob keys were deleted; 0 with storage off.
   */
  async purgeBlobs(dir: string): Promise<number> {
    const store = this.store;
    if (!store) return 0;
    if (this.hold) throw new StorageUnavailableError('storage-held');
    const u = this.unitOf(dir);
    if (!u) return 0;
    await this.run(u);
    if (this.hold) throw new StorageUnavailableError('storage-held');
    if (u.error !== null) throw new Error(`the folder could not be synced to the bucket: ${u.error}`);
    return this.withTurn(u, () => purgeUnreferencedBlobs(store, u.unit.prefix));
  }

  /**
   * Service API (true deletion) of a whole project: the bucket forgets it (`forgetProject`: no snapshot of it from now on),
   * then every object of its unit goes, with every stored version in a versioned bucket. The project stays forgotten until
   * `releaseProject` (once its folder is gone). Returns how many objects were deleted; 0 with storage off.
   */
  async purgeUnit(ws: string, slug: string): Promise<number> {
    const store = this.store;
    if (!store) return 0;
    await this.forgetProject(ws, slug);
    const prefix = `workspaces/${ws}/projects/${slug}/`;
    let n = 0;
    for await (const _o of store.list(prefix)) n++;
    await deleteForGood(store, prefix, false);
    forgetRemoteState(prefix.slice(0, -1));
    return n;
  }

  /** The forgotten project's folder is gone (moved to the trash): a new project of the same slug is mirrored like any other. */
  releaseProject(ws: string, slug: string): void {
    if (!UUID.test(ws) || !SLUG_RE.test(slug)) return;
    this.forgotten.delete(`workspaces/${ws}/projects/${slug}`);
  }

  /** The project is back (restored from the trash, or its folder could not be moved away): mirrored again, from now. */
  rememberProject(ws: string, slug: string): void {
    if (!this.store || !UUID.test(ws) || !SLUG_RE.test(slug)) return;
    this.forgotten.delete(`workspaces/${ws}/projects/${slug}`);
    this.markDirty(join(this.workspaceDir(ws), 'projects', slug));
  }

  /** Snapshots every unit of the workspace now. Never throws: failures are in `status()` and retried. */
  async syncWorkspace(ws: string): Promise<void> {
    if (!this.store) return;
    const all = new Set(await this.statesOf(ws));
    // A unit in error whose folder is not there (a project that could not be restored) is retried too.
    for (const u of this.units.values()) if (u.ws === ws && u.error !== null) all.add(u);
    await Promise.all([...all].map((u) => this.run(u)));
  }

  /**
   * Snapshots the unit `dir` belongs to now (after any snapshot of it already running). Never throws. True when the unit
   * is in the bucket afterwards (the snapshot ended without error); false with storage off, while writes are held, or
   * when it failed (it is then retried with backoff).
   */
  async syncUnitNow(dir: string): Promise<boolean> {
    if (!this.store) return false;
    const u = this.unitOf(dir);
    if (!u) return false;
    await this.run(u);
    return this.hold === null && u.error === null;
  }

  /**
   * Whether the bucket holds a manifest for the project `slug` of workspace `ws` (a project this disk may lack). Null when
   * storage is off or the bucket cannot be asked (unreachable, credentials refused).
   */
  async remoteProjectExists(ws: string, slug: string): Promise<boolean | null> {
    if (!this.store || !UUID.test(ws) || !SLUG_RE.test(slug)) return null;
    try {
      return (await this.store.head(`workspaces/${ws}/projects/${slug}/manifest.json`)) !== null;
    } catch {
      return null;
    }
  }

  /**
   * Before a workspace's core is built. A blank workspace folder (absent or empty) is restored from the bucket, and any
   * failure then throws: the core must not start on a blank root. A folder that is there is opened even when the bucket
   * is down; its root is merged with the bucket's (files it lacks are downloaded, local ones kept) when this disk never
   * synced from the bucket's root manifest. Then every project the bucket has whose folder is missing (or empty) is
   * restored; a project that cannot be is left in error and retried, and a listing that fails is retried by the scan.
   * Nothing is written to the bucket.
   */
  async hydrateWorkspace(ws: string): Promise<void> {
    if (!this.store) return;
    if (!UUID.test(ws)) throw new Error(`not a workspace id: ${ws}`);
    const root = this.state(ws, null);
    const blank = await absentOrEmpty(root.unit.dir);
    if (blank) {
      // Through the remote state (kept for the process): an empty root later knows whether the bucket has a copy.
      if ((await remoteManifestSha(this.store, root.key)) !== null) await this.restore(root);
    } else {
      try { await this.reconcileRoot(root); } catch (err) { this.fail(root, err); }
    }
    try {
      await this.discover(ws);
    } catch (err) {
      if (blank) throw err;
      const error = this.undiscoverable(ws, err);
      this.opts.log(`storage: ${error}`);
    }
    this.tracked.add(ws);
  }

  /** Records that the workspace's projects in the bucket could not be listed (the first time is kept as `since`). */
  private undiscoverable(ws: string, err: unknown): string {
    const error = `workspaces/${ws}: the projects in the bucket could not be listed: ${messageOf(err)}`;
    const now = this.now();
    this.undiscovered.set(ws, { error, since: this.undiscovered.get(ws)?.since ?? now, at: now });
    return error;
  }

  /** Restores every project the bucket has whose folder is missing or empty; throws only when the listing fails. */
  private async discover(ws: string): Promise<void> {
    const store = this.store!;
    const prefix = `workspaces/${ws}/projects/`;
    const slugs: string[] = [];
    for await (const o of store.list(prefix)) {
      const m = /^([^/]+)\/manifest\.json$/.exec(o.key.slice(prefix.length));
      if (m && SLUG_RE.test(m[1]!)) slugs.push(m[1]!);
    }
    this.undiscovered.delete(ws);
    // Through `run`, one at a time per unit: a missing folder has nothing to mirror, so the run restores it (or leaves the
    // unit in error, retried with backoff).
    const missing: UnitState[] = [];
    for (const slug of slugs) {
      const u = this.state(ws, slug);
      if (await absentOrEmpty(u.unit.dir)) missing.push(u);
    }
    await Promise.all(missing.map((u) => this.run(u)));
  }

  /**
   * Rebuilds the unit's (absent or empty) folder from the bucket and records the basis. A project is sanitized in the
   * staging folder before it is moved into place (decisions log 2067): the integrity records do not travel with the
   * bucket, so its protected files are put back to the server's templates rather than trusted; an unsafe repository
   * fails the restore (`MirrorError('unsafe')`) and the folder stays absent. The basis stays the bucket's manifest: what
   * the sanitize changed is uploaded by the next snapshot, asked for at once.
   */
  private async restore(u: UnitState): Promise<void> {
    let sha: string | null = null;
    let sanitized = 0;
    const r = await hydrateUnit(this.store!, u.unit, this.staging(), {
      log: this.opts.log,
      ...(u.isProject ? {
        prepare: async (staging: string) => {
          const { reset, hooksRemoved } = await sanitizeProjectFolder(staging, this.opts.git);
          sanitized = reset;
          if (reset > 0 || hooksRemoved > 0) this.opts.log(`storage: ${u.key}: ${reset} protected ${reset === 1 ? 'file' : 'files'} reset and ${hooksRemoved} git ${hooksRemoved === 1 ? 'hook' : 'hooks'} removed after the restore`);
        },
      } : {}),
      beforeCommit: (x) => this.writeShaFile(`${u.basisFile}.pending`, x),
      onManifest: (x) => { sha = x; },
    });
    if (r !== 'hydrated') return;
    if (!u.isProject) await this.sealCodebases(u.ws);
    if (sha) await this.writeBasis(u, sha);
    if (sanitized > 0) this.markDirty(u.unit.dir);
    this.opts.log(`storage: ${u.key} restored from the bucket`);
  }

  /**
   * The codebase store's folders are read-only (files 0444, folders 0555); a manifest keeps only the exec bit, so a
   * restored or merged root seals them again.
   */
  private async sealCodebases(ws: string): Promise<void> {
    const root = join(this.workspaceDir(ws), 'codebases');
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      try { await makeReadOnly(join(root, e.name)); } catch (err) {
        this.opts.log(`storage: could not make the restored codebase "${e.name}" read-only: ${messageOf(err)}`);
      }
    }
  }

  /**
   * The root unit's folder is there but this disk never synced from the bucket's root manifest (a new disk where the
   * folder gained files first): merge the bucket's files in, then adopt its manifest as the basis.
   */
  private async reconcileRoot(u: UnitState): Promise<void> {
    const store = this.store!;
    const remote = await remoteManifestSha(store, u.key);
    if (remote === null || (await this.accepts(u, remote))) return;
    if (await absentOrEmpty(u.unit.dir)) { await this.restore(u); return; }
    const merged = await hydrateMissing(store, u.unit, this.staging(), { log: this.opts.log });
    if (merged) {
      await this.sealCodebases(u.ws);
      await this.writeBasis(u, merged);
      this.opts.log(`storage: ${u.key} merged with the copy in the bucket`);
    }
  }

  private staging(): string { return join(this.dataDir, 'storage', 'staging'); }

  private async readSha(file: string): Promise<string | null> {
    const text = await readFile(file, 'utf8').catch(() => null);
    return text !== null && /^[0-9a-f]{64}$/.test(text.trim()) ? text.trim() : null;
  }

  private readBasis(u: UnitState): Promise<string | null> { return this.readSha(u.basisFile); }
  private readPending(u: UnitState): Promise<string | null> { return this.readSha(`${u.basisFile}.pending`); }

  /** Written atomically (temporary file, then rename). */
  private async writeShaFile(file: string, sha: string): Promise<void> {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, sha);
      await rename(tmp, file);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  /** Records the basis, then drops the pending sha (promoted, or superseded). */
  private async writeBasis(u: UnitState, sha: string): Promise<void> {
    if ((await this.readBasis(u)) !== sha) await this.writeShaFile(u.basisFile, sha);
    await rm(`${u.basisFile}.pending`, { force: true });
  }

  /**
   * The shas of the bucket's manifest this disk may write over: its basis, and a pending write that may have landed
   * before a crash. A pending sha found in the bucket is promoted to the basis first, so a later pending write (one that
   * may fail without landing) never erases the record of it. Asks the bucket only when a pending sha is recorded.
   */
  private async knownShas(u: UnitState): Promise<{ basis: string | null; pending: string | null }> {
    const basis = await this.readBasis(u);
    const pending = await this.readPending(u);
    if (pending === null) return { basis, pending };
    const remote = await remoteManifestSha(this.store!, u.key);
    if (remote === pending) {
      await this.writeBasis(u, remote);
      return { basis: remote, pending: null };
    }
    return { basis, pending };
  }

  /** The one accept rule: the bucket's manifest `remote` is this disk's own (its basis, or its landed pending write). */
  private async accepts(u: UnitState, remote: string): Promise<boolean> {
    const { basis, pending } = await this.knownShas(u);
    return remote === basis || remote === pending;
  }

  /**
   * On close: snapshots every unit of every built workspace and every unit with a pending change, for at most
   * `timeoutMs`. Returns how many units still hold changes that are not in the bucket.
   */
  async flush(timeoutMs: number): Promise<{ pending: number }> {
    if (!this.store) return { pending: 0 };
    const work = (async () => {
      const all = new Set<UnitState>();
      for (const ws of this.tracked) for (const u of await this.statesOf(ws).catch(() => [])) all.add(u);
      for (const u of this.units.values()) if (u.dirtySince !== null || u.error !== null || u.running) all.add(u);
      await Promise.all([...all].map((u) => this.run(u)));
    })();
    let timer: NodeJS.Timeout | null = null;
    await Promise.race([work, new Promise<void>((r) => { timer = setTimeout(r, timeoutMs); })]);
    if (timer) clearTimeout(timer);
    return { pending: this.pendingUnits().length };
  }

  /** Resolves once no snapshot is running or queued. */
  async idle(): Promise<void> {
    for (;;) {
      const running = [...this.units.values()].map((u) => u.running).filter((p): p is Promise<void> => p !== null);
      if (running.length === 0) return;
      await Promise.all(running);
    }
  }

  /**
   * Holds every write to the bucket until `verify` (the marker check) succeeds; retried with backoff from `baseMs`
   * (default 5 s, capped at 5 min). On success `onVerified` runs (the server starts its backups) and the pending units
   * sync. A StorageMarkerError on a retry keeps the hold for good: the bucket is not this server's.
   */
  holdUntilVerified(verify: () => Promise<unknown>, firstError: unknown, onVerified: () => void, baseMs: number = BACKOFF_BASE_MS): void {
    if (!this.store) return;
    const hold = { error: `the bucket could not be checked: ${messageOf(firstError)}`, failures: 1, timer: null as NodeJS.Timeout | null };
    this.hold = hold;
    const schedule = () => {
      if (this.closed) return;
      const delay = Math.min(baseMs * 2 ** (hold.failures - 1), BACKOFF_CAP_MS);
      this.opts.log(`storage: nothing is written to the bucket until it is reachable again (retry in ${Math.round(delay / 1000)} s): ${hold.error}`);
      hold.timer = setTimeout(() => {
        hold.timer = null;
        void verify().then(() => {
          if (this.hold !== hold || this.closed) return;
          this.hold = null;
          this.opts.log('storage: the bucket is reachable and its marker verified: syncing');
          try { onVerified(); } catch (err) { this.opts.log(`storage: ${messageOf(err)}`); }
          this.resume();
        }, (err: unknown) => {
          if (this.hold !== hold) return;
          hold.error = `the bucket could not be checked: ${messageOf(err)}`;
          if (err instanceof StorageMarkerError) {
            this.opts.log(`storage: ${err.message}`);
            return;
          }
          hold.failures += 1;
          schedule();
        });
      }, delay);
      hold.timer.unref?.();
    };
    schedule();
  }

  /** After a hold: every unit with a pending change, and every built workspace, is synced. */
  private resume(): void {
    for (const u of this.units.values()) if (u.dirtySince !== null || u.error !== null) void this.run(u);
    void this.scan();
  }

  /** The database backups (storage on): shown in `status()`, and run once more by `backupOnClose`. */
  attachBackups(backups: DbBackups): void { this.backups = backups; }

  /**
   * A database backup soon (`backupDebounceMs`, default 30 s; the changes meanwhile share it): called after a workspace
   * is created and after a membership is added, changed or removed, so a lost disk does not take an hour of them with it
   * (decisions log 2065). No-op while storage is off, held or closed; a failure is recorded by DbBackups, never thrown.
   */
  scheduleBackup(): void {
    if (!this.store || !this.backups || this.hold || this.closed || this.backupTimer) return;
    this.backupTimer = setTimeout(() => {
      this.backupTimer = null;
      if (!this.backups || this.hold || this.closed) return;
      void this.backups.backupNow().catch(() => {});
    }, this.opts.backupDebounceMs ?? 30_000);
    this.backupTimer.unref?.();
  }

  /** On close, after `flush`: stops the hourly backups and takes a last one. Never throws (a failure is logged). */
  async backupOnClose(): Promise<void> {
    const b = this.backups;
    if (!b) return;
    b.stop();
    if (this.hold) return;
    try {
      const r = await b.backupNow();
      this.opts.log(`storage: database backed up on close (${r.key})`);
    } catch { /* in `backupError` and the error log */ }
  }

  /**
   * Deletes, in every unit the bucket holds, the blobs its manifest does not name that are older than `olderThanMs`.
   * Each unit is collected in its turn (never while it is being snapshotted). Returns how many blobs were deleted;
   * a unit that fails is logged and skipped.
   */
  async gcAll(olderThanMs: number): Promise<number> {
    const store = this.store;
    if (!store || this.closed || this.gcRunning || this.hold) return 0;
    this.gcRunning = true;
    try {
      const found: Array<{ ws: string; slug: string | null }> = [];
      for await (const o of store.list('workspaces/')) {
        const m = UNIT_MANIFEST_RE.exec(o.key);
        if (!m || !UUID.test(m[1]!) || (m[2] !== undefined && !SLUG_RE.test(m[2]))) continue;
        found.push({ ws: m[1]!, slug: m[2] ?? null });
      }
      let deleted = 0;
      for (const { ws, slug } of found) {
        if (this.closed) break;
        const key = slug === null ? `workspaces/${ws}/root` : `workspaces/${ws}/projects/${slug}`;
        const known = this.units.has(key);
        const u = this.state(ws, slug);
        try {
          deleted += await this.withTurn(u, () => gcBlobs(store, u.unit.prefix, olderThanMs, this.now()));
        } catch (err) {
          this.opts.log(`storage: blob clean-up of ${key} failed: ${messageOf(err)}`);
        } finally {
          // A unit known only through the bucket does not stay in the status.
          if (!known && !u.running && !u.again && !u.debounce && !u.retry && u.dirtySince === null && u.error === null) {
            this.units.delete(key);
          }
        }
      }
      if (deleted > 0) this.opts.log(`storage: blob clean-up deleted ${deleted} unreferenced ${deleted === 1 ? 'blob' : 'blobs'}`);
      return deleted;
    } finally { this.gcRunning = false; }
  }

  /** Runs `fn` as the unit's turn: after any snapshot of it running, and with any snapshot asked meanwhile run after. */
  private async withTurn<T>(u: UnitState, fn: () => Promise<T>): Promise<T> {
    while (u.running) await u.running;
    let done!: () => void;
    u.running = new Promise<void>((r) => { done = r; });
    try { return await fn(); } finally {
      u.running = null;
      done();
      const again = u.again;
      u.again = null;
      if (again) void this.run(u).then(again.resolve);
    }
  }

  status(): StorageStatus {
    const configured = this.store !== null;
    const pending = this.pendingUnits();
    const failedUnits = [...this.units.values()].filter((u) => u.error !== null);
    // Every failure as (unit, code, message, since, at); the list is the newest first, the last error the latest `at`.
    const failures = [
      ...failedUnits.map((u) => ({ unit: u.key, code: u.failure?.code ?? 'error', message: u.failure?.message ?? u.error ?? '', since: u.failure?.since ?? 0, at: u.failure?.at ?? 0, full: u.error ?? '' })),
      ...[...this.undiscovered].map(([ws, d]) => ({ unit: `workspaces/${ws}`, code: 'list-failed', message: d.error.slice(`workspaces/${ws}: `.length), since: d.since, at: d.at, full: d.error })),
    ].sort((a, b) => b.since - a.since);
    const failing = failures.length + (this.hold ? 1 : 0);
    const since = pending.map((u) => Math.min(u.dirtySince ?? Infinity, u.inflightSince ?? Infinity));
    const latest = failures.reduce<(typeof failures)[number] | null>((m, f) => (m === null || f.at > m.at ? f : m), null);
    return {
      configured,
      endpoint: configured ? this.opts.endpoint ?? null : null,
      bucket: configured ? this.opts.bucket ?? null : null,
      held: this.hold !== null,
      units: this.units.size,
      synced: [...this.units.values()].filter((u) => u.error === null && !pending.includes(u)).length,
      pending: pending.length,
      failing,
      failingUnits: failures.slice(0, FAILING_UNITS_CAP).map(({ unit, code, message, since: s }) => ({ unit, code, message, since: s })),
      oldestUnsyncedAt: since.length ? Math.min(...since) : null,
      lastSyncAt: this.lastSyncAt,
      // From what is failing now (a unit that recovered no longer counts), not from the last failure ever seen.
      lastError: this.hold ? this.hold.error : latest?.full ?? null,
      lastBackup: this.backups?.lastBackup ?? null,
      backupError: this.backups?.backupError ?? null,
    };
  }

  /**
   * A database backup now (the admin's button). Refused with StorageUnavailableError while storage is off, or held
   * (the bucket marker is not verified: nothing is written to the bucket until it is). Failures keep `backupError`.
   */
  async backupNow(): Promise<{ at: number; size: number }> {
    if (!this.store || !this.backups) throw new StorageUnavailableError('storage-off');
    if (this.hold) throw new StorageUnavailableError('storage-held');
    const { at, size } = await this.backups.backupNow();
    return { at, size };
  }

  /** Stops the timers and the scan; a snapshot already running finishes on its own. */
  close(): void {
    this.closed = true;
    this.unsubscribe?.();
    if (this.scanTimer) clearInterval(this.scanTimer);
    this.scanTimer = null;
    if (this.gcTimer) clearTimeout(this.gcTimer);
    this.gcTimer = null;
    if (this.hold?.timer) clearTimeout(this.hold.timer);
    if (this.backupTimer) clearTimeout(this.backupTimer);
    this.backupTimer = null;
    this.backups?.stop();
    for (const u of this.units.values()) {
      if (u.debounce) clearTimeout(u.debounce);
      if (u.retry) clearTimeout(u.retry);
      u.debounce = null;
      u.retry = null;
    }
  }

  private pendingUnits(): UnitState[] {
    return [...this.units.values()].filter((u) => u.dirtySince !== null || u.inflightSince !== null);
  }

  private async scan(): Promise<void> {
    if (this.scanning || this.closed || !this.store) return;
    this.scanning = true;
    try {
      for (const ws of this.tracked) {
        try {
          if (this.undiscovered.has(ws)) await this.discover(ws).catch((err: unknown) => { this.undiscoverable(ws, err); });
          await this.syncWorkspace(ws);
        } catch (err) { this.opts.log(`storage: scan of workspaces/${ws} failed: ${messageOf(err)}`); }
      }
    } finally { this.scanning = false; }
  }

  /** At most one snapshot per unit: a call while one runs gets one more run after it (shared by every such call). */
  private run(u: UnitState): Promise<void> {
    if (!this.store) return Promise.resolve();
    // Held: the change stays pending (resume() runs it once the marker verifies).
    if (this.forgotten.has(u.key)) return Promise.resolve();
    if (this.hold) { u.dirtySince ??= this.now(); return Promise.resolve(); }
    if (u.running) {
      if (!u.again) {
        let resolveAgain!: () => void;
        const promise = new Promise<void>((r) => { resolveAgain = r; });
        u.again = { promise, resolve: resolveAgain };
      }
      return u.again.promise;
    }
    if (u.debounce) { clearTimeout(u.debounce); u.debounce = null; }
    if (u.retry) { clearTimeout(u.retry); u.retry = null; }
    const running = this.limited(() => this.snapshot(u)).then(() => {
      u.running = null;
      const again = u.again;
      u.again = null;
      if (again) void this.run(u).then(again.resolve);
    });
    u.running = running;
    return running;
  }

  private async limited(fn: () => Promise<void>): Promise<void> {
    while (this.active >= this.maxConcurrent) await new Promise<void>((r) => this.waiting.push(r));
    this.active += 1;
    try { await fn(); } finally {
      this.active -= 1;
      this.waiting.shift()?.();
    }
  }

  /** One snapshot of the unit; never throws (the outcome goes to the unit's state). */
  private async snapshot(u: UnitState): Promise<void> {
    const store = this.store!;
    const started = this.now();
    const prev = u.dirtySince;
    u.dirtySince = null;
    u.inflightSince = prev ?? started;
    try {
      const attempt = async () => {
        const { basis, pending: alsoAccept } = await this.knownShas(u);
        const take = () => snapshotUnit(store, u.unit, {
          basis, alsoAccept, beforeManifest: (sha) => this.writeShaFile(`${u.basisFile}.pending`, sha),
        });
        // The walk reads `.git/objects` before the refs: no commit may land meanwhile.
        return u.isProject ? this.opts.git.exclusive(u.unit.dir, take) : take();
      };
      try {
        let r;
        try { r = await attempt(); } catch (err) {
          // The root's copy in the bucket is not the one this disk synced from: merge it in first, then snapshot.
          if (u.isProject || !(err instanceof MirrorError && err.code === 'diverged')) throw err;
          await this.reconcileRoot(u);
          r = await attempt();
        }
        if (r.manifestSha) await this.writeBasis(u, r.manifestSha);
        this.lastSyncAt = this.now();
      } catch (err) {
        if (!(err instanceof MirrorError && err.code === 'empty')) throw err;
        // Nothing to mirror: never a manifest (absence is never deletion). With no copy in the bucket: clean. With one:
        // a missing (or empty) folder is restored from it. A folder that is there but holds nothing to mirror is clean
        // when the bucket's copy is the one this disk last synced (its content was removed here); otherwise the root
        // is merged with it, and a project is an error.
        const remote = await remoteManifestSha(store, u.key);
        if (remote !== null) {
          if (await absentOrEmpty(u.unit.dir)) await this.restore(u);
          else if (!(await this.accepts(u, remote))) {
            if (u.isProject) throw new MirrorError('exists', 'the bucket has a copy of this project but its folder holds nothing to mirror');
            await this.reconcileRoot(u);
          }
        }
      }
      this.succeeded(u);
    } catch (err) {
      this.fail(u, err, prev ?? started);
    } finally {
      u.inflightSince = null;
    }
  }

  /** Records a failure. `diverged` is not retried on a timer (only the scan sees it again): it needs a person. */
  private fail(u: UnitState, err: unknown, since: number = this.now()): void {
    u.failures += 1;
    u.error = `${u.key}: ${err instanceof MirrorError || err instanceof StorageError ? err.message : messageOf(err)}`;
    const at = this.now();
    u.failure = {
      code: err instanceof MirrorError || err instanceof StorageError ? err.code : 'error',
      message: err instanceof MirrorError || err instanceof StorageError ? err.message : messageOf(err),
      since: u.failure?.since ?? at, at,
    };
    const diverged = err instanceof MirrorError && err.code === 'diverged';
    if (!diverged) u.dirtySince = Math.min(since, u.dirtySince ?? Infinity);
    const delay = Math.min(BACKOFF_BASE_MS * 2 ** (u.failures - 1), BACKOFF_CAP_MS);
    const detail = u.error.slice(u.key.length + 2);
    if (diverged) { this.opts.log(`storage: ${u.key} not synced: ${detail}`); return; }
    this.opts.log(`storage: ${u.key} failed (attempt ${u.failures}), retry in ${Math.round(delay / 1000)} s: ${detail}`);
    if (!this.closed) {
      if (u.debounce) { clearTimeout(u.debounce); u.debounce = null; }
      if (u.retry) clearTimeout(u.retry);
      u.retry = setTimeout(() => { u.retry = null; void this.run(u); }, delay);
      u.retry.unref?.();
    }
  }

  private succeeded(u: UnitState): void {
    if (u.error !== null) this.opts.log(`storage: ${u.key} is in sync again`);
    u.failures = 0;
    u.error = null;
    u.failure = null;
  }
}

async function absentOrEmpty(dir: string): Promise<boolean> {
  const st = await lstat(dir).catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return null; throw err; });
  if (!st) return true;
  if (!st.isDirectory()) return false;
  return (await readdir(dir)).length === 0;
}
