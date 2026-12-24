import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execCommand, type CommandExec } from './exec.ts';
import { GitUnsafeError, HARDENED_FLAGS, hardenedGitEnv, inspectGitSafety } from './git-safety.ts';
import { activeIntegrityStore } from './project-integrity.ts';
import { KeyedMutex } from './keyed-mutex.ts';
import { t } from './i18n.ts';

const IDENTITY = ['-c', 'user.name=Motion Studio', '-c', 'user.email=motion-studio@localhost'];
/**
 * The agent can write inside the project: hooks, an fsmonitor command or a config/attributes driver planted in the repo
 * must never run. `-c` overrides the repo config for this call; the env drops every inherited `GIT_*`, the system and
 * global config and pins the repository (`hardenedGitEnv`). The repo's own layout, config and attributes are still checked
 * by `assertSafe` before every call (a `-c` cannot neutralise a `filter`/`diff` driver, which runs from `.gitattributes`).
 * Identity travels in `-c user.*`, so commits work without a global config.
 */
const HARDENED = HARDENED_FLAGS;

/**
 * Never versioned, whatever the project's .gitignore says: the sandbox caches, the agent's scratch folders and the
 * core's caches (`.studio/cache/`, e.g. output hashes), the people's remote MCP drafts (`.studio/drafts/`, each private to
 * its person), and the files of a plugin's synced folder (`.motion-studio/`: its private git, whose config a pull would
 * write into a member's computer; `.motion-studio.json`). They go
 * into `.git/info/exclude` (the agent cannot write `.git/`) rather than an exclude pathspec: git 2.50 makes
 * `git add -A -- . ':(exclude).cache'` exit 1 when `.cache/` is also gitignored and present.
 */
export const LOCAL_EXCLUDES = ['/.cache/', '/creatives/*/work/tmp/', '/.studio/cache/', '/.studio/rename-journal.json', '/.studio/higgsfield-pending.json', '/.studio/drafts/', '/.motion-studio/', '/.motion-studio.json'] as const;

/**
 * Appends the missing LOCAL_EXCLUDES to `<dir>/.git/info/exclude`, keeping its other lines. Skipped when `<dir>/.git`
 * is not a real folder (projects are always created with `git init`). A symlink in place of the file is replaced,
 * never followed.
 */
async function ensureLocalExcludes(dir: string): Promise<void> {
  const gitDir = join(dir, '.git');
  const info = await lstat(gitDir).catch(() => null);
  if (!info?.isDirectory()) return;
  await mkdir(join(gitDir, 'info'), { recursive: true });
  const path = join(gitDir, 'info', 'exclude');
  const current = await lstat(path).catch(() => null);
  let text = '';
  if (current?.isFile()) text = await readFile(path, 'utf8');
  else if (current) await rm(path, { recursive: true, force: true });
  const present = new Set(text.split(/\r?\n/).map((l) => l.trim()));
  const missing = LOCAL_EXCLUDES.filter((l) => !present.has(l));
  if (missing.length === 0 && current?.isFile()) return;
  await writeFile(path, `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${missing.join('\n')}${missing.length ? '\n' : ''}`);
}

/** The git subcommand, skipping `-c key=value` pairs; the rest (e.g. commit messages) is never echoed. */
function subcommand(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c') { i++; continue; }
    return args[i]!;
  }
  return '';
}

/**
 * Service API: what an automatic project may ever commit (its media must stay deletable for good). Text by extension, never
 * reported binary by git, at most 1 MB; everything else (media, unknown or missing extensions) stays out of history.
 */
const AUTOMATIC_TEXT_EXT = new Set(['json', 'jsonl', 'md', 'txt', 'html', 'css', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'yml', 'yaml', 'csv']);
const AUTOMATIC_NAMES = new Set(['.gitignore', '.gitkeep', '.gitattributes']);
const AUTOMATIC_MAX_BYTES = 1024 * 1024;
/** The longest run of encoding-alphabet characters an automatic project's text may hold (base64, base64url, hex). */
const AUTOMATIC_MAX_ENCODED_RUN = 1000;

