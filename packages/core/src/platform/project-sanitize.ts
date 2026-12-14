import { lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execCommand, type CommandExec } from '../exec.ts';
import type { Git } from '../git.ts';
import { HARDENED_FLAGS, hardenedGitEnv, inspectGitSafety } from '../git-safety.ts';
import { t } from '../i18n.ts';
import { CLAUDE_MD, CONTEXT_MD, GITATTRIBUTES, GITIGNORE } from '../project-template.ts';
import { readRegularFile } from '../safe-read.ts';
import { MirrorError } from './storage/folder-mirror.ts';

/**
 * A project folder that comes from outside the server's own writes (a zip import, a restore from the bucket) is never
 * trusted with the agent's configuration: Claude Code would load a project's `.claude/settings*.json` (hooks, helpers,
 * env), `.mcp.json` and the `CLAUDE.md` imports in its own process, outside the sandbox. The import (decisions log 2056,
 * 2064) and the hydration of a project (decisions log 2067) share this clean-up.
 */

/** The agent's own configuration a project may carry: never trusted, removed. */
export const REMOVED_PROTECTED = ['.claude', '.mcp.json', 'CLAUDE.local.md', '.studio/permissions.json'] as const;
/**
 * Phase 7: a plugin's own files at the project's root (`.motion-studio/`, its private git; `.motion-studio.json`), under
 * any spelling a case-insensitive disk reads the same: removed, so a pull never writes them into a member's folder.
 */
const PLUGIN_FILES = new Set(['.motion-studio', '.motion-studio.json']);
const isPluginFile = (name: string) => PLUGIN_FILES.has(name.normalize('NFC').toLowerCase());
/** Files the core writes when it creates a project: put back to the server's own content. */
export const RESET_PROTECTED: ReadonlyArray<readonly [string, string]> = [
  ['CLAUDE.md', CLAUDE_MD], ['.studio/context.md', CONTEXT_MD], ['.gitattributes', GITATTRIBUTES],
];
/** Largest `.gitignore` kept; a bigger one (or a link, or not a file) is replaced by the template. */
const MAX_GITIGNORE_BYTES = 1024 * 1024;
const MAX_TEMPLATE_READ = 1024 * 1024;

const lstatOrNull = (p: string) => lstat(p).catch(() => null);

/**
 * Deletes every entry of `.git/hooks/` (a hook that is not a folder is replaced by an empty one). Only when `.git` is a
 * real folder: a `.git` link or file is never followed (the safety check refuses it). Returns how many entries went.
 */
export async function emptyHooks(dir: string): Promise<number> {
  const gitDir = await lstatOrNull(join(dir, '.git'));
  if (!gitDir?.isDirectory()) return 0;
  const hooks = join(dir, '.git', 'hooks');
  const st = await lstatOrNull(hooks);
  let removed = 0;
  if (st?.isDirectory()) {
    for (const name of await readdir(hooks)) { await rm(join(hooks, name), { recursive: true, force: true }); removed++; }
    return removed;
  }
  if (st) { await rm(hooks, { recursive: true, force: true }); removed++; }
  await mkdir(hooks);
  return removed;
}

/**
 * The project's `.gitignore` is kept (it is not a protected file: it runs nothing, and replacing it would make the next
 * commit take in what the user had ignored), with the template's lines it lacks appended (decisions log 2064). A link,
 * a non-file or one over MAX_GITIGNORE_BYTES is replaced by the template. True when the file changed.
 */
async function mergeGitignore(root: string): Promise<boolean> {
  const p = join(root, '.gitignore');
  const read = await readRegularFile(p, MAX_GITIGNORE_BYTES);
  const text = read.kind === 'file' ? read.data.toString('utf8') : '';
  const present = new Set(text.split(/\r?\n/).map((l) => l.trim()));
  const missing = GITIGNORE.split('\n').filter((l) => l !== '' && !present.has(l));
  if (read.kind === 'file' && missing.length === 0) return false;
  const sep = text === '' || text.endsWith('\n') ? '' : '\n';
  const next = read.kind === 'file' ? `${text}${sep}${missing.join('\n')}\n` : GITIGNORE;
  await rm(p, { recursive: true, force: true });
  await writeFile(p, next, { flag: 'wx' });
  return true;
}

export interface ResetResult {
  /** Protected paths removed (REMOVED_PROTECTED, and a `.studio` that was not a folder). */
  removed: number;
  /** Every protected path that changed: removed, rewritten or merged. */
  reset: number;
  /** The paths that changed, relative and POSIX. */
  paths: string[];
}

/**
 * Removes REMOVED_PROTECTED and the plugin's files, puts RESET_PROTECTED back to the templates (rewritten only when they
 * differ) and merges the `.gitignore`. Links are never followed (`rm` of the entry itself; a `.studio` that is not a folder is replaced).
 */
