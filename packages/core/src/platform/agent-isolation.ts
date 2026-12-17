import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { mkdir, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { realDirChain } from '../creatives/core-files.ts';
import { t } from '../i18n.ts';

/** Where the workspaces' short temp parents live (decision on finding 1 of server phase 8a). */
const SHORT_TMP_ROOT = '/tmp';

/**
 * Server phase 8a: the fixed parent of a workspace's per-run short TMPDIR, `/tmp/ms-<16 hex of sha256(workspace id)>`.
 * `claude` keeps its Unix sockets (the sandbox's network bridges) in TMPDIR, so the path stays short (a socket path holds
 * 108 bytes); one parent per workspace lets every run deny the other workspaces' parents.
 */
export function runTmpParentFor(workspaceId: string): string {
  return join(SHORT_TMP_ROOT, `ms-${createHash('sha256').update(workspaceId).digest('hex').slice(0, 16)}`);
}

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
 * Phase 8a: also the other workspaces' short temp parents (`runTmpParentFor`), and the run's own as `runTmpParent`.
 * Remote MCP: also the run's project's `.studio/drafts` (the people's private drafts), made as a real folder when missing.
 *
 * Computed per run: an entry created later (a new workspace or project) is on the next run's list, not on this one's.
 */
export async function serverDenyPaths(dataDir: string, workspaceId: string, projectSlug: string): Promise<{ dirs: string[]; files: string[]; runTmpParent: string }> {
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
      // Phase 8a: another workspace's short temp parent (its live runs' sockets). Made now (0700) when missing, so the
      // sandbox has a folder to cover even if that workspace's first run starts after this one.
      if (depth === 1 && e.isDirectory()) {
        const other = runTmpParentFor(e.name);
        await mkdir(other, { mode: 0o700 }).catch(() => {});
        dirs.add(other);
      }
    }
    if (!next || !next.isDirectory()) throw new Error(t().jobs.isolationChainBroken({ path: join(parent, keep) }));
    parent = join(parent, keep);
  }
  // Remote MCP (spec §5.5, §6): the people's drafts of the run's own project are each person's alone, never the agent's to
  // read (whoever started the run). Made now as a real folder when missing (a sandbox may skip a deny path that does not
  // exist, and a draft opened during the run would land there uncovered); a link or a non-folder there fails closed.
  // Listed under both spellings.
  if (!(await realDirChain(parent, ['.studio', 'drafts']))) throw new Error(t().jobs.isolationChainBroken({ path: join(parent, '.studio', 'drafts') }));
  for (const project of new Set([parent, await realpath(parent)])) dirs.add(join(project, '.studio', 'drafts'));
  return { dirs: [...dirs], files: [...files], runTmpParent: runTmpParentFor(workspaceId) };
}
