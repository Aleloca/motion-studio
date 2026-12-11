/**
 * The platform database in the bucket (server phase 3, spec §12).
 *
 *   server.json                                   the bucket marker: ties the bucket to this server's SECRET_KEY
 *   backups/db/<YYYYMMDDTHHmmssZ>.sqlite.sealed   a `VACUUM INTO` copy of `platform.sqlite`, sealed (sealBytes)
 *   backups/db/latest.json                        the newest backup's key, time and size
 *
 * At start, when storage is on: `ensureBucketMarker` (a bucket sealed under another key refuses the start, and nothing is
 * written to it), then `restoreDbIfMissing` (a disk with no database takes the newest backup), then the database opens.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { seal, sealBytes, unseal, unsealBytes } from '../crypto.ts';
import type { PlatformDb } from '../db.ts';
import type { ObjectStore } from './object-store.ts';

export const MARKER_KEY = 'server.json';
export const MARKER_SCHEMA = 'motion-studio/server@1';
const MARKER_CHECK = 'motion-studio-bucket';
export const BACKUP_PREFIX = 'backups/db/';
export const LATEST_KEY = `${BACKUP_PREFIX}latest.json`;
const LATEST_SCHEMA = 'motion-studio/db-backup@1';
const BACKUP_RE = /^backups\/db\/(\d{8}T\d{6}Z)\.sqlite\.sealed$/;
const DB_FILE = 'platform.sqlite';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** prune: the newest backups always kept, and the UTC days that keep their newest one. */
const KEEP_NEWEST = 48;
const KEEP_DAYS = 30;

