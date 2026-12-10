import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { chmodSync, type Dirent, lstatSync, readdirSync, rmSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readdir, realpath, rename, rm } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join, sep } from 'node:path';
import type { CodebaseView, GitCredentialView } from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { BlockedUrlError, pinnedResolver, type Address } from '../providers/safe-fetch.ts';
import { CodedError } from '../workspace-store.ts';
import type { AuditLog } from './audit.ts';
import { seal, unseal } from './crypto.ts';
import type { PlatformDb } from './db.ts';
import { extractZip, readZipDirectory, ZipRefusal } from './zip-reader.ts';

export { inspectZip, unsafeZipName, ZipRefusal } from './zip-reader.ts';

export interface GitRunResult { code: number; stdout: string; stderr: string; notFound?: boolean; aborted?: boolean }
/**
 * Runs `git <args>` with exactly `opts.env` (never the server's own environment on top) and stops it when `opts.signal`
 * is aborted. Injectable for tests.
 */
export type GitRunner = (args: string[], opts: { env: NodeJS.ProcessEnv; signal: AbortSignal; cwd?: string }) => Promise<GitRunResult>;

export interface CodebaseLimits {
  /** Per codebase, on disk (clone) or uncompressed (zip): 2 GB. */
  maxBytes: number;
  /** Zip entries: 50,000. */
  maxEntries: number;
  /** Clone and extraction: 5 minutes. */
  timeoutMs: number;
}

export interface CodebaseStoreOptions {
  git?: GitRunner;
  /** Every address of a host (default: the system resolver). Any address that is not public refuses the host. */
  resolveHost?: (host: string) => Promise<string[]>;
  /** Tests only: `file://` git URLs, cloned without host checks. */
  allowFileUrlsForTests?: boolean;
  limits?: Partial<CodebaseLimits>;
  now?: () => number;
  /**
   * Called with the workspace id once a codebase's folder changed (a sync swapped in, or a removal): the bucket mirror
   * marks the workspace's root unit dirty (server phase 3). A throwing listener never fails the operation.
   */
  onChanged?: (ws: string) => void;
}

export interface CodebaseActor { userId: string; label: string; ip?: string | null }

const GB = 1024 ** 3;
const DEFAULT_LIMITS: CodebaseLimits = { maxBytes: 2 * GB, maxEntries: 50_000, timeoutMs: 5 * 60_000 };
/** `http.curloptResolve` (pins git to the address that was checked) arrived in git 2.37. */
const MIN_GIT = [2, 37] as const;
const WATCH_INTERVAL_MS = 2_000;

const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const REF = /^[A-Za-z0-9._/-]{1,200}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

interface CodebaseRow {
  id: string; workspace_id: string; name: string; kind: 'git' | 'zip'; url: string | null; ref: string | null;
  status: 'ready' | 'syncing' | 'error'; error: string | null; size_bytes: number | null; synced_at: number | null;
  created_by: string | null; created_at: number;
}

const toView = (r: CodebaseRow): CodebaseView => ({
  id: r.id, name: r.name, kind: r.kind, url: r.url, ref: r.ref, status: r.status, error: r.error,
  sizeBytes: r.size_bytes, syncedAt: r.synced_at, createdBy: r.created_by, createdAt: r.created_at,
});

const badUrl = () => new CodedError(400, t().platform.codebaseUrlInvalid, 'codebase-url-invalid');
const blockedHost = () => new CodedError(400, t().platform.codebaseHostBlocked, 'codebase-host-blocked');
const notFound = () => new CodedError(404, t().errors.notFound, 'not-found');
const zipUnsafe = (entry: string) => new CodedError(400, t().platform.codebaseZipUnsafe({ entry: entry.slice(0, 200) }), 'codebase-zip-unsafe');
const zipInvalid = () => new CodedError(400, t().platform.codebaseZipInvalid, 'codebase-zip-invalid');
const tooLarge = () => new CodedError(413, t().platform.codebaseTooLarge, 'codebase-too-large');

