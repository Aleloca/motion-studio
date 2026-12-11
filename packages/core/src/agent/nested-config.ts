import { lstat, opendir, rename } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/**
 * Decision 2066, point 3: the names Claude Code reads as its own configuration or instructions. At the project root they are
 * the protected files of the launcher and the tripwire (decisions log 141); anywhere below it they are neutralized before a
 * run (a nested `.claude` loads its hooks when it is the run's working folder, a nested `CLAUDE.md` is read as instructions
 * when the agent works in its folder) and a new one after a run is a tamper.
 */
export const NESTED_AGENT_NAMES = ['CLAUDE.md', 'CLAUDE.local.md', '.claude', '.mcp.json'] as const;
const LOWER = new Set(NESTED_AGENT_NAMES.map((n) => n.toLowerCase()));
/** Any letter case: a case-insensitive volume (macOS, Windows) opens `claude.md` for `CLAUDE.md`. */
export const isAgentConfigName = (name: string): boolean => LOWER.has(name.toLowerCase());

/**
 * Entries walked before the scan gives up (fix round 1): an incomplete scan fails closed (the launcher refuses the run, or
 * quarantines the project after one), so the limit is high enough for any real project.
 */
export const NESTED_SCAN_LIMIT = 200_000;

export type NestedAgentConfig = string[] & { truncated: boolean };

/**
 * Absolute paths of the agent configuration entries strictly below `projectDir` (the root's own are left to the protected-file
 * logic: the root `.claude` and the root `.git` are not entered; every other folder is, `node_modules`, `.cache` and a nested
 * `.git` included). Links are never followed: a link with a configuration name is a match itself. Folders are read as a
 * stream (`opendir`), never whole. `truncated` says the scan is incomplete: more than `limit` entries (200,000), or a folder
 * that could not be read (other than one that vanished meanwhile). Callers fail closed on it.
 */
export async function findNestedAgentConfig(projectDir: string, opts: { limit?: number } = {}): Promise<NestedAgentConfig> {
  const limit = opts.limit ?? NESTED_SCAN_LIMIT;
  const out = Object.assign([] as string[], { truncated: false });
  let seen = 0;
  const walk = async (dir: string, root: boolean): Promise<void> => {
    let handle;
    try { handle = await opendir(dir); } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') out.truncated = true;
      return;
    }
    try {
      for await (const e of handle) {
        if (++seen > limit) { out.truncated = true; return; }
        if (isAgentConfigName(e.name)) {
          if (!root) out.push(join(dir, e.name));
          continue;
        }
        if (e.isDirectory() && !(root && e.name === '.git')) await walk(join(dir, e.name), false);
        if (out.truncated) return;
      }
    } catch { out.truncated = true; } finally {
      // An early return leaves the handle open: close it (closing one already closed by the iterator throws).
      await handle.close().catch(() => {});
    }
  };
  await walk(projectDir, true);
  return out;
}

/**
 * Renames each entry to `<name>.disabled` (`.disabled-2`, … when taken), never overwriting anything. Returns the new paths, in
 * the order given; an entry already gone is skipped.
 */
export async function neutralizeNestedAgentConfig(paths: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const p of paths) {
    for (let i = 1; ; i++) {
      const to = join(dirname(p), `${basename(p)}.disabled${i === 1 ? '' : `-${i}`}`);
      if (await lstat(to).then(() => true, () => false)) continue;
      try {
        await rename(p, to);
        out.push(to);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw err;
      }
      break;
    }
  }
  return out;
}