/** The bucket belongs to another server, or SECRET_KEY is not the one it was set up with. Nothing was written. */
export class StorageMarkerError extends Error {
  constructor(detail: string) {
    super(`The bucket belongs to another server or SECRET_KEY differs from the one it was set up with (${detail}). `
      + 'Start with the SECRET_KEY this bucket was created under, or point S3_BUCKET at another bucket. Nothing was written to the bucket.');
    this.name = 'StorageMarkerError';
  }
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

function parseJson(body: Buffer): Record<string, unknown> | null {
  try {
    const v = JSON.parse(body.toString('utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch { return null; }
}

/** True when `sealed` is the marker check sealed under `key`. */
function checks(key: Buffer, sealed: unknown): boolean {
  if (typeof sealed !== 'string') return false;
  try { return unseal(key, sealed) === MARKER_CHECK; } catch { return false; }
}

/**
 * `server.json`: created on a bucket that has none; checked against `key` otherwise. A marker that does not unseal (or
 * a markerless bucket whose database backups were sealed under another key) throws StorageMarkerError before any write.
 */
export async function ensureBucketMarker(store: ObjectStore, key: Buffer, now: () => number = Date.now): Promise<'created' | 'ok'> {
  const body = await store.get(MARKER_KEY);
  if (body) {
    const m = parseJson(body);
    if (!m || m.schema !== MARKER_SCHEMA) throw new StorageMarkerError(`${MARKER_KEY} is not a Motion Studio server marker`);
    if (!checks(key, m.check)) throw new StorageMarkerError(`${MARKER_KEY} does not open with this SECRET_KEY`);
    return 'ok';
  }
  const latest = await store.get(LATEST_KEY);
  if (latest) {
    const l = parseJson(latest);
    if (l && l.check !== undefined && !checks(key, l.check)) {
      throw new StorageMarkerError(`the database backups in the bucket do not open with this SECRET_KEY`);
    }
  }
  const marker = { schema: MARKER_SCHEMA, createdAt: new Date(now()).toISOString(), check: seal(key, MARKER_CHECK) };
  await store.put(MARKER_KEY, Buffer.from(JSON.stringify(marker)));
  return 'created';
}

/** The backup to restore: the one `latest.json` names, else (latest.json never written) the newest in the listing. */
async function latestBackupKey(store: ObjectStore): Promise<string | null> {
  const body = await store.get(LATEST_KEY);
  if (body) {
    const l = parseJson(body);
    if (l && typeof l.key === 'string' && BACKUP_RE.test(l.key)) return l.key;
    throw new Error(`Cannot restore the platform database: ${LATEST_KEY} in the bucket is unreadable`);
  }
  let newest: string | null = null;
  for await (const o of store.list(BACKUP_PREFIX)) if (BACKUP_RE.test(o.key) && (newest === null || o.key > newest)) newest = o.key;
  return newest;
}

/**
 * When `<dataDir>/platform.sqlite` is absent: the newest backup is unsealed into a temporary file inside `dataDir`,
 * checked (`PRAGMA integrity_check` = ok) and renamed into place. 'present': the database is there (the bucket is not
 * asked); 'fresh': the bucket has no backup. A backup that cannot be restored throws, and leaves no database behind.
 */
export async function restoreDbIfMissing(store: ObjectStore, dataDir: string, key: Buffer): Promise<'present' | 'restored' | 'fresh'> {
  const target = join(dataDir, DB_FILE);
  if (existsSync(target)) return 'present';
  const backupKey = await latestBackupKey(store);
  if (backupKey === null) return 'fresh';
  const sealed = await store.get(backupKey);
  if (!sealed) throw new Error(`Cannot restore the platform database: the backup ${backupKey} named in the bucket is missing`);
  let plain: Buffer;
  try { plain = unsealBytes(key, sealed); } catch {
    throw new StorageMarkerError(`the database backup ${backupKey} does not open with this SECRET_KEY`);
  }
  await mkdir(dataDir, { recursive: true });
  const tmp = join(dataDir, `${DB_FILE}.restore-${randomBytes(6).toString('hex')}.tmp`);
  const cleanup = () => Promise.all([tmp, `${tmp}-wal`, `${tmp}-shm`, `${tmp}-journal`].map((f) => rm(f, { force: true })));
  try {
    await writeFile(tmp, plain, { mode: 0o600 });
    let result: string;
    try {
      const db = new DatabaseSync(tmp);
      try {
        const rows = db.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>;
        result = rows.map((r) => String(Object.values(r)[0])).join('; ');
      } finally { db.close(); }
    } catch (err) { result = messageOf(err); }
    if (result !== 'ok') throw new Error(`Cannot restore the platform database from ${backupKey}: the integrity check failed (${result})`);
    // A journal left by another database must not be applied to this one.
    await Promise.all([`${target}-wal`, `${target}-shm`, `${target}-journal`].map((f) => rm(f, { force: true })));
    await rename(tmp, target);
  } finally {
    await cleanup();
  }
  return 'restored';
}

/** `20261210T153000Z` */
function stamp(at: number): string {
  return new Date(at).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function parseStamp(s: string): number {
  return Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(9, 11), +s.slice(11, 13), +s.slice(13, 15));
}

export interface DbBackupsOptions {
  /**
   * Where the plaintext `VACUUM INTO` copy is written before it is sealed (default: `tmp/` beside the database, i.e.
   * `<dataDir>/tmp`, 0700). Never the database's own folder: an entry that appears in `dataDir` while an agent runs is not
   * on that run's deny list (Task 6, platform/agent-isolation.ts), and `<dataDir>/tmp` always is.
   */
  tempDir?: string;
  /** Failed backups go here (default `console.error`). */
  logError?: (err: unknown) => void;
}

/** Sealed backups of the platform database: hourly (`start`), on close, and on demand (`backupNow`). */
export class DbBackups {
  lastBackup: { at: number; size: number } | null = null;
  backupError: string | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private readonly tempDir: string;
  private readonly logError: (err: unknown) => void;

  constructor(
    private readonly store: ObjectStore,
    private readonly db: PlatformDb,
    private readonly key: Buffer,
    private readonly now: () => number = Date.now,
    opts: DbBackupsOptions = {},
  ) {
    const location = db.db.location();
    this.tempDir = opts.tempDir ?? (location ? join(dirname(location), 'tmp') : tmpdir());
    this.logError = opts.logError ?? ((err: unknown) => console.error(err));
  }

  /** One backup now (after any one running): `VACUUM INTO` a temporary file, seal it, put it, then point latest.json at it. */
  backupNow(): Promise<{ key: string; at: number; size: number }> {
    const next = this.chain.then(() => this.backup());
    this.chain = next.catch(() => {});
    return next;
  }

  private async backup(): Promise<{ key: string; at: number; size: number }> {
    const at = this.now();
    const objectKey = `${BACKUP_PREFIX}${stamp(at)}.sqlite.sealed`;
    const tmp = join(this.tempDir, `.${DB_FILE}.backup-${randomBytes(6).toString('hex')}.tmp`);
    try {
      let sealed: Buffer;
      try {
        await mkdir(this.tempDir, { recursive: true, mode: 0o700 });
        this.db.db.prepare('VACUUM INTO ?').run(tmp);
        sealed = sealBytes(this.key, await readFile(tmp));
      } finally {
        await rm(tmp, { force: true });
      }
      await this.store.put(objectKey, sealed);
      const latest = { schema: LATEST_SCHEMA, key: objectKey, at, size: sealed.length, check: seal(this.key, MARKER_CHECK) };
      await this.store.put(LATEST_KEY, Buffer.from(JSON.stringify(latest)));
      this.lastBackup = { at, size: sealed.length };
      this.backupError = null;
      return { key: objectKey, at, size: sealed.length };
    } catch (err) {
      this.backupError = `database backup failed: ${messageOf(err)}`;
      this.logError(new Error(this.backupError));
      throw err;
    }
  }

  /**
   * Keeps the newest 48 backups and the newest of each of the last 30 UTC days (today included); deletes the rest.
   * Returns how many were deleted.
   */
  async prune(): Promise<number> {
    const all: Array<{ key: string; at: number }> = [];
    for await (const o of this.store.list(BACKUP_PREFIX)) {
      const m = BACKUP_RE.exec(o.key);
      if (m) all.push({ key: o.key, at: parseStamp(m[1]!) });
    }
    all.sort((a, b) => b.at - a.at || (a.key < b.key ? 1 : -1));
    const keep = new Set(all.slice(0, KEEP_NEWEST).map((b) => b.key));
    const today = Math.floor(this.now() / DAY);
    const days = new Set<number>();
    for (const b of all) {
      const day = Math.floor(b.at / DAY);
      if (day <= today - KEEP_DAYS || days.has(day)) continue;
      days.add(day);
      keep.add(b.key);
    }
    let deleted = 0;
    for (const b of all) {
      if (keep.has(b.key)) continue;
      await this.store.delete(b.key);
      deleted += 1;
    }
    return deleted;
  }

  /** Hourly `backupNow` + `prune` (failures in `backupError` and the error log). Unref'd; `stop` clears it. */
  start(intervalMs: number = HOUR): void {
    this.stop();
    this.timer = setInterval(() => { void this.scheduled(); }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async scheduled(): Promise<void> {
    try {
      await this.backupNow();
    } catch { return; /* recorded by backup() */ }
    try {
      await this.prune();
    } catch (err) {
      this.backupError = `pruning the database backups failed: ${messageOf(err)}`;
      this.logError(new Error(this.backupError));
    }
  }
}