/** A sync that failed with a message for the codebase's `error` (already translated, never a secret). */
class SyncError extends Error {}

/** The default runner: the system `git`, its output captured, killed on abort. */
const systemGit: GitRunner = (args, opts) => new Promise((resolve) => {
  try {
    execFile('git', args, { env: opts.env, cwd: opts.cwd, signal: opts.signal, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err && opts.signal.aborted) return resolve({ code: -1, stdout: stdout ?? '', stderr: stderr ?? '', aborted: true });
      if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') return resolve({ code: -1, stdout: '', stderr: '', notFound: true });
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: stdout ?? '', stderr: stderr ?? '' });
    });
  } catch (e) {
    resolve({ code: -1, stdout: '', stderr: String((e as Error).message), notFound: (e as NodeJS.ErrnoException).code === 'ENOENT' });
  }
});

/**
 * What git and curl inherit from the server: an allow-list (the search path, the locale, the time zone, the temp folder and
 * the CA bundle settings), never the server's secrets (`SECRET_KEY`, provider keys) nor a proxy variable in any letter case
 * (a proxy resolves the host itself: the pinned address would be bypassed). Git's system/global config is never read, and
 * HOME is an empty folder of the store's (curl, under git, would otherwise send the server's `~/.netrc` logins).
 */
const INHERITED_ENV = /^(?:PATH|LANG|LC_[A-Z_]+|TZ|TMPDIR|SSL_CERT_FILE|SSL_CERT_DIR|CURL_CA_BUNDLE|GIT_SSL_CAINFO|GIT_SSL_CAPATH)$/;
export function gitEnv(home: string, extra: Record<string, string>, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(from)) if (INHERITED_ENV.test(k) && v !== undefined) env[k] = v;
  return {
    ...env, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_ATTR_NOSYSTEM: '1', GIT_ASKPASS: '', GIT_LFS_SKIP_SMUDGE: '1', ...extra,
  };
}

/** Bytes of the regular files under `root` (symlinks counted as themselves, never followed). Missing entries count 0. */
async function sizeOf(root: string): Promise<number> {
  let total = 0;
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const full = join(root, e.name);
    if (e.isDirectory()) total += await sizeOf(full);
    else total += (await lstat(full).catch(() => null))?.size ?? 0;
  }
  return total;
}

/**
 * Files 0444, folders 0555 (children first, so the walk can still enter each folder). Refuses any symlink left. Also
 * re-applied by the bucket mirror to a codebase restored from the bucket (server phase 3: a manifest keeps only the exec bit).
 */
export async function makeReadOnly(root: string): Promise<void> {
  for (const e of await readdir(root, { withFileTypes: true })) {
    const full = join(root, e.name);
    if (e.isSymbolicLink()) throw new SyncError(t().platform.codebaseZipUnsafe({ entry: e.name }));
    if (e.isDirectory()) await makeReadOnly(full);
    else await chmod(full, 0o444);
  }
  await chmod(root, 0o555);
}

/** Folders writable again (so the tree can be deleted), symlinks never followed. */
async function makeWritable(root: string): Promise<void> {
  const st = await lstat(root).catch(() => null);
  if (!st?.isDirectory()) return;
  await chmod(root, 0o755).catch(() => {});
  for (const e of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (e.isDirectory()) await makeWritable(join(root, e.name));
  }
}

async function removeTree(path: string): Promise<void> {
  await makeWritable(path);
  await rm(path, { recursive: true, force: true });
}

/** Prefixes of the store's own temporary entries, next to the codebases: never a codebase (whose name is a UUID). */
const LEFTOVER = /^\.(stage|old|upload)-/;

/** Folders writable again, synchronously (the store's start), symlinks never followed. */
function makeWritableSync(root: string): void {
  const st = lstatSyncSafe(root);
  if (!st?.isDirectory()) return;
  try { chmodSync(root, 0o755); } catch { /* removed meanwhile */ }
  let entries: Dirent[] = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { /* unreadable */ }
  for (const e of entries) if (e.isDirectory()) makeWritableSync(join(root, e.name));
}
function lstatSyncSafe(path: string) {
  try { return lstatSync(path); } catch { return null; }
}

