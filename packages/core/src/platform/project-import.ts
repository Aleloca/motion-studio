import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ImportResult } from '@motion-studio/shared';
import { projectFileSchema } from '@motion-studio/shared';
import { noteCoreChange } from '../core-changes.ts';
import { execCommand, type CommandExec } from '../exec.ts';
import type { Git } from '../git.ts';
import { HARDENED_FLAGS, hardenedGitEnv, inspectGitSafety } from '../git-safety.ts';
import { t } from '../i18n.ts';
import { writeJsonFileAtomic } from '../json-file.ts';
import { readRegularFile } from '../safe-read.ts';
import { snapshotProtected, type IntegrityStore } from '../project-integrity.ts';
import { CLAUDE_MD, CONTEXT_MD, GITATTRIBUTES, GITIGNORE } from '../project-template.ts';
import { CodedError, SLUG_RE, slugify } from '../workspace-store.ts';
import type { AuditLog } from './audit.ts';
import { projectExclude } from './storage/folder-mirror.ts';
import type { StorageService } from './storage/storage-service.ts';
import { extractZip, readZipDirectory, ZipRefusal, type ZipCheckLimits } from './zip-reader.ts';

/**
 * Server phase 3: a project made with the local app (a folder with `project.json` and its own `.git`) comes to the server
 * as a zip. Everything happens in a staging folder of `<dataDir>/tmp/imports/` (same disk as the workspaces), which is
 * always removed: a refusal leaves `projects/` as it was. The repository is never trusted: its hooks are deleted before
 * any git command, git only runs hardened (`HARDENED_FLAGS`, `hardenedGitEnv`), and the safety check must pass. Local keys
 * never come along: the local app kept them in the keychain or its config folder, never in the project (spec §18).
 */

const GB = 1024 ** 3;
export const IMPORT_LIMITS: ZipCheckLimits = { maxBytes: 2 * GB, maxEntries: 200_000 };
/** Copies tried before giving up (`<slug>-2` … `<slug>-1000`). */
const MAX_SUFFIX = 1000;
/** What a zip made on a Mac carries beside the folder: never part of the project. */
const ARCHIVER_LEFTOVERS = new Set(['__MACOSX', '.DS_Store']);
/** Largest `project.json` read (a real one is a few KiB); a bigger one is refused as not a project, never read. */
export const MAX_PROJECT_JSON_BYTES = 1024 * 1024;
/** Largest zip `.gitignore` kept; a bigger one (or a link, or not a file) is replaced by the template. */
const MAX_GITIGNORE_BYTES = 1024 * 1024;

export interface ImportDeps {
  dataDir: string;
  /** The cores' hardened Git: the import's commit goes through it (its lock, its safety check). */
  git: Git;
  /** The platform's integrity store (`WorkspaceHost.integrity`): the imported files become the project's last good state. */
  integrity: IntegrityStore;
  /** The bucket mirror: asked whether a slug is taken there, and given the new project at once. Absent: storage off. */
  storage?: Pick<StorageService, 'syncUnitNow' | 'remoteProjectExists'> | null;
  audit: AuditLog;
  /** How git runs for the read-only checks (default: the system git, hardened env). */
  exec?: CommandExec;
  limits?: ZipCheckLimits;
}

export interface ImportActor { userId: string; label: string; ip?: string | null }

export interface ImportInput {
  /** The uploaded zip (the caller removes it). */
  filePath: string;
  /** The uploaded file's name, for the audit only. */
  originalName: string;
  /** Bytes received. */
  bytes: number;
}

const notAProject = () => new CodedError(422, t().platform.importNotAProject, 'import-not-a-project');
const unsafeGit = (detail: string) => new CodedError(422, t().platform.importUnsafeGit({ detail }), 'import-unsafe-git');

