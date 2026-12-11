import { lstat, readdir, rename } from 'node:fs/promises';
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

/** Folders the scan never enters: git's own, the package folders, the sandbox's download caches. */
const SKIP = new Set(['.git', 'node_modules', '.cache']);
export const NESTED_SCAN_LIMIT = 10_000;

export type NestedAgentConfig = string[] & { truncated: boolean };

/**
 * Absolute paths of the agent configuration entries strictly below `projectDir` (the root's own are left to the protected-file
 * logic, and the root `.claude` is not entered). Links are never followed: a link with a configuration name is a match itself.
 * Stops after `limit` entries (10,000) and says so in `truncated`. Unreadable folders are skipped.
 */
export async function findNestedAgentConfig(projectDir: string, opts: { limit?: number } = {}): Promise<NestedAgentConfig> {
  const limit = opts.limit ?? NESTED_SCAN_LIMIT;
  const out = Object.assign([] as string[], { truncated: false });
  let seen = 0;
  const walk = async (dir: string, root: boolean): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (++seen > limit) { out.truncated = true; return; }
      if (isAgentConfigName(e.name)) {
        if (!root) out.push(join(dir, e.name));
        continue;
      }
      if (e.isDirectory() && !SKIP.has(e.name)) await walk(join(dir, e.name), false);
      if (out.truncated) return;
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