/**
 * Removes the `.stage-*`, `.old-*` and `.upload-*` entries a stopped server left in each workspace's codebase store
 * (`<workspacesDir>/<ws>/codebases/`). Nothing else is touched. Best effort: an entry that can't go stays.
 */
function sweepLeftovers(workspacesDir: string): void {
  let wss: Dirent[] = [];
  try { wss = readdirSync(workspacesDir, { withFileTypes: true }); } catch { return; }
  for (const w of wss) {
    if (!w.isDirectory()) continue;
    const root = join(workspacesDir, w.name, 'codebases');
    let entries: Dirent[] = [];
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!LEFTOVER.test(e.name)) continue;
      const full = join(root, e.name);
      try {
        makeWritableSync(full);
        rmSync(full, { recursive: true, force: true });
      } catch { /* best effort */ }
    }
  }
}

/** Every entry under `stage` is a plain file or folder whose real path stays inside `stage` (after extraction). */
async function assertContained(stage: string): Promise<void> {
  const root = await realpath(stage);
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      const st = await lstat(full);
      if (!st.isFile() && !st.isDirectory()) throw new SyncError(t().platform.codebaseZipUnsafe({ entry: e.name.slice(0, 200) }));
      const real = await realpath(full);
      if (!real.startsWith(root + sep)) throw new SyncError(t().platform.codebaseZipUnsafe({ entry: e.name.slice(0, 200) }));
      if (st.isDirectory()) await walk(full);
    }
  };
  await walk(stage);
}

/**
 * The codebases of the workspaces (spec §2.15, §16) and the git credentials used to clone them. A codebase is a folder,
 * `<dataDir>/workspaces/<ws>/codebases/<id>/`, filled from a shallow https git clone or an uploaded zip, read-only once
 * synced (files 0444, folders 0555; no `.git`, no symlinks). A sync runs in the background (`syncing` → `ready`/`error`),
 * one at a time per codebase, into a staging folder next to the final one; the final folder is swapped in only when the
 * new content is complete, so a refresh that fails keeps the previous content.
 *
 * Git (RF 2): `https://` only (`file://` in tests), no user, password, query or fragment in the URL. The host's addresses
 * are resolved and checked with the core's download rules (`safe-fetch.ts`): any private, loopback, link-local or reserved
 * address refuses the host; git is then pinned to the checked address (`http.curloptResolve`, git ≥ 2.37, else refused),
 * never follows redirects, and gets no system/global config nor credential helper. A stored credential is sent only to
 * its own host, as a header scoped to that origin, through `GIT_CONFIG_*` variables (never the command line).
 *
 * Tokens are sealed under `SECRET_KEY`; no method returns them, and the audit only ever names the host.
 */
export class CodebaseStore {
  static readonly defaultGit: GitRunner = systemGit;

  private readonly git: GitRunner;
  private readonly lookup: (host: string) => Promise<Address[]>;
  private readonly limits: CodebaseLimits;
  private readonly now: () => number;
  private readonly running = new Map<string, { abort: AbortController; done: Promise<void> }>();
  /** Codebases a refresh has claimed (between its checks and the start of its sync): one sync at a time. */
  private readonly reserved = new Set<string>();
  /** Codebases being removed: no sync starts or swaps in for them. */
  private readonly removing = new Set<string>();
  private gitVersion: Promise<[number, number] | null> | null = null;
  /** An empty HOME for git (no `.netrc`, no config). */
  private readonly home: string;
  private closed = false;

