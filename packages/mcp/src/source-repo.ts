import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ApiError, SIGNED_OUT_MESSAGE } from './client.ts';

/**
 * A server project's files, kept in a private git repository inside the folder (`.motion-studio/git`, work tree = the
 * folder; ported from Prototyper's SourceRepo). It never touches the user's own `.git`: no branches, index or commits of
 * theirs are changed.
 *
 * `refs/motion-studio/base` is the server commit the local files were last in sync with (after a clone, a pull or a push).
 * A push sends a commit on top of it to `refs/incoming/<uuid>`; the server turns it into versions (`sync`).
 */

export const GIT_DIR = join('.motion-studio', 'git');
export const BASE = 'refs/motion-studio/base';
export const CONFLICTS_FILE = join('.motion-studio', 'conflicts.json');
/** Where `fetch` leaves the server's `HEAD`. */
const REMOTE = 'refs/motion-studio/remote';

/** Never part of a push, whatever .gitignore says: dependencies, caches, secrets, the plugin's own files. */
export const EXCLUDES = [
  'node_modules/',
  '.astro/',
  '.cache/',
  '.parcel-cache/',
  '.turbo/',
  '.env',
  '.env.*',
  '!.env.example',
  '*.pem',
  '*.key',
  '*.p12',
  'id_rsa*',
  '.npmrc',
  '.DS_Store',
  '/.motion-studio/',
  '/.motion-studio.json',
  '/.studio/cache/',
  '/.cache/',
  '/creatives/*/work/tmp/',
];

export class GitMissingError extends Error {}

/** A conflicting file of the last pull, with the sha256 of what the pull wrote there (null: it left no file). */
interface ConflictRecord {
  path: string;
  written: string | null;
}

export interface Remote {
  url: string;
  token: string;
}

export interface Author {
  name: string;
  email: string;
}

/** What git says when the server refused the token (revoked, expired, 2FA off): never a prompt, always «sign in again». */
const AUTH_FAILED = /\b401\b|authentication failed|could not read username|terminal prompts disabled|unauthorized/i;

/**
 * Each creative's latest version number (0: none yet), from the `creatives/<c>/versions.json` files of the folder (the
 * server keeps them in git, so they are what the base says).
 */
export async function localLatestVersions(root: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const entries = await readdir(join(root, 'creatives'), { withFileTypes: true }).catch(() => []);
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!e.isDirectory()) continue;
    const raw = await readFile(join(root, 'creatives', e.name, 'versions.json'), 'utf8').catch(() => undefined);
    if (raw === undefined) continue;
    let latest = 0;
    try {
      const versions = (JSON.parse(raw) as { versions?: Array<{ n?: unknown }> }).versions ?? [];
      for (const v of versions) if (typeof v.n === 'number' && v.n > latest) latest = v.n;
    } catch {
      /* unreadable: no version known */
    }
    out.set(e.name, latest);
  }
  return out;
}

const exists = (p: string) => stat(p).then(() => true, () => false);

export class SourceRepo {
  private constructor(readonly root: string) {}

  /** Open (or create) the private repository of a project folder. */
  static async open(root: string): Promise<SourceRepo> {
    const repo = new SourceRepo(root);
    await repo.git(['--version']).catch(() => {
      throw new GitMissingError('git is not installed on this computer: Motion Studio needs it to keep this folder in sync with the server.');
    });
    if (!(await exists(join(root, GIT_DIR, 'HEAD')))) {
      await mkdir(join(root, '.motion-studio'), { recursive: true });
      // Keep everything in .motion-studio/ out of the user's own git.
      await writeFile(join(root, '.motion-studio', '.gitignore'), '*\n');
      await repo.git(['init', '--quiet', '--initial-branch=main']);
    }
    await mkdir(join(root, GIT_DIR, 'info'), { recursive: true });
    await writeFile(join(root, GIT_DIR, 'info', 'exclude'), EXCLUDES.join('\n') + '\n');
    return repo;
  }