export async function resetProtectedFiles(dir: string): Promise<ResetResult> {
  const paths: string[] = [];
  let removed = 0;
  const studio = await lstatOrNull(join(dir, '.studio'));
  if (studio && !studio.isDirectory()) { await rm(join(dir, '.studio'), { force: true }); removed++; paths.push('.studio'); }
  for (const rel of REMOVED_PROTECTED) {
    const p = join(dir, ...rel.split('/'));
    if ((await lstatOrNull(p)) === null) continue;
    await rm(p, { recursive: true, force: true });
    removed++;
    paths.push(rel);
  }
  for (const name of await readdir(dir)) {
    if (!isPluginFile(name)) continue;
    await rm(join(dir, name), { recursive: true, force: true });
    removed++;
    paths.push(name);
  }
  await mkdir(join(dir, '.studio'), { recursive: true });
  for (const [rel, content] of RESET_PROTECTED) {
    const p = join(dir, ...rel.split('/'));
    const cur = await readRegularFile(p, MAX_TEMPLATE_READ);
    if (cur.kind === 'file' && cur.data.equals(Buffer.from(content))) continue;
    await rm(p, { recursive: true, force: true });
    await writeFile(p, content, { flag: 'wx' });
    if (!paths.includes(rel)) paths.push(rel);
  }
  if (await mergeGitignore(dir)) paths.push('.gitignore');
  return { removed, reset: paths.length, paths };
}

export interface SanitizeResult {
  /** Protected paths that changed (removed, rewritten or merged). */
  reset: number;
  /** Of those, the ones removed. */
  removed: number;
  /** Entries deleted from `.git/hooks/`. */
  hooksRemoved: number;
}

export interface SanitizeOptions {
  /**
   * The commit of the changed protected files (default `t().platform.restoreResetCommit`); null: no commit (the import
   * makes its own, with everything else it changed).
   */
  commitMessage?: string | null;
  /** How git runs for the checks (default: the system git, hardened env). */
  exec?: CommandExec;
}

const unsafe = (detail: string) => new MirrorError('unsafe', detail);

/**
 * Sanitizes a project folder that did not come from the server's own writes. `.git/hooks/` is emptied before any git
 * command; a repository that borrows objects from another (`alternates`) or fails the core's git safety check throws
 * `MirrorError('unsafe')`; the protected files are reset (`resetProtectedFiles`). When they changed and the repository
 * has a commit, they are committed alone (`Git.commitPaths`: the project's other uncommitted work stays as it was),
 * under the per-project lock. A repository with no commit yet is sanitized without a commit.
 */
export async function sanitizeProjectFolder(dir: string, git: Git, opts: SanitizeOptions = {}): Promise<SanitizeResult> {
  const exec = opts.exec ?? execCommand;
  const hooksRemoved = await emptyHooks(dir);
  for (const name of ['alternates', 'http-alternates']) {
    if ((await lstatOrNull(join(dir, '.git', 'objects', 'info', name))) !== null) throw unsafe(t().platform.importAlternates);
  }
  const reset = await resetProtectedFiles(dir);
  const problem = await inspectGitSafety(dir, exec);
  if (problem !== null) throw unsafe(problem);

  const message = opts.commitMessage === undefined ? t().platform.restoreResetCommit : opts.commitMessage;
  if (message !== null && reset.paths.length > 0 && (await hasCommit(dir, exec))) {
    // A removed path git never tracked would make `git add` fail ("did not match any files"): only tracked ones go in.
    const specs: string[] = [];
    for (const rel of reset.paths) {
      if ((await lstatOrNull(join(dir, ...rel.split('/')))) !== null || (await isTracked(dir, rel, exec))) specs.push(rel);
    }
    await git.commitPaths(dir, specs, message);
  }
  return { reset: reset.reset, removed: reset.removed, hooksRemoved };
}

async function hasCommit(dir: string, exec: CommandExec): Promise<boolean> {
  if (!(await lstatOrNull(join(dir, '.git')))?.isDirectory()) return false;
  const r = await exec('git', [...HARDENED_FLAGS, 'rev-parse', '-q', '--verify', 'HEAD^{commit}'], { cwd: dir, env: hardenedGitEnv(dir) });
  if (r.notFound) throw new Error(t().errors.gitNotFound);
  return r.code === 0 && /^[0-9a-f]{40,64}$/.test(r.stdout.trim());
}

async function isTracked(dir: string, rel: string, exec: CommandExec): Promise<boolean> {
  const r = await exec('git', [...HARDENED_FLAGS, 'ls-files', '-z', '--cached', '--', `:(literal)${rel}`], { cwd: dir, env: hardenedGitEnv(dir) });
  if (r.notFound) throw new Error(t().errors.gitNotFound);
  if (r.code !== 0) throw new Error(t().errors.gitFailed({ command: 'ls-files', detail: r.stderr.trim() }));
  return r.stdout !== '';
}
