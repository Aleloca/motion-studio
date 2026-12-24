import { randomBytes } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import type { TrashFn } from '../trash.ts';

/** A trashed folder is purged once its dated folder is older than this (judged from the folder's name, not its mtime). */
export const TRASH_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const DATED = /^(\d{4})-(\d{2})-(\d{2})-[0-9a-f]{8}$/;

const dayOf = (d: Date) => d.toISOString().slice(0, 10);

/**
 * The server's trash for one workspace: a deleted folder moves to `<dataDir>/trash/<workspaceId>/<YYYY-MM-DD>-<8 hex>/<basename>`
 * (its own dated folder each time, so a name is never overwritten). Outside `workspaces/`, so it is in no mirrored unit.
 * `rename`; on `EXDEV` a recursive copy, then the removal.
 */
export interface TrashOps { rename: typeof rename; cp: typeof cp; /** Test seam: writes the project marker. */ writeFile?: typeof writeFile }
export const TRASH_OPS: TrashOps = { rename, cp, writeFile };
const REAL_OPS = TRASH_OPS;

/**
 * Moves `absPath` into a new dated trash folder of the workspace and returns that folder (the moved entry is
 * `<folder>/<basename>`). On failure nothing is left in the trash and the source is untouched.
 */
export async function serverTrashMove(dataDir: string, workspaceId: string, absPath: string, now: () => Date = () => new Date(), ops: TrashOps = REAL_OPS): Promise<string> {
  const name = basename(absPath);
  if (name === '' || name === '.' || name === '..') throw new Error(`Cannot trash ${JSON.stringify(absPath)}`);
  const folder = join(dataDir, 'trash', workspaceId, `${dayOf(now())}-${randomBytes(4).toString('hex')}`);
  // Service API (true deletion): which project it came from, so purging that project takes its trash with it. Written
  // before the move, inside the same dated folder: an entry is never there unmarked (a failed write moves nothing).
  const project = projectOf(dataDir, workspaceId, absPath);
  if (project !== null && name === FROM) throw new Error(`Cannot trash ${JSON.stringify(absPath)}`);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  try {
    if (project !== null) await (ops.writeFile ?? writeFile)(join(folder, FROM), JSON.stringify({ project }), { mode: 0o600 });
    await moveFolder(absPath, join(folder, name), ops);
  } catch (err) {
    // No empty or half-copied dated folder is left; the source is untouched.
    await rm(folder, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  // After a copy the source is still there (a rename moved it): removed only once the copy succeeded.
  await rm(absPath, { recursive: true, force: true });
  return folder;
}

/** The marker of a dated trash folder: the project its entry came from. */
const FROM = '.from-project.json';

/** The project slug of a path inside `<dataDir>/workspaces/<ws>/projects/<slug>/…`, or null. */
function projectOf(dataDir: string, ws: string, absPath: string): string | null {
  const parts = relative(join(dataDir, 'workspaces', ws, 'projects'), absPath).split(sep);
  return parts.length >= 1 && parts[0] !== '' && parts[0] !== '..' ? parts[0]! : null;
}

/**
 * Service API (true deletion): removes every dated trash folder of the workspace whose entry came from project `slug`.
 * Returns how many it removed.
 */
export async function purgeTrashOf(dataDir: string, ws: string, slug: string): Promise<number> {
  const root = join(dataDir, 'trash', ws);
  let removed = 0;
  for (const entry of await readdir(root).catch(() => [] as string[])) {
    if (!DATED.test(entry)) continue;
    let from: unknown;
    try { from = (JSON.parse(await readFile(join(root, entry, FROM), 'utf8')) as { project?: unknown }).project; } catch { continue; }
    if (from !== slug) continue;
    await rm(join(root, entry), { recursive: true, force: true });
    removed++;
  }
  return removed;
}

export function serverTrash(dataDir: string, workspaceId: string, now: () => Date = () => new Date(), ops: TrashOps = REAL_OPS): TrashFn {
  return async (absPath) => { await serverTrashMove(dataDir, workspaceId, absPath, now, ops); };
}

/**
 * `rename`; on `EXDEV` a recursive copy, after which the source is still there: the caller removes it (a no-op after a
 * rename) once it no longer needs it. A failed copy throws; the caller removes the partial copy.
 */
export async function moveFolder(from: string, to: string, ops: TrashOps = REAL_OPS): Promise<void> {
  try {
    await ops.rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    await ops.cp(from, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * When something trashed at `at` (ms) is purged: the start of the UTC day after its 30th, the whole-day rule of
 * `purgeTrash` (a folder dated 30 days ago is kept through that day).
 */
export function trashExpiresAt(at: number): number {
  const d = new Date(at);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + TRASH_MAX_AGE_MS + DAY_MS;
}

/** Removes the dated trash folders older than 30 days, in every workspace; returns how many it removed. */
export async function purgeTrash(dataDir: string, now: () => Date = () => new Date()): Promise<number> {
  const root = join(dataDir, 'trash');
  // By whole days: a folder dated 30 days ago is kept through that day.
  const t = now();
  const cutoff = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()) - TRASH_MAX_AGE_MS;
  let removed = 0;
  for (const ws of await readdir(root).catch(() => [] as string[])) {
    for (const entry of await readdir(join(root, ws)).catch(() => [] as string[])) {
      const m = DATED.exec(entry);
      if (!m) continue;
      if (Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) >= cutoff) continue;
      try { await rm(join(root, ws, entry), { recursive: true, force: true }); removed++; } catch (err) { console.error(`Motion Studio: trash folder ${entry} was not purged: ${(err as Error).message}`); }
    }
  }
  return removed;
}