/** The zip reader's refusals as the codebase upload words them (same codes), the size as the import's own. */
function zipError(e: unknown, limits: ZipCheckLimits): CodedError {
  if (!(e instanceof ZipRefusal)) return new CodedError(400, t().platform.codebaseZipInvalid, 'codebase-zip-invalid');
  switch (e.kind) {
    case 'unsafe': return new CodedError(400, t().platform.codebaseZipUnsafe({ entry: e.entry.slice(0, 200) }), 'codebase-zip-unsafe');
    case 'encrypted': return new CodedError(400, t().platform.codebaseZipEncrypted({ entry: e.entry.slice(0, 200) }), 'codebase-zip-encrypted');
    case 'too-large': return new CodedError(413, t().platform.importTooLarge, 'import-too-large');
    case 'too-many': return new CodedError(400, t().platform.codebaseTooManyEntries({ max: limits.maxEntries }), 'codebase-too-many-entries');
    default: return new CodedError(400, t().platform.codebaseZipInvalid, 'codebase-zip-invalid');
  }
}

const lstatOrNull = (p: string) => lstat(p).catch(() => null);
const isExists = (e: unknown) => { const c = (e as NodeJS.ErrnoException).code; return c === 'EEXIST' || c === 'ENOTEMPTY'; };

/** The project folder in the extracted zip: its root, or its one top-level folder (a Mac's `__MACOSX` aside). */
async function findRoot(stage: string): Promise<{ root: string; folderName: string | null }> {
  if ((await lstatOrNull(join(stage, 'project.json'))) !== null) return { root: stage, folderName: null };
  const top = (await readdir(stage, { withFileTypes: true })).filter((e) => !ARCHIVER_LEFTOVERS.has(e.name));
  if (top.length !== 1 || !top[0]!.isDirectory()) throw notAProject();
  return { root: join(stage, top[0]!.name), folderName: top[0]!.name };
}

/**
 * `project.json` (a regular file of at most MAX_PROJECT_JSON_BYTES that validates: a bigger one is never read, so a
 * member cannot make the server parse gigabytes) and a real `.git` folder; returns the file's raw object.
 */
async function readProject(root: string): Promise<{ raw: Record<string, unknown>; name: string; linked: number }> {
  const file = await lstatOrNull(join(root, 'project.json'));
  const git = await lstatOrNull(join(root, '.git'));
  if (!file?.isFile() || !git?.isDirectory() || file.size > MAX_PROJECT_JSON_BYTES) throw notAProject();
  const read = await readRegularFile(join(root, 'project.json'), MAX_PROJECT_JSON_BYTES);
  if (read.kind !== 'file') throw notAProject();
  let raw: unknown;
  try { raw = JSON.parse(read.data.toString('utf8')); } catch { throw notAProject(); }
  const parsed = projectFileSchema.safeParse(raw);
  if (!parsed.success || typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw notAProject();
  return { raw: raw as Record<string, unknown>, name: parsed.data.name, linked: parsed.data.linkedCodebases.length };
}

/**
 * The repository, before anything else of it runs: every hook deleted first (no git command has run yet), no objects
 * borrowed from another repository (alternates would read another project's objects on this server), the core's git
 * safety check, and a HEAD git can read.
 */
async function checkRepository(root: string, exec: CommandExec): Promise<void> {
  const hooks = join(root, '.git', 'hooks');
  const st = await lstatOrNull(hooks);
  if (st?.isDirectory()) {
    for (const name of await readdir(hooks)) await rm(join(hooks, name), { recursive: true, force: true });
  } else if (st) await rm(hooks, { recursive: true, force: true });
  for (const name of ['alternates', 'http-alternates']) {
    if ((await lstatOrNull(join(root, '.git', 'objects', 'info', name))) !== null) throw unsafeGit(t().platform.importAlternates);
  }
  const problem = await inspectGitSafety(root, exec);
  if (problem !== null) throw unsafeGit(problem);
  const head = await exec('git', [...HARDENED_FLAGS, 'rev-parse', '-q', '--verify', 'HEAD^{commit}'], { cwd: root, env: hardenedGitEnv(root) });
  if (head.notFound) throw new Error(t().errors.gitNotFound);
  if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(head.stdout.trim())) throw new CodedError(422, t().platform.importRepoBroken, 'import-not-a-project');
}

