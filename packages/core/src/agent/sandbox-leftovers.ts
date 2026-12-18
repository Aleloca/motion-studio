import type { Dirent } from 'node:fs';
import { lstat, readdir, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isSelfCommondir } from '../git-safety.ts';

/**
 * Server phase 8a (finding 2): Claude Code's Linux sandbox (bubblewrap) blocks the creation of git files it protects by
 * mounting over them, and leaves the mount points behind in the project's `.git` after `claude` exits: empty files
 * (`config.worktree`, `commondir`) and empty folders (`worktrees/`, `lfs/`, …). The integrity tripwire would take them for a
 * tamper and git-safety would refuse the repository. So the launcher lists `.git` before the run and, after it, removes only
 * what is new AND empty (a 0-byte regular file, a folder left empty), deepest first. Anything that existed before, has
 * content, or is a link is never touched, so a real change still reaches the tripwire. In `.git` a `*.lock` file is left
 * alone too: it may belong to a git still running. (Elsewhere a lock file is the sandbox's: an empty `yarn.lock`.)
 *
 * One exception with content, measured live: on the server, `claude` itself writes a new top-level `.git/commondir` holding
 * only `.` within ~50 ms of starting (before any tool or git call). `.` names the `.git` folder itself, so for git that file
 * means exactly what its absence means; it is removed when new and holding exactly `.` (with or without a newline).
 *
 * The same happens in the run's working folder (2.1.341: empty `.npmrc`, `.env`, `package.json`, `.claude/commands/`, …). A
 * video analysis works in its frames' folder (decision 1541), where a new `.claude` counts as agent configuration: on the
 * server every analysis failed and quarantined its project. That folder is cleaned after the run by the same rule.
 *
 * Every other run works in the project itself, where the same mount points stayed at its root (an empty `package.json`
 * breaks a later `npm`). There only the root's own entries, `.claude` and the folders new at the root are looked at: the
 * app writes empty files of its own elsewhere meanwhile (a creative's `work/.gitkeep`).
 */

/** Every entry below `root` as a path relative to it; null when `root` is not a real folder. Links not followed. */
export async function listEntries(root: string): Promise<Set<string> | null> {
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

/**
 * A project used as the run's working folder: its root's entries, everything below `.claude`, and everything below a root
 * folder that is not in `before` (so new). Null when `root` is not a real folder. Links not followed.
 */
export async function listWorkingFolder(root: string, before: Set<string> | null = null): Promise<Set<string> | null> {
  const st = await lstat(root).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
  const out = new Set<string>();
  let top: Dirent[];
  try { top = await readdir(root, { withFileTypes: true }); } catch { return out; }
  for (const e of top) {
    out.add(e.name);
    if (!e.isDirectory() || (e.name !== '.claude' && (!before || before.has(e.name)))) continue;
    for (const r of await listEntries(join(root, e.name)) ?? []) out.add(`${e.name}/${r}`);
  }
  return out;
}

/** Removes the entries of `root` that are not in `before` and are empty (see above). Returns what it removed. */
export async function removeNewEmptyEntries(root: string, before: Set<string> | null, alsoRemove: (rel: string, path: string) => Promise<boolean> = async () => false, list: (root: string) => Promise<Set<string> | null> = listEntries, keepLocks = false): Promise<string[]> {
  if (!before) return [];
  const now = await list(root);
  if (!now) return [];
  // Deepest first, so a new folder holding only new empty entries is empty by the time it is reached.
  const fresh = [...now].filter((r) => !before.has(r)).sort((a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a));
  const removed: string[] = [];
  for (const rel of fresh) {
    const p = join(root, rel);
    const st = await lstat(p).catch(() => null);
    if (!st || st.isSymbolicLink()) continue;
    try {
      if (st.isFile() && st.size === 0 && !(keepLocks && rel.endsWith('.lock'))) { await unlink(p); removed.push(rel); }
      else if (st.isFile() && await alsoRemove(rel, p)) { await unlink(p); removed.push(rel); }
      // rmdir removes only an empty folder: one with anything left in it stays.
      else if (st.isDirectory()) { await rmdir(p); removed.push(rel); }
    } catch { /* not empty, or gone meanwhile: left to the tripwire */ }
  }
  return removed;
}

/** Removes what the sandbox left in the project used as the working folder (see `listWorkingFolder`). */
export const removeNewEmptyWorkingEntries = (projectDir: string, before: Set<string> | null): Promise<string[]> =>
  removeNewEmptyEntries(projectDir, before, async () => false, (root) => listWorkingFolder(root, before));

/** Every entry below `<projectDir>/.git`; null when `.git` is not a real folder. */
export const listGitEntries = (projectDir: string): Promise<Set<string> | null> => listEntries(join(projectDir, '.git'));

/** Removes what the sandbox left in `.git`: the new empty entries, and a new top-level `commondir` holding only `.`. */
export const removeNewEmptyGitEntries = (projectDir: string, before: Set<string> | null): Promise<string[]> =>
  removeNewEmptyEntries(join(projectDir, '.git'), before, async (rel, path) => rel === 'commondir' && isSelfCommondir(path), listEntries, true);