  constructor(
    private readonly store: PlatformDb,
    private readonly key: Buffer,
    private readonly dataDir: string,
    private readonly audit: AuditLog,
    private readonly opts: CodebaseStoreOptions = {},
  ) {
    this.git = opts.git ?? systemGit;
    const resolveHost = opts.resolveHost
      ?? (async (h: string) => (await dnsLookup(h, { all: true, verbatim: true })).map((a) => a.address));
    this.lookup = async (h) => (await resolveHost(h)).map((address) => ({ address, family: isIP(address) === 6 ? 6 : 4 }));
    this.limits = { ...DEFAULT_LIMITS, ...opts.limits };
    this.now = opts.now ?? Date.now;
    this.home = join(dataDir, 'tmp', 'git-home');
    // A sync cut short by a stop of the server never finishes: its codebase says so instead of `syncing` forever.
    store.db.prepare(`UPDATE workspace_codebases SET status = 'error', error = ? WHERE status = 'syncing'`).run(t().platform.codebaseStopped);
    // ...and what it left behind (staging folders, old copies, uploads not yet extracted) goes.
    sweepLeftovers(join(dataDir, 'workspaces'));
  }

  private get db() { return this.store.db; }

  private changed(ws: string): void {
    try { this.opts.onChanged?.(ws); } catch { /* the listener's failure is its own */ }
  }

  /** The largest upload the zip route accepts. */
  get maxUploadBytes(): number { return this.limits.maxBytes; }

  private root(ws: string): string { return join(this.dataDir, 'workspaces', ws, 'codebases'); }

  /**
   * `<dataDir>/workspaces/<ws>/codebases/<id>`: what the workspace's agent may read. No trailing slash: the shape a linked
   * folder is stored in once normalised, so a form can tell a codebase it already links.
   */
  folderOf(ws: string, id: string): string { return join(this.root(ws), id); }

  private log(ws: string, actor: CodebaseActor, action: string, target: string, details?: Record<string, unknown>): void {
    this.audit.append({
      actorType: 'user', actorId: actor.userId, actorLabel: actor.label, ip: actor.ip ?? null, workspaceId: ws,
      action, target, ...(details ? { details } : {}),
    });
  }

  // ---- credentials ----

  credentials(ws: string): GitCredentialView[] {
    const rows = this.db.prepare('SELECT host, username, created_by, created_at FROM workspace_git_credentials WHERE workspace_id = ? ORDER BY host')
      .all(ws) as Array<{ host: string; username: string; created_by: string | null; created_at: number }>;
    return rows.map((r) => ({ host: r.host, username: r.username, setBy: r.created_by, setAt: r.created_at }));
  }

  private static cleanHost(raw: string): string {
    const host = raw.trim().toLowerCase().replace(/\.$/, '');
    if (!HOST.test(host)) throw new CodedError(400, t().platform.gitCredentialHostInvalid, 'git-credential-invalid');
    return host;
  }

  /** Saves (or replaces) the credential of `host`; audited as `git_credential.set` with the host only. */
  setCredential(ws: string, rawHost: string, username: string, token: string, actor: CodebaseActor): GitCredentialView {
    const host = CodebaseStore.cleanHost(rawHost);
    const user = username.trim();
    const secret = token.trim();
    const invalid = () => new CodedError(400, t().platform.gitCredentialInvalid, 'git-credential-invalid');
    if (!user || user.length > 200 || user.includes(':') || CONTROL.test(user)) throw invalid();
    if (!secret || secret.length > 4096 || CONTROL.test(secret)) throw invalid();
    this.db.prepare(
      `INSERT INTO workspace_git_credentials (id, workspace_id, host, username, token_enc, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, host) DO UPDATE SET username = excluded.username, token_enc = excluded.token_enc,
         created_by = excluded.created_by, created_at = excluded.created_at`,
    ).run(randomUUID(), ws, host, user, seal(this.key, secret), actor.userId, this.now());
    this.log(ws, actor, 'git_credential.set', host);
    return this.credentials(ws).find((c) => c.host === host)!;
  }

  /** False when there was none (nothing audited). */
  removeCredential(ws: string, rawHost: string, actor: CodebaseActor): boolean {
    const host = CodebaseStore.cleanHost(rawHost);
    const r = this.db.prepare('DELETE FROM workspace_git_credentials WHERE workspace_id = ? AND host = ?').run(ws, host);
    if (Number(r.changes) === 0) return false;
    this.log(ws, actor, 'git_credential.removed', host);
    return true;
  }