  async git(args: string[], opts: { remote?: Remote; author?: Author; input?: string; okExit?: number[] } = {}): Promise<string> {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_DIR: join(this.root, GIT_DIR),
      GIT_WORK_TREE: this.root,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
    };
    // No program may ask for a password either (an editor's askpass helper would open a prompt).
    delete env.GIT_ASKPASS;
    delete env.SSH_ASKPASS;
    if (opts.remote) {
      // The token goes through the environment, never the command line, a URL or a config file.
      env.GIT_CONFIG_COUNT = '3';
      env.GIT_CONFIG_KEY_0 = 'http.extraHeader';
      env.GIT_CONFIG_VALUE_0 = `Authorization: Bearer ${opts.remote.token}`;
      env.GIT_CONFIG_KEY_1 = 'credential.helper';
      env.GIT_CONFIG_VALUE_1 = '';
      env.GIT_CONFIG_KEY_2 = 'core.askPass';
      env.GIT_CONFIG_VALUE_2 = '';
    }
    if (opts.author) {
      env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = opts.author.name || opts.author.email || 'Motion Studio';
      env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = opts.author.email || 'motion-studio@localhost';
    }
    return new Promise((resolve, reject) => {
      const child = execFile('git', args, { cwd: this.root, env, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        const code = (err as { code?: unknown } | null)?.code;
        if (err && typeof code === 'number' && opts.okExit?.includes(code)) return resolve(stdout);
        if (!err) return resolve(stdout);
        const text = (stderr || err.message).trim();
        if (opts.remote && AUTH_FAILED.test(text)) return reject(new ApiError(401, SIGNED_OUT_MESSAGE, 'plugin-signed-out'));
        const e = new Error(`git ${args[0]}: ${text}`) as Error & { code?: unknown };
        e.code = code;
        reject(e);
      });
      child.stdin?.end(opts.input ?? '');
    });
  }

  private async ref(name: string): Promise<string | undefined> {
    const out = await this.git(['rev-parse', '--verify', '--quiet', `${name}^{commit}`]).catch(() => '');
    return out.trim() || undefined;
  }

  base(): Promise<string | undefined> {
    return this.ref(BASE);
  }

  async setBase(sha: string): Promise<void> {
    await this.git(['update-ref', BASE, sha]);
  }

  /** The commit the server's `HEAD` is at (undefined: an empty repository). */
  async remoteHead(remote: Remote): Promise<string | undefined> {
    const out = await this.git(['ls-remote', remote.url, 'HEAD'], { remote });
    return out.split(/\s/)[0] || undefined;
  }

  /** Fetches the server's `HEAD`; returns the commit fetched. */
  async fetch(remote: Remote): Promise<string> {
    await this.git(['fetch', '--quiet', '--no-tags', remote.url, `+HEAD:${REMOTE}`], { remote });
    const sha = await this.ref(REMOTE);
    if (!sha) throw new Error('git fetch gave no commit');
    return sha;
  }

  /** Whether the commit's objects are here. */
  async has(sha: string): Promise<boolean> {
    return (await this.ref(sha)) !== undefined;
  }

  /**
   * The current files as git sees them (.gitignore and the excludes apply) in the private index, plus each creative's
   * draft compositions (`creatives/<c>/outputs/v<latest+1>/compositions/`, force-added: `outputs/` is gitignored); nothing
   * else under `outputs/`. Returns the tree.
   */
  private async stage(): Promise<string> {
    await this.git(['read-tree', '--empty']);
    await this.git(['add', '--all', '--', '.']);
    const latest = await localLatestVersions(this.root);
    // A creative folder with no versions.json here (made in the app, not yet in the server's git) has no version yet.
    const dirs = await readdir(join(this.root, 'creatives'), { withFileTypes: true }).catch(() => []);
    for (const c of new Set([...latest.keys(), ...dirs.filter((d) => d.isDirectory()).map((d) => d.name)])) {
      const draft = `creatives/${c}/outputs/v${(latest.get(c) ?? 0) + 1}/compositions`;
      if (!(await exists(join(this.root, draft)))) continue;
      await this.git(['add', '--force', '--all', '--', draft]);
      // The force-add ignores every rule: what EXCLUDES leaves out (.DS_Store, keys, …) goes again.
      const excluded = (await this.git(['ls-files', '--cached', '--ignored', '-z', `--exclude-from=${join(this.root, GIT_DIR, 'info', 'exclude')}`, '--', draft]))
        .split('\0').filter(Boolean);
      if (excluded.length) await this.git(['rm', '--cached', '--quiet', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: excluded.map((f) => `:(literal)${f}`).join('\0') });
    }
    return (await this.git(['write-tree'])).trim();
  }

  /** Commit the current files (see `stage`) on top of `parent`. Returns the parent itself when nothing changed. */
  async snapshot(message: string, author: Author, parent: string | undefined): Promise<string> {
    const tree = await this.stage();
    if (parent && (await this.git(['rev-parse', `${parent}^{tree}`])).trim() === tree) return parent;
    return (await this.git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-F', '-'], { author, input: message })).trim();
  }

  /** The files changed since the base (`M path`, `A path`, `D path`), as a push would send them. */
  async changes(): Promise<string[]> {
    const base = await this.base();
    const tree = await this.stage();
    if (!base) return [];
    const out = await this.git(['diff-tree', '-r', '--no-renames', '--name-status', '-z', base, tree]);
    const parts = out.split('\0').filter(Boolean);
    const lines: string[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) lines.push(`${parts[i]} ${parts[i + 1]}`);
    return lines;
  }

  /** Pushes `sha` to a new `refs/incoming/<uuid>` of the server (the only refs it accepts); returns that ref. */
  async pushIncoming(remote: Remote, sha: string): Promise<string> {
    const ref = `refs/incoming/${randomUUID()}`;
    await this.git(['push', '--quiet', remote.url, `${sha}:${ref}`], { remote });
    return ref;
  }

  /** Write a commit's files into the folder (files of `from` that `to` doesn't have are deleted). */
  async checkout(to: string, from?: string): Promise<void> {
    if (from) {
      const out = await this.git(['diff-tree', '-r', '--no-renames', '--name-only', '--diff-filter=D', '-z', from, to]);
      for (const path of out.split('\0').filter(Boolean)) await rm(join(this.root, path), { force: true });
    }
    await this.git(['read-tree', to]);
    await this.git(['checkout-index', '--all', '--force']);
  }

  /**
   * Merge the server's `head` into the local files: three-way, with the last synced commit as base. Conflicting files get
   * the usual conflict markers and are recorded in CONFLICTS_FILE (cleared by a clean merge). Returns the conflicting paths.
   */
  async merge(head: string, author: Author): Promise<string[]> {
    const base = await this.base();
    const local = await this.snapshot('Local changes (before pull)', author, base);
    let conflicts: string[] = [];
    if (local !== head) {
      // Exit code 1 means merged with conflicts (the tree then holds files with conflict markers).
      const out = await this.git(['merge-tree', '--write-tree', '--name-only', '--no-messages', ...(base ? [] : ['--allow-unrelated-histories']), local, head], {
        okExit: [1],
      }).catch((e: Error) => {
        throw /usage|unknown option|write-tree/i.test(e.message) ? new Error(`Merging needs git 2.38 or newer (${e.message}).`) : e;
      });
      const [tree, ...paths] = out.split('\n').filter(Boolean);
      if (!tree) throw new Error('git merge-tree gave no result');
      await this.checkout(tree, local);
      conflicts = [...new Set(paths)];
    }
    await this.setBase(head);
    if (conflicts.length) {
      const recorded: ConflictRecord[] = [];
      for (const path of conflicts) recorded.push({ path, written: await this.contentHash(path) });
      await writeFile(join(this.root, CONFLICTS_FILE), JSON.stringify(recorded, null, 2) + '\n');
    } else await rm(join(this.root, CONFLICTS_FILE), { force: true });
    return conflicts;
  }

  /** The sha256 of a file of the folder, or null when it is missing. */
  private async contentHash(path: string): Promise<string | null> {
    const data = await readFile(join(this.root, path)).catch(() => null);
    return data === null ? null : createHash('sha256').update(data).digest('hex');
  }

  /** Whether a file holds a `<<<<<<< ` or `>>>>>>> ` line (git's conflict markers). */
  async hasMarkers(path: string): Promise<boolean> {
    const text = await readFile(join(this.root, path), 'utf8').catch(() => '');
    return /^(?:<<<<<<<|>>>>>>>) /m.test(text);
  }

  /**
   * The person keeps these conflicting files as they are now (a binary file or a modify/delete conflict, where git leaves
   * one side in place): they leave CONFLICTS_FILE. A file not listed, or still holding conflict markers, is refused.
   */
  async accept(paths: string[]): Promise<void> {
    let listed: unknown;
    try {
      listed = JSON.parse(await readFile(join(this.root, CONFLICTS_FILE), 'utf8'));
    } catch {
      listed = [];
    }
    const records = (Array.isArray(listed) ? listed : []).map((x: unknown) => (typeof x === 'string' ? { path: x, written: null } : x)) as ConflictRecord[];
    const known = new Set(records.map((r) => r.path));
    const unknown = paths.filter((p) => !known.has(p));
    if (unknown.length) throw new Error(`Not a conflict of the last pull: ${unknown.join(', ')}.`);
    const marked: string[] = [];
    for (const p of paths) if (await this.hasMarkers(p)) marked.push(p);
    if (marked.length) throw new Error(`Still holding conflict markers (<<<<<<< / >>>>>>> lines): ${marked.join(', ')}. Edit them first.`);
    const left = records.filter((r) => !paths.includes(r.path));
    if (left.length) await writeFile(join(this.root, CONFLICTS_FILE), JSON.stringify(left, null, 2) + '\n');
    else await rm(join(this.root, CONFLICTS_FILE), { force: true });
  }

  /**
   * The files of the last merge's conflicts not resolved yet: a file still holding a `<<<<<<< ` or `>>>>>>> ` line, or one
   * exactly as the pull left it (a conflict git could not mark: a binary file, a file changed on one side and deleted on
   * the other). Changing, replacing or deleting such a file resolves it.
   */
  async unresolved(): Promise<string[]> {
    let listed: unknown;
    try {
      listed = JSON.parse(await readFile(join(this.root, CONFLICTS_FILE), 'utf8'));
    } catch {
      return [];
    }
    if (!Array.isArray(listed)) return [];
    const out: string[] = [];
    for (const item of listed as unknown[]) {
      const rec = typeof item === 'string' ? { path: item } : (item as Partial<ConflictRecord> | null);
      if (!rec || typeof rec.path !== 'string') continue;
      if ((await this.hasMarkers(rec.path)) || ('written' in rec && (await this.contentHash(rec.path)) === rec.written)) out.push(rec.path);
    }
    return out;
  }
}
