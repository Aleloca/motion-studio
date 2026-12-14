import { constants, type Dirent } from 'node:fs';
import { lstat, open, readdir, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Server phase 8a (finding 2): Claude Code's Linux sandbox (bubblewrap) blocks the creation of git files it protects by
 * mounting over them, and leaves the mount points behind in the project's `.git` after `claude` exits: empty files
 * (`config.worktree`, `commondir`) and empty folders (`worktrees/`, `lfs/`, …). The integrity tripwire would take them for a
 * tamper and git-safety would refuse the repository. So the launcher lists `.git` before the run and, after it, removes only
 * what is new AND empty (a 0-byte regular file, a folder left empty), deepest first. Anything that existed before, has
 * content, or is a link is never touched, so a real change still reaches the tripwire. A `*.lock` file is left alone too: it
 * may belong to a git still running.
 *
 * One exception with content, measured live: on the server, `claude` itself writes a new top-level `.git/commondir` holding
 * only `.` within ~50 ms of starting (before any tool or git call). `.` names the `.git` folder itself, so for git that file
 * means exactly what its absence means; it is removed when new and holding exactly `.` (with or without a newline).
 */

/** A `commondir` naming the `.git` folder itself. */
const SELF_COMMONDIR = new Set(['.', '.\n']);

/**
 * Whether `p` is a regular file holding exactly `.` (or `.` and a newline). Opened without following a link and without
 * blocking (a FIFO swapped in never hangs the check), checked with fstat (a regular file of at most 16 bytes), read bounded.
 * Anything else, or any error, answers false: the entry stays for the tripwire.
 */
async function isSelfCommondir(p: string): Promise<boolean> {
  let fh;
  try {
    fh = await open(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = await fh.stat();
    if (!st.isFile() || st.size > 16) return false;
    const buf = Buffer.alloc(16);
    const { bytesRead } = await fh.read(buf, 0, 16, 0);
    return SELF_COMMONDIR.has(buf.subarray(0, bytesRead).toString('utf8'));
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** Every entry below `<projectDir>/.git` as a path relative to it; null when `.git` is not a real folder. Links not followed. */
export async function listGitEntries(projectDir: string): Promise<Set<string> | null> {
  const root = join(projectDir, '.git');
  const st = await lstat(root).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
  const out = new Set<string>();
  const walk = async (rel: string) => {
    let entries: Dirent[];
    try { entries = await readdir(join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      out.add(r);
      if (e.isDirectory()) await walk(r);
    }
  };
  await walk('');
  return out;
}

/** Removes the entries of `.git` that are not in `before` and are empty (see above). Returns what it removed. */
export async function removeNewEmptyGitEntries(projectDir: string, before: Set<string> | null): Promise<string[]> {
  if (!before) return [];
  const now = await listGitEntries(projectDir);
  if (!now) return [];
  const root = join(projectDir, '.git');
  // Deepest first, so a new folder holding only new empty entries is empty by the time it is reached.
  const fresh = [...now].filter((r) => !before.has(r)).sort((a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a));
  const removed: string[] = [];
  for (const rel of fresh) {
    const p = join(root, rel);
    const st = await lstat(p).catch(() => null);
    if (!st || st.isSymbolicLink()) continue;
    try {
      if (st.isFile() && st.size === 0 && !rel.endsWith('.lock')) { await unlink(p); removed.push(rel); }
      else if (rel === 'commondir' && st.isFile() && await isSelfCommondir(p)) { await unlink(p); removed.push(rel); }
      // rmdir removes only an empty folder: one with anything left in it stays.
      else if (st.isDirectory()) { await rmdir(p); removed.push(rel); }
    } catch { /* not empty, or gone meanwhile: left to the tripwire */ }
  }
  return removed;
}