/**
 * Whether `text` holds a run of at least 1000 base64/base64url characters (hex is a part of that alphabet), line breaks
 * ignored: a payload wrapped over lines (MIME's 76 columns) still counts as one run, while a space or a tab ends it (prose).
 * One linear scan, never a regex.
 */
export function hasLongEncodedRun(text: string): boolean {
  let run = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10 || c === 13) continue; // a line break: neither counts nor breaks (final review R4)
    const inAlphabet = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 43 || c === 47 || c === 61 || c === 95 || c === 45;
    if (!inAlphabet) { run = 0; continue; }
    if (++run >= AUTOMATIC_MAX_ENCODED_RUN) return true;
  }
  return false;
}
/**
 * Never committed in an automatic project, whatever the file: the library (`assets/`, `references/`: the client's media,
 * their metadata and their analysis transcripts). Only their deletion is.
 */
const AUTOMATIC_NEVER = /^(?:assets|references)\//;
const allowedName = (rel: string): boolean => {
  const base = rel.split('/').pop()!.toLowerCase();
  if (AUTOMATIC_NAMES.has(base)) return true;
  const dot = base.lastIndexOf('.');
  return dot > 0 && AUTOMATIC_TEXT_EXT.has(base.slice(dot + 1));
};

export class Git {
  private readonly lock = new KeyedMutex();
  private automaticOf: (dir: string) => boolean = () => false;
  private readonly listeners = new Set<(dir: string) => void>();
  constructor(private readonly exec: CommandExec = execCommand) {}

  /**
   * Service API: tells which project folders are automatic (the platform's own record, never the project's files). For
   * those, `commitAll` and `commitPaths` stage only small text files: no media can ever enter their history.
   */
  setAutomaticPolicy(isAutomatic: (dir: string) => boolean): void {
    this.automaticOf = isAutomatic;
  }