  private credentialFor(ws: string, host: string): { username: string; token: string } | null {
    const r = this.db.prepare('SELECT username, token_enc FROM workspace_git_credentials WHERE workspace_id = ? AND host = ?')
      .get(ws, host) as { username: string; token_enc: string } | undefined;
    return r ? { username: r.username, token: unseal(this.key, r.token_enc) } : null;
  }

  // ---- codebases ----

  list(ws: string): CodebaseView[] {
    return (this.db.prepare('SELECT * FROM workspace_codebases WHERE workspace_id = ? ORDER BY created_at, name').all(ws) as unknown as CodebaseRow[]).map(toView);
  }

  private row(ws: string, id: string): CodebaseRow {
    const r = this.db.prepare('SELECT * FROM workspace_codebases WHERE workspace_id = ? AND id = ?').get(ws, id) as CodebaseRow | undefined;
    if (!r) throw notFound();
    return r;
  }

  private static cleanName(raw: string): string {
    const name = raw.trim();
    if (!name || name.length > 200 || CONTROL.test(name)) throw new CodedError(400, t().platform.codebaseNameInvalid, 'invalid-request');
    return name;
  }

  /** The URL as stored and audited: no credentials, query or fragment can be in it. */
  private parseGitUrl(raw: string): URL {
    let u: URL;
    try { u = new URL(raw.trim()); } catch { throw badUrl(); }
    const fileOk = this.opts.allowFileUrlsForTests === true && u.protocol === 'file:';
    if (!fileOk && u.protocol !== 'https:') throw badUrl();
    if (u.username || u.password || u.search || u.hash) throw badUrl();
    return u;
  }

  private static checkRef(ref: string | undefined): string | null {
    if (ref === undefined) return null;
    if (!REF.test(ref) || ref.startsWith('-') || ref.startsWith('/') || ref.endsWith('/') || ref.includes('..') || ref.endsWith('.lock')) {
      throw new CodedError(400, t().platform.codebaseRefInvalid, 'codebase-ref-invalid');
    }
    return ref;
  }

  /** The git version, asked once; null when git is missing. */
  private async version(): Promise<[number, number] | null> {
    this.gitVersion ??= this.git(['--version'], { env: gitEnv(this.home, {}), signal: new AbortController().signal }).then((r) => {
      const m = /git version (\d+)\.(\d+)/.exec(r.stdout);
      return r.code === 0 && m ? [Number(m[1]), Number(m[2])] as [number, number] : null;
    });
    return this.gitVersion;
  }

  /** Git present and recent enough to pin its connection; then the host's checked address (null for `file://` in tests). */
  private async vet(u: URL): Promise<string | null> {
    const v = await this.version();
    if (!v) { this.gitVersion = null; throw new CodedError(503, t().platform.codebaseGitMissing, 'codebase-git-missing'); }
    if (v[0] < MIN_GIT[0] || (v[0] === MIN_GIT[0] && v[1] < MIN_GIT[1])) throw new CodedError(503, t().platform.codebaseGitTooOld, 'codebase-git-too-old');
    if (u.protocol === 'file:') return null;
    try {
      const addrs = await pinnedResolver(this.lookup)(u.hostname);
      return addrs[0]!.address;
    } catch (e) {
      if (e instanceof BlockedUrlError) throw blockedHost();
      throw blockedHost(); // a host that does not resolve is refused the same way
    }
  }

  private insert(ws: string, name: string, kind: 'git' | 'zip', url: string | null, ref: string | null, actor: CodebaseActor): CodebaseRow {
    const id = randomUUID();
    this.db.prepare(
      `INSERT INTO workspace_codebases (id, workspace_id, name, kind, url, ref, status, error, size_bytes, synced_at, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'syncing', NULL, NULL, NULL, ?, ?)`,
    ).run(id, ws, name, kind, url, ref, actor.userId, this.now());
    return this.row(ws, id);
  }