/** Deletes what the bucket mirror never keeps (caches, dependencies, git lock files): rebuildable, and not the server's. */
async function dropCaches(root: string): Promise<void> {
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const full = join(dir, e.name);
      if (projectExclude(r, e.isDirectory())) { await rm(full, { recursive: true, force: true }); continue; }
      if (e.isDirectory()) await walk(full, r);
    }
  };
  await walk(root, '');
}

/** The agent's own configuration a project may carry: never trusted from a zip, removed. */
const REMOVED_PROTECTED = ['.claude', '.mcp.json', 'CLAUDE.local.md', '.studio/permissions.json'];
/** Files the core writes when it creates a project: put back to the server's own content. */
const RESET_PROTECTED: Array<[string, string]> = [
  ['CLAUDE.md', CLAUDE_MD], ['.studio/context.md', CONTEXT_MD], ['.gitattributes', GITATTRIBUTES],
];

/**
 * The zip's `.gitignore` is kept (it is not a protected file: it runs nothing, and replacing it would make the import's
 * commit take in what the user had ignored), with the template's lines it lacks appended (decisions log 2064). A link,
 * a non-file or one over MAX_GITIGNORE_BYTES is replaced by the template.
 */
async function mergeGitignore(root: string): Promise<void> {
  const p = join(root, '.gitignore');
  const read = await readRegularFile(p, MAX_GITIGNORE_BYTES);
  const text = read.kind === 'file' ? read.data.toString('utf8') : '';
  const present = new Set(text.split(/\r?\n/).map((l) => l.trim()));
  const missing = GITIGNORE.split('\n').filter((l) => l !== '' && !present.has(l));
  if (read.kind === 'file' && missing.length === 0) return;
  const sep = text === '' || text.endsWith('\n') ? '' : '\n';
  const next = read.kind === 'file' ? `${text}${sep}${missing.join('\n')}\n` : GITIGNORE;
  await rm(p, { recursive: true, force: true });
  await writeFile(p, next, { flag: 'wx' });
}

/**
 * The files that configure the agent or git outside the sandbox (project-integrity.ts) come from the server, never from
 * the zip: Claude Code would load a project's `.claude/settings*.json` (hooks, helpers, env), `.mcp.json` and the
 * `CLAUDE.md` imports in its own process. Removed, or reset to the core's templates; links are never followed (`rm` of
 * the entry itself, and a `.studio` that is not a folder is replaced). The `.gitignore` is merged instead
 * (`mergeGitignore`). Returns how many protected paths were removed.
 */
async function resetProtected(root: string): Promise<number> {
  let removed = 0;
  const studio = await lstatOrNull(join(root, '.studio'));
  if (studio && !studio.isDirectory()) { await rm(join(root, '.studio'), { force: true }); removed++; }
  for (const rel of REMOVED_PROTECTED) {
    const p = join(root, ...rel.split('/'));
    if ((await lstatOrNull(p)) === null) continue;
    await rm(p, { recursive: true, force: true });
    removed++;
  }
  await mkdir(join(root, '.studio'), { recursive: true });
  for (const [rel, content] of RESET_PROTECTED) {
    const p = join(root, ...rel.split('/'));
    await rm(p, { recursive: true, force: true });
    await writeFile(p, content, { flag: 'wx' });
  }
  await mergeGitignore(root);
  return removed;
}

/**
 * Takes the first free slug `<base>`, `<base>-2`, … by creating its folder (atomic: a concurrent create or import gets
 * EEXIST and moves on). A slug whose project the bucket holds is free on this disk only: it is released and skipped.
 */