  /** What is staged: `[path, mode, blob sha, status]` from the index itself (`diff --cached --raw`), never the working tree. */
  private async stagedEntries(dir: string): Promise<Array<{ path: string; mode: string; sha: string; status: string }>> {
    const out = await this.must(dir, ['diff', '--cached', '--raw', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-abbrev']);
    const tokens = out.split('\0');
    const entries: Array<{ path: string; mode: string; sha: string; status: string }> = [];
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(tokens[i]!);
      if (!m) throw new Error(t().errors.gitFailed({ command: 'diff', detail: 'unreadable index listing' }));
      entries.push({ path: tokens[i + 1]!, mode: m[2]!, sha: m[4]!, status: m[5]! });
    }
    return entries;
  }

  /** Whether a staged blob may be committed in an automatic project: text of at most 1 MB, with no embedded media. */
  private async blobAllowed(dir: string, e: { path: string; mode: string; sha: string }): Promise<boolean> {
    if ((e.mode !== '100644' && e.mode !== '100755') || !allowedName(e.path) || AUTOMATIC_NEVER.test(e.path)) return false;
    const size = Number((await this.must(dir, ['cat-file', '-s', e.sha])).trim());
    if (!Number.isFinite(size) || size > AUTOMATIC_MAX_BYTES) return false;
    const text = await this.must(dir, ['cat-file', 'blob', e.sha]);
    return !text.includes('\0') && !/data:(?:image|video|audio)\//i.test(text) && !hasLongEncodedRun(text);
  }

  /**
   * Unstages everything of the index an automatic project may not commit; returns those paths. Decided on the staged
   * blobs themselves (the working tree may change after `add`): a deletion (`D`) is always kept; anything else must be a
   * regular file, an allowed text name, at most 1 MB, with no NUL byte and no embedded media (a `data:` URI of an
   * image, video or audio, or a base64-looking run of 1000+ characters), never under `assets/` or `references/`. `add`
   * wrote the refused blobs into `.git/objects` (and the bucket mirrors that folder): once unstaged they are unreachable,
   * and pruned at once, so no copy of the bytes stays in the repository.
   */
  private async unstageDisallowed(dir: string): Promise<Set<string>> {
    const drop = new Set<string>();
    for (const e of await this.stagedEntries(dir)) {
      if (e.status !== 'D' && !(await this.blobAllowed(dir, e))) drop.add(e.path);
    }
    await this.unstagePaths(dir, [...drop]);
    if (drop.size > 0) await this.must(dir, ['prune', '--expire=now']);
    return drop;
  }

  private async unstagePaths(dir: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    const hasHead = (await this.head(dir)) !== null;
    for (let i = 0; i < paths.length; i += 100) {
      const specs = paths.slice(i, i + 100).map((p) => `:(literal)${p}`);
      await this.must(dir, hasHead ? ['reset', '-q', '--', ...specs] : ['rm', '--cached', '-q', '-f', '--ignore-unmatch', '--', ...specs]);
    }
  }

  /**
   * Runs `fn` under the per-dir lock every git operation takes (server phase 3: a project's snapshot to the bucket reads
   * `.git/objects` before the refs, so no commit may land while it walks).
   */
  exclusive<T>(dir: string, fn: () => Promise<T>): Promise<T> {
    return this.lock.run(resolve(dir), fn);
  }

  /**
   * `listener(dir)` after every successful `init`, `commitAll`, `commitPaths` or `restorePath` (outside the lock; `dir` as
   * the caller passed it). A throwing listener never fails the operation. Returns the unsubscribe function.
   */
  onChanged(listener: (dir: string) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private async changed<T>(dir: string, op: Promise<T>): Promise<T> {
    const out = await op;
    for (const l of [...this.listeners]) {
      try { l(dir); } catch { /* a listener's failure is its own */ }
    }
    return out;
  }

  /**
   * Refuses to run git on a project that is quarantined (the integrity check found a protected file changed; persisted in
   * the config folder, cleared once the files match again) or whose layout/config/attributes carry anything the core did
   * not set. Called before every operation on an existing repo (not `init`, which creates the config). The job that
   * triggered it fails with a message naming the problem and the fix. The core keeps no trusted copy of `.git`, so it
   * never rewrites the repo itself.
   */
  private async assertSafe(dir: string): Promise<void> {
    await activeIntegrityStore().assertUsable(dir);
    const problem = await inspectGitSafety(dir, this.exec);
    if (problem !== null) throw new GitUnsafeError(problem, problem);
  }

  init(dir: string): Promise<void> {
    return this.changed(dir, (async () => {
      // No pinned GIT_DIR here: init creates the repository in its cwd (inherited GIT_* are still dropped).
      await this.must(dir, ['init', '-q', '-b', 'main'], hardenedGitEnv());
      await ensureLocalExcludes(dir);
    })());
  }

  /**
   * Commits every change of the project (`git add -A`). Null when nothing changed, unless `headWhenClean`: a version
   * commit asks for it, because another creative's concurrent commit (a variant sister, or any creative at
   * maxConcurrentJobs 2) may already have committed this turn's files; the tree then equals HEAD, so HEAD holds the
   * version exactly and a restore of it is right (decisions log 868).
   */
  commitAll(dir: string, message: string, opts: { headWhenClean?: boolean; author?: { name: string; email: string } } = {}): Promise<string | null> {
    return this.changed(dir, this.lock.run(resolve(dir), async () => {
      await this.assertSafe(dir);
      await ensureLocalExcludes(dir);
      await this.must(dir, ['add', '-A']);
      if (this.automaticOf(dir)) await this.unstageDisallowed(dir);
      if (await this.nothingStaged(dir, [])) return opts.headWhenClean ? this.head(dir) : null;
      // Server phase 7: a push from a person's Claude Code is committed as theirs (author and committer).
      const identity = opts.author ? ['-c', `user.name=${opts.author.name}`, '-c', `user.email=${opts.author.email}`] : IDENTITY;
      await this.must(dir, [...identity, 'commit', '-q', '-m', message]);
      return (await this.must(dir, ['rev-parse', 'HEAD'])).trim();
    }));
  }

  /**
   * Commits only `relPaths` (relative to `dir`, literal pathspecs), whatever else is changed or staged in the tree: used
   * for the creative's own metadata while an agent may be writing elsewhere (its half-written sources are never
   * committed). Returns the sha, or null when those paths have no change (with `headWhenClean`, HEAD instead: those paths
   * then match HEAD exactly, see `commitAll`).
   */
  commitPaths(dir: string, relPaths: string[], message: string, opts: { headWhenClean?: boolean } = {}): Promise<string | null> {
    return this.changed(dir, this.lock.run(resolve(dir), async () => {
      if (relPaths.length === 0) return null;
      await this.assertSafe(dir);
      await ensureLocalExcludes(dir);
      if (this.automaticOf(dir)) return this.commitPathsAutomatic(dir, relPaths, message, opts);
      const specs = relPaths.map((p) => `:(literal)${p}`);
      await this.must(dir, ['add', '--', ...specs]);
      if (await this.nothingStaged(dir, specs)) return opts.headWhenClean ? this.head(dir) : null;
      await this.must(dir, [...IDENTITY, 'commit', '-q', '--only', '-m', message, '--', ...specs]);
      return (await this.must(dir, ['rev-parse', 'HEAD'])).trim();
    }));
  }

  /**
   * `commitPaths` of an automatic project (under the lock): each path is added on its own (one that is ignored or missing is
   * skipped, never failing the rest), the whole index is vetted, and what is staged is committed (nothing else is ever
   * staged: every git operation runs under this lock).
   */
  private async commitPathsAutomatic(dir: string, relPaths: string[], message: string, opts: { headWhenClean?: boolean }): Promise<string | null> {
    for (const rel of relPaths) {
      const st = await lstat(join(dir, rel)).catch(() => null);
      if (st?.isFile() && !allowedName(rel)) continue; // refused by name: never added
      // The refusal is matched on git's English text: the C locale keeps it English whatever the server's language (M2).
      const r = await this.exec('git', [...HARDENED, 'add', '--', `:(literal)${rel}`], { cwd: dir, env: { ...hardenedGitEnv(dir), LC_ALL: 'C', LANG: 'C' } });
      if (r.notFound) throw new Error(t().errors.gitNotFound);
      // Only a path git itself refuses as ignored (or that is nowhere) is skipped; any other failure (index.lock...) surfaces.
      if (r.code !== 0 && !/ignored by one of your \.gitignore|did not match any files/.test(r.stderr)) {
        throw new Error(t().errors.gitFailed({ command: 'add', detail: r.stderr.trim() }));
      }
    }
    // Leftovers of an earlier failed operation, outside the requested paths, are unstaged: they are not this commit's.
    const inScope = (p: string) => relPaths.some((r) => p === r || p.startsWith(`${r.replace(/\/+$/, '')}/`));
    await this.unstagePaths(dir, (await this.stagedEntries(dir)).map((e) => e.path).filter((p) => !inScope(p)));
    await this.unstageDisallowed(dir);
    if (await this.nothingStaged(dir, [])) return opts.headWhenClean ? this.head(dir) : null;
    // The index is committed as vetted (`--only` would take the working tree's content again, after the check).
    await this.must(dir, [...IDENTITY, 'commit', '-q', '-m', message]);
    return (await this.must(dir, ['rev-parse', 'HEAD'])).trim();
  }

  /**
   * Service API (true deletion): the id the repository gives the bytes of `absFile` as a blob (`hash-object`, no filters,
   * nothing written), so a purge can look for those bytes in the repository after the file is gone.
   */
  blobIdOf(dir: string, absFile: string): Promise<string> {
    return this.lock.run(resolve(dir), async () => {
      await this.assertSafe(dir);
      return (await this.must(dir, ['hash-object', '--no-filters', '--', absFile])).trim();
    });
  }

  /**
   * Service API (true deletion): where the blob `oid` still is in the repository. `history`: the index or any commit reachable
   * from a ref or a reflog has it (only a history rewrite could take it out: the purge fails loudly). Otherwise an
   * unreachable copy (a file staged and then unstaged by the automatic policy) is pruned, loose or packed; `gone` when the
   * repository no longer holds the bytes at all, `stuck` when they could not be removed.
   */
  dropBlob(dir: string, oid: string): Promise<'gone' | 'history' | 'stuck'> {
    return this.lock.run(resolve(dir), async () => {
      if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(oid)) throw new Error(`not a git object id: ${oid}`);
      await this.assertSafe(dir);
      const present = async () => (await this.exec('git', [...HARDENED, 'cat-file', '-e', `${oid}^{blob}`], { cwd: dir, env: hardenedGitEnv(dir) })).code === 0;
      if (!(await present())) return 'gone';
      const staged = (await this.must(dir, ['ls-files', '-s', '-z'])).split('\0').some((l) => l.split(/\s+/)[1] === oid);
      const hasRefs = (await this.must(dir, ['for-each-ref', '--count=1', '--format=x'])).trim() !== '' || (await this.head(dir)) !== null;
      const reachable = hasRefs && (await this.must(dir, ['rev-list', '--objects', '--all', '--reflog'])).split('\n').some((l) => l.slice(0, oid.length) === oid);
      if (staged || reachable) return 'history';
      await this.must(dir, ['prune', '--expire=now']);
      if (!(await present())) return 'gone';
      // Packed: a full repack leaves unreachable objects out of the new pack, then the old packs go.
      await this.must(dir, ['repack', '-a', '-d', '-q']);
      await this.must(dir, ['prune', '--expire=now']);
      return (await present()) ? 'stuck' : 'gone';
    });
  }

  /** Service API (true deletion): removes every unreachable object of the repository now (`prune --expire=now`). */
  pruneUnreachable(dir: string): Promise<void> {
    return this.lock.run(resolve(dir), async () => {
      await this.assertSafe(dir);
      await this.must(dir, ['prune', '--expire=now']);
    });
  }

  /** The project's HEAD commit (null in a repository without commits), after the same safety checks as every call. */
  headOf(dir: string): Promise<string | null> {
    return this.lock.run(resolve(dir), async () => {
      await this.assertSafe(dir);
      return this.head(dir);
    });
  }

  /**
   * Server phase 7 (a push that failed half-way): brings `relPaths` (files, relative to `dir`) back to `commit`, index and
   * work tree, as `git checkout <commit> -- <paths>`; paths `commit` does not have are unstaged and removed. Literal
   * pathspecs, in chunks.
   */
  restoreFiles(dir: string, commit: string, relPaths: string[]): Promise<void> {
    return this.changed(dir, this.lock.run(resolve(dir), async () => {
      if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(t().errors.commitNotFound({ commit }));
      await this.assertSafe(dir);
      const paths = [...new Set(relPaths)];
      const spec = (ps: string[]) => ps.map((p) => `:(literal)${p}`);
      const present = new Set<string>();
      for (let i = 0; i < paths.length; i += 200) {
        const out = await this.must(dir, ['ls-tree', '-r', '-z', '--name-only', commit, '--', ...spec(paths.slice(i, i + 200))]);
        for (const p of out.split('\0')) if (p) present.add(p);
      }
      const there = paths.filter((p) => present.has(p));
      for (let i = 0; i < there.length; i += 200) {
        await this.must(dir, ['restore', `--source=${commit}`, '--staged', '--worktree', '--', ...spec(there.slice(i, i + 200))]);
      }
      const gone = paths.filter((p) => !present.has(p));
      for (let i = 0; i < gone.length; i += 200) {
        await this.must(dir, ['rm', '-q', '--cached', '--ignore-unmatch', '--', ...spec(gone.slice(i, i + 200))]);
      }
      for (const p of gone) await rm(join(dir, ...p.split('/')), { force: true });
    }));
  }

  /**
   * Server phase 7 (a push that failed half-way): moves the branch back to `to` (index too, work tree untouched: `git reset
   * <to>`) only while HEAD is still `expected`, under the lock every git call takes. Returns whether it did.
   */
  resetIfHead(dir: string, expected: string, to: string): Promise<boolean> {
    return this.changed(dir, this.lock.run(resolve(dir), async () => {
      if (!/^[0-9a-f]{40}$/.test(to)) throw new Error(t().errors.commitNotFound({ commit: to }));
      await this.assertSafe(dir);
      if ((await this.head(dir)) !== expected) return false;
      await this.must(dir, ['reset', '-q', to]);
      return true;
    }));
  }

  /**
   * Brings relPath back to `commit` and deletes the untracked, non-ignored files below it (ignored ones such as
   * node_modules/ or .venv/ survive). Returns how many entries were deleted (an untracked folder counts as one).
   */
  restorePath(dir: string, commit: string, relPath: string): Promise<number> {
    return this.changed(dir, this.lock.run(resolve(dir), async () => {
      if (!/^[0-9a-f]{7,40}$/.test(commit)) throw new Error(t().errors.commitNotFound({ commit }));
      await this.assertSafe(dir);
      const check = await this.exec('git', [...HARDENED, 'cat-file', '-e', `${commit}^{commit}`], { cwd: dir, env: hardenedGitEnv(dir) });
      if (check.notFound) throw new Error(t().errors.gitNotFound);
      if (check.code !== 0) throw new Error(t().errors.commitNotFound({ commit }));
      const spec = `:(literal)${relPath}`;
      await this.must(dir, ['restore', `--source=${commit}`, '--staged', '--worktree', '--', spec]);
      const pending = (await this.must(dir, ['clean', '-n', '-d', '--', spec])).split('\n').filter((l) => l.trim() !== '').length;
      if (pending > 0) await this.must(dir, ['clean', '-f', '-d', '--', spec]);
      return pending;
    }));
  }

  /**
   * Whether the index equals HEAD (below `specs` when given). Decided on what is staged, never on `status`: another
   * creative's agent may create or change a file between the `add` and this check, and an untracked or unstaged file
   * would make `git commit` fail with nothing staged (decisions log 871). Index = HEAD is also exactly when HEAD holds
   * the version (`headWhenClean`). In a repository without commits everything added is staged (exit 1).
   */
  private async nothingStaged(dir: string, specs: string[]): Promise<boolean> {
    const r = await this.exec('git', [...HARDENED, 'diff', '--cached', '--quiet', '--no-ext-diff', '--no-textconv', ...(specs.length ? ['--', ...specs] : [])], { cwd: dir, env: hardenedGitEnv(dir) });
    if (r.notFound) throw new Error(t().errors.gitNotFound);
    if (r.code === 0) return true;
    if (r.code === 1) return false;
    throw new Error(t().errors.gitFailed({ command: 'diff', detail: r.stderr.trim() }));
  }

  /** HEAD's sha, or null in a repository without commits. */
  private async head(dir: string): Promise<string | null> {
    const r = await this.exec('git', [...HARDENED, 'rev-parse', '-q', '--verify', 'HEAD^{commit}'], { cwd: dir, env: hardenedGitEnv(dir) });
    if (r.notFound) throw new Error(t().errors.gitNotFound);
    return r.code === 0 && /^[0-9a-f]{40}$/.test(r.stdout.trim()) ? r.stdout.trim() : null;
  }

  private async must(cwd: string, args: string[], env: NodeJS.ProcessEnv = hardenedGitEnv(cwd)): Promise<string> {
    const r = await this.exec('git', [...HARDENED, ...args], { cwd, env });
    if (r.notFound) throw new Error(t().errors.gitNotFound);
    if (r.code !== 0) throw new Error(t().errors.gitFailed({ command: subcommand(args), detail: r.stderr.trim() }));
    return r.stdout;
  }
}