  /** Adds a git codebase and starts its first clone; refused at once (nothing stored) for a bad URL or host. */
  async addGit(ws: string, input: { name: string; url: string; ref?: string }, actor: CodebaseActor): Promise<CodebaseView> {
    const name = CodebaseStore.cleanName(input.name);
    const u = this.parseGitUrl(input.url);
    const ref = CodebaseStore.checkRef(input.ref);
    const pinned = await this.vet(u);
    const row = this.insert(ws, name, 'git', u.href, ref, actor);
    this.log(ws, actor, 'codebase.added', row.id, { name, kind: 'git', url: u.href, ...(ref ? { ref } : {}) });
    this.start(ws, row.id, (stage, signal) => this.clone(ws, u, ref, pinned, stage, signal));
    return toView(row);
  }

  /**
   * Adds a zip codebase from an uploaded file, which the store takes over (moved, then deleted once extracted or refused).
   * Every entry is checked before anything is written (RF 3); the extraction runs in the background.
   */
  async addZip(ws: string, input: { name: string; filePath: string }, actor: CodebaseActor): Promise<CodebaseView> {
    let owned: string | null = null;
    try {
      const name = CodebaseStore.cleanName(input.name);
      await this.checkZip(input.filePath);
      await mkdir(this.root(ws), { recursive: true });
      owned = join(this.root(ws), `.upload-${randomBytes(8).toString('hex')}.zip`);
      await rename(input.filePath, owned).catch(async (e: NodeJS.ErrnoException) => {
        if (e.code !== 'EXDEV') throw e;
        await copyFile(input.filePath, owned!);
      });
      const row = this.insert(ws, name, 'zip', null, null, actor);
      this.log(ws, actor, 'codebase.added', row.id, { name, kind: 'zip' });
      const zip = owned;
      owned = null;
      this.start(ws, row.id, (stage, signal) => this.extract(zip, stage, signal), () => rm(zip, { force: true }));
      return toView(row);
    } finally {
      await rm(input.filePath, { force: true }).catch(() => {});
      if (owned) await rm(owned, { force: true }).catch(() => {});
    }
  }

  /** Clones a git codebase again (409 while a sync runs; a zip cannot be refreshed). */
  async refresh(ws: string, id: string, actor: CodebaseActor): Promise<CodebaseView> {
    const row = this.row(ws, id);
    if (row.kind !== 'git' || !row.url) throw new CodedError(400, t().platform.codebaseNotRefreshable, 'codebase-not-refreshable');
    if (this.running.has(id) || this.reserved.has(id)) throw new CodedError(409, t().platform.codebaseSyncing, 'codebase-syncing');
    if (this.removing.has(id)) throw notFound();
    // Claimed before the first await: a second refresh is refused, a removal makes this one give up.
    this.reserved.add(id);
    try {
      const u = this.parseGitUrl(row.url);
      const pinned = await this.vet(u);
      if (this.removing.has(id) || !this.exists(ws, id)) throw notFound();
      this.db.prepare(`UPDATE workspace_codebases SET status = 'syncing', error = NULL WHERE id = ?`).run(id);
      this.log(ws, actor, 'codebase.refreshed', id);
      this.start(ws, id, (stage, signal) => this.clone(ws, u, row.ref, pinned, stage, signal));
      return toView(this.row(ws, id));
    } finally {
      this.reserved.delete(id);
    }
  }

  private exists(ws: string, id: string): boolean {
    return this.db.prepare('SELECT 1 FROM workspace_codebases WHERE workspace_id = ? AND id = ?').get(ws, id) !== undefined;
  }