async function reserveSlug(projectsDir: string, base: string, ws: string, deps: ImportDeps): Promise<{ slug: string; n: number; dir: string }> {
  for (let n = 1; n <= MAX_SUFFIX; n++) {
    const slug = n === 1 ? base : `${base}-${n}`;
    const dir = join(projectsDir, slug);
    try { await mkdir(dir); } catch (e) { if (isExists(e)) continue; throw e; }
    if ((await deps.storage?.remoteProjectExists(ws, slug)) === true) {
      await rmdir(dir).catch(() => {});
      continue;
    }
    return { slug, n, dir };
  }
  throw new CodedError(409, t().platform.importNoFreeName, 'import-no-free-slug');
}

/**
 * Imports the zip `input.filePath` into workspace `ws` (its folder must exist: the workspace's core was built). See the
 * module comment; refusals are CodedErrors (400/413/422) with a localized message, and leave `projects/` unchanged.
 */
export async function importProject(deps: ImportDeps, ws: string, input: ImportInput, actor: ImportActor): Promise<ImportResult> {
  const limits = deps.limits ?? IMPORT_LIMITS;
  const exec = deps.exec ?? execCommand;
  const imports = join(deps.dataDir, 'tmp', 'imports');
  const projectsDir = join(deps.dataDir, 'workspaces', ws, 'projects');
  await mkdir(imports, { recursive: true });
  const stage = join(imports, `.stage-${randomBytes(8).toString('hex')}`);
  let reserved: string | null = null;
  try {
    await mkdir(stage);
    try {
      const d = await readZipDirectory(input.filePath, limits);
      await extractZip(input.filePath, d, stage, limits.maxBytes, new AbortController().signal);
    } catch (e) { throw zipError(e, limits); }

    const { root, folderName } = await findRoot(stage);
    if (folderName === null) for (const name of ARCHIVER_LEFTOVERS) await rm(join(root, name), { recursive: true, force: true });
    const project = await readProject(root);
    await checkRepository(root, exec);
    await dropCaches(root);
    const protectedRemoved = await resetProtected(root);

    const base = slugify(folderName ?? project.name);
    if (!SLUG_RE.test(base)) throw notAProject();
    await mkdir(projectsDir, { recursive: true });
    const { slug, n, dir } = await reserveSlug(projectsDir, base, ws, deps);
    reserved = dir;
    const renamed = n > 1;
    const name = renamed ? `${project.name} (${n})` : project.name;
    if (renamed || project.linked > 0) {
      const next = projectFileSchema.safeParse({ ...project.raw, name, linkedCodebases: [], updatedAt: new Date().toISOString() });
      if (!next.success) throw notAProject();
      await writeJsonFileAtomic(join(root, 'project.json'), { ...project.raw, name, linkedCodebases: [], updatedAt: next.data.updatedAt });
    }
    // One commit for everything the import changed (the protected files reset, the codebases cleared, the name); none
    // when the project already matched.
    await deps.git.commitAll(root, t().platform.importCommit);

    // Onto the empty folder reserved above (a rename replaces an empty folder): same disk, one step.
    await rename(root, dir);
    reserved = null;
    await noteCoreChange(projectsDir);
    await noteCoreChange(dir);
    await deps.integrity.setLastGood(dir, await snapshotProtected(dir));
    let stored = false;
    try { stored = (await deps.storage?.syncUnitNow(dir)) ?? false; } catch { stored = false; }
    deps.audit.append({
      actorType: 'user', actorId: actor.userId, actorLabel: actor.label, ip: actor.ip ?? null, workspaceId: ws,
      action: 'project.imported', target: slug,
      details: { originalName: input.originalName, renamed, droppedCodebases: project.linked, resetProtected: protectedRemoved, bytes: input.bytes },
    });
    return { slug, name, renamed, droppedCodebases: project.linked, stored };
  } finally {
    if (reserved !== null) await rmdir(reserved).catch(() => {});
    await rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}
