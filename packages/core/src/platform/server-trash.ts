import { randomBytes } from 'node:crypto';
import { cp, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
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
export function serverTrash(dataDir: string, workspaceId: string, now: () => Date = () => new Date()): TrashFn {
  return async (absPath) => {
    const folder = join(dataDir, 'trash', workspaceId, `${dayOf(now())}-${randomBytes(4).toString('hex')}`);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const to = join(folder, basename(absPath));
    try { await rename(absPath, to); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
      await cp(absPath, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
      await rm(absPath, { recursive: true, force: true });
    }
  };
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
      await rm(join(root, ws, entry), { recursive: true, force: true });
      removed++;
    }
  }
  return removed;
}