  /** Stops a sync in progress, deletes the folder and the codebase. */
  async remove(ws: string, id: string, actor: CodebaseActor): Promise<void> {
    const row = this.row(ws, id);
    if (this.removing.has(id)) throw notFound();
    this.removing.add(id);
    try {
      // A sync in progress is stopped and waited for: it never swaps in, nor writes its status, after this.
      const job = this.running.get(id);
      if (job) { job.abort.abort(); await job.done; }
      await removeTree(join(this.root(ws), id));
      this.db.prepare('DELETE FROM workspace_codebases WHERE id = ?').run(id);
      this.log(ws, actor, 'codebase.removed', id, { name: row.name });
      this.changed(ws);
    } finally {
      this.removing.delete(id);
    }
  }

  /** Resolves once no sync of `id` is running (tests, shutdown). */
  async whenIdle(id: string): Promise<void> {
    await this.running.get(id)?.done;
  }

  /** Stops every sync (the server is closing); their codebases stay as they were (`syncing` rows are set to `error`). */
  async close(): Promise<void> {
    this.closed = true;
    const jobs = [...this.running.values()];
    for (const j of jobs) j.abort.abort();
    await Promise.all(jobs.map((j) => j.done));
  }

  /**
   * Runs `fill(stage)` into a fresh staging folder in the background, with the size watchdog and the timeout, then swaps it
   * in. `status` ends `ready` (with size and time) or `error` (with a message that never carries a secret).
   */
  private start(ws: string, id: string, fill: (stage: string, signal: AbortSignal) => Promise<void>, cleanup?: () => Promise<void>): void {
    if (this.closed) {
      this.db.prepare(`UPDATE workspace_codebases SET status = 'error', error = ? WHERE id = ?`).run(t().platform.codebaseStopped, id);
      void cleanup?.().catch(() => {});
      return;
    }
    const abort = new AbortController();
    const gone = () => abort.signal.aborted || this.removing.has(id) || !this.exists(ws, id);
    const root = this.root(ws);
    const stage = join(root, `.stage-${id}-${randomBytes(4).toString('hex')}`);
    const stop: { reason: 'timeout' | 'size' | null } = { reason: null };
    const timer = setTimeout(() => { stop.reason = 'timeout'; abort.abort(); }, this.limits.timeoutMs);
    // The size watchdog: a clone or an extraction that grows past the cap is stopped while it runs, not only afterwards.
    let measuring = false;
    const watch = setInterval(() => {
      if (measuring || abort.signal.aborted) return;
      measuring = true;
      void sizeOf(stage).then((n) => {
        if (n > this.limits.maxBytes && !abort.signal.aborted) { stop.reason = 'size'; abort.abort(); }
      }).finally(() => { measuring = false; });
    }, WATCH_INTERVAL_MS);
    const done = (async () => {
      try {
        await mkdir(root, { recursive: true });
        await fill(stage, abort.signal);
        if (abort.signal.aborted) throw new SyncError('');
        await removeTree(join(stage, '.git'));
        const size = await sizeOf(stage);
        if (size > this.limits.maxBytes) { stop.reason = 'size'; throw new SyncError(''); }
        await makeReadOnly(stage);
        // Removed (or stopped) meanwhile: nothing is swapped in.
        if (gone()) throw new SyncError('');
        const final = join(root, id);
        const old = join(root, `.old-${id}-${randomBytes(4).toString('hex')}`);
        if (await lstat(final).catch(() => null)) {
          await chmod(final, 0o755);
          await rename(final, old);
        }
        await rename(stage, final);
        await removeTree(old);
        this.db.prepare(`UPDATE workspace_codebases SET status = 'ready', error = NULL, size_bytes = ?, synced_at = ? WHERE id = ?`)
          .run(size, this.now(), id);
        this.changed(ws);
      } catch (e) {
        const message = stop.reason === 'timeout' ? t().platform.codebaseTimeout
          : stop.reason === 'size' ? t().platform.codebaseTooLarge
            : e instanceof SyncError && e.message ? e.message
              : e instanceof CodedError ? e.message
                : this.closed || abort.signal.aborted ? t().platform.codebaseStopped : t().platform.codebaseSyncFailed({ detail: '' }).trim();
        await removeTree(stage).catch(() => {});
        if (!this.removing.has(id)) this.db.prepare(`UPDATE workspace_codebases SET status = 'error', error = ? WHERE id = ?`).run(message, id);
      } finally {
        clearInterval(watch);
        clearTimeout(timer);
        await cleanup?.().catch(() => {});
        this.running.delete(id);
      }
    })();
    this.running.set(id, { abort, done });
  }

