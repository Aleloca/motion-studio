import type { Dirent } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { t } from '../i18n.ts';

/** The workspace's codebase store: readable by its runs (the launcher already scopes what they may do there). */
const CODEBASES = 'codebases';

/**
 * Server phase 4, Task 6 (spec §10): what an agent run of `projects/<projectSlug>` in workspace `workspaceId` must never
 * read in `dataDir`. For each folder on the chain `dataDir → workspaces → <ws> → projects`, every entry that is not on the
 * way to the run's project: the database and its WAL, `storage/`, `integrity/`, `claude-accounts/`, `whisper/`,
 * `chromium/`, `tmp/`, the other workspaces, the workspace's `.config/`, the other projects. `<ws>/codebases` is the only
 * exception. Folders go in `dirs` (denied with everything below), anything else (files, links) in `files`; each under its
 * plain spelling and the one through the chain folder's real path. Links are never followed: a link is an entry of its
 * own, and the walk refuses a chain step that is not a real folder (fail closed, the run does not start).
 *
 * Computed per run: an entry created later (a new workspace or project) is on the next run's list, not on this one's.
 */
export async function serverDenyPaths(dataDir: string, workspaceId: string, projectSlug: string): Promise<{ dirs: string[]; files: string[] }> {
  const dirs = new Set<string>();
  const files = new Set<string>();
  const chain = ['workspaces', workspaceId, 'projects', projectSlug];
  let parent = dataDir;
  for (const [depth, keep] of chain.entries()) {
    const entries: Dirent[] = await readdir(parent, { withFileTypes: true });
    const real = await realpath(parent);
    let next: Dirent | undefined;
    for (const e of entries) {
      if (e.name === keep) { next = e; continue; }
      // `<dataDir>/workspaces/<ws>/codebases`.
      if (depth === 2 && e.name === CODEBASES) continue;
      const out = e.isDirectory() ? dirs : files;
      out.add(join(parent, e.name));
      out.add(join(real, e.name));
    }
    if (!next || !next.isDirectory()) throw new Error(t().jobs.isolationChainBroken({ path: join(parent, keep) }));
    parent = join(parent, keep);
  }
  return { dirs: [...dirs], files: [...files] };
}