  /** The shallow clone (see the class comment for every guard). */
  private async clone(ws: string, u: URL, ref: string | null, pinned: string | null, stage: string, signal: AbortSignal): Promise<void> {
    const secrets: string[] = [];
    const extra: Record<string, string> = {};
    const cred = u.protocol === 'https:' ? this.credentialFor(ws, u.hostname) : null;
    if (cred) {
      const basic = Buffer.from(`${cred.username}:${cred.token}`).toString('base64');
      secrets.push(cred.token, basic);
      Object.assign(extra, {
        GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.${u.origin}/.extraHeader`, GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
      });
    }
    const args = [
      '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always',
      ...(u.protocol === 'file:' ? ['-c', 'protocol.file.allow=always'] : []),
      '-c', 'http.followRedirects=false', '-c', 'credential.helper=', '-c', 'core.symlinks=false',
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false',
    ];
    if (pinned !== null) {
      const port = u.port || '443';
      args.push('-c', `http.curloptResolve=${u.hostname}:${port}:${isIP(pinned) === 6 ? `[${pinned}]` : pinned}`);
    }
    args.push('clone', '--quiet', '--depth', '1', '--single-branch', '--no-tags', ...(ref ? ['--branch', ref] : []), '--', u.href, stage);
    await mkdir(this.home, { recursive: true });
    if (signal.aborted) throw new SyncError('');
    const r = await this.git(args, { env: gitEnv(this.home, extra), signal });
    if (r.aborted || signal.aborted) throw new SyncError('');
    if (r.notFound) throw new SyncError(t().platform.codebaseGitMissing);
    if (r.code !== 0) {
      let detail = r.stderr.trim().split('\n').filter(Boolean).pop() ?? '';
      for (const s of secrets) detail = detail.split(s).join('***');
      throw new SyncError(t().platform.codebaseSyncFailed({ detail: detail.slice(0, 300) }));
    }
    // `core.symlinks=false` checks links out as plain files; anything else is refused when the folder is made read-only.
  }

  /** Checks every entry from the central directory itself (RF 3); see `readZipDirectory`. */
  private async checkZip(file: string): Promise<void> {
    try {
      await readZipDirectory(file, this.limits);
    } catch (e) {
      if (!(e instanceof ZipRefusal)) throw zipInvalid();
      if (e.kind === 'unsafe') throw zipUnsafe(e.entry);
      if (e.kind === 'encrypted') throw new CodedError(400, t().platform.codebaseZipEncrypted({ entry: e.entry }), 'codebase-zip-encrypted');
      if (e.kind === 'too-large') throw tooLarge();
      if (e.kind === 'too-many') throw new CodedError(400, t().platform.codebaseTooManyEntries({ max: this.limits.maxEntries }), 'codebase-too-many-entries');
      throw zipInvalid();
    }
  }

  /** Extracts in Node what `readZipDirectory` checked (read again: the file is ours, but nothing is assumed). */
  private async extract(zip: string, stage: string, signal: AbortSignal): Promise<void> {
    await mkdir(stage);
    try {
      const d = await readZipDirectory(zip, this.limits);
      await extractZip(zip, d, stage, this.limits.maxBytes, signal);
    } catch (e) {
      if (signal.aborted) throw new SyncError('');
      if (e instanceof ZipRefusal && e.kind === 'too-large') throw new SyncError(t().platform.codebaseTooLarge);
      if (e instanceof ZipRefusal && e.kind === 'unsafe') throw new SyncError(t().platform.codebaseZipUnsafe({ entry: e.entry }));
      throw new SyncError(t().platform.codebaseZipInvalid);
    }
    await assertContained(stage);
  }
}
