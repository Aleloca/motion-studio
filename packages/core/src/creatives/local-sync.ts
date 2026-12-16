import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import {
  brandKitSchema, COMPOSITION_MAX_BYTES, effectiveLinks, formatDisplayName, messages, PROJECT_LOCK_SCOPE,
  type CreativeFile, type FormatPreset, type Locale, type VersionEntry,
} from '@motion-studio/shared';
import type { Git } from '../git.ts';
import { GitUnsafeError, HARDENED_FLAGS, hardenedGitEnv } from '../git-safety.ts';
import type { JobQueue } from '../jobs/job-queue.ts';
import { KeyedMutex } from '../keyed-mutex.ts';
import { ProjectQuarantinedError } from '../project-integrity.ts';
import { CodedError, WorkspaceError } from '../workspace-store.ts';
import { versionDirReady } from './carry-over.ts';
import { checkTargets, writeNormalized } from './composition-contract.ts';
import { acceptedDurationsOf, carriableComposition, type CarriedComposition } from './composition-turn.ts';
import { isRealDirChain, realDirChain, writeThroughTemp } from './core-files.ts';
import { CreativeStore, isCreativeFolderShape } from './creative-store.ts';
import type { CreativeRef, CreativeTurnService } from './creative-turns.ts';
import { creativeBusy } from './direct-edit.ts';

/**
 * Server phase 7 (spec §15, "a push is a version"): `POST /api/projects/:slug/sync` turns a commit the plugin of a person's
 * own Claude Code pushed to the project's quarantine repository (`refs/incoming/<uuid v4>`, GitGateway) into normal
 * creative versions, checked like an agent turn. Under a per-project mutex, the project's integrity check and every touched
 * creative's lock (`runLocked`, the one turns and direct edits take):
 *
 * 1. `HEAD` must be `base` (409 `sync-behind`).
 * 2. The changes `base..commit` (`diff-tree`), each path classified: `creatives/<c>/outputs/v<N+1>/compositions/<format>/**`
 *    (N the creative's latest version, `<format>` a primary of its brief), `creatives/<c>/work/**` (but `work/editor/` and
 *    `work/tmp/`), `brand/brand-kit.json` and `brand/guidelines.md`. Anything else, a link, a submodule, a file over
 *    `COMPOSITION_MAX_BYTES`, more than 20 000 paths or 2 GB is a problem. A deletion inside `outputs/v<N+1>/` is ignored.
 * 3. Each new composition is copied to a staging folder (`.studio/cache/sync/<uuid>/`) and checked with `checkTargets`, as an
 *    agent's (the brief's duration, the durations the latest version accepted).
 * 4. `brand/brand-kit.json` must parse with `brandKitSchema`.
 * 5. Any problem: 422 `sync-problems` with every problem, nothing changed.
 * 6. Locks (`assertWritable`, 423) and busy creatives (409 `sync-busy`); a dry run answers here. Then `work/` and `brand/`
 *    files are written, each creative's compositions moved into `outputs/v<n>/compositions/`, normalised and finished as a
 *    direct save (`finishCompositions`, `direct: true`); one commit by the person, then the versions (`origin: 'local'`,
 *    `author`, `request` = the message) and their state, committed by the person too. The incoming ref is deleted, the
 *    versioned creatives' locks released, and `source.sync` audited.
 * 7. A failure anywhere after the first write, until every version is recorded and committed, undoes it all (`rollback`): the
 *    new `outputs/v<n>/` folders removed, the branch back to `base` (while HEAD is still this sync's commit), the written
 *    `work/` and `brand/` files and the creatives' records restored. Then the error goes on.
 */

export const SYNC_LIMITS = { paths: 20_000, totalBytes: 2 * 1024 ** 3 } as const;
/** Most problems one answer lists. */
const MAX_PROBLEMS = 500;
/** Most paths the audit row keeps. */
const AUDIT_PATHS = 200;
/** Largest `brand/brand-kit.json` read for the check. */
const MAX_BRAND_KIT_BYTES = 1024 * 1024;

const SHA = /^[0-9a-f]{40}$/;
/** The refs the quarantine repository's hook accepts (GitGateway): `refs/incoming/<lowercase uuid v4>`. */
export const INCOMING_REF_RE = /^refs\/incoming\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** `POST /api/projects/:slug/sync`. */
export const syncBodySchema = z.strictObject({
  base: z.string().regex(SHA),
  commit: z.string().regex(SHA),
  ref: z.string().regex(INCOMING_REF_RE),
  message: z.string().min(1).max(500),
  dryRun: z.boolean().optional(),
});
export type SyncBody = z.infer<typeof syncBodySchema>;

export interface SyncResult { head: string; versions: Array<{ creative: string; version: number }>; changed: string[] }

/**
 * The platform's side of a sync, bound per workspace by the WorkspaceHost; every call acts for the request's actor (its
 * `AsyncLocalStorage` scope).
 */
export interface PluginSync {
  /** The project's quarantine repository (GitGateway). */
  incomingDir(slug: string): string;
  /** Who pushes: the commit's author and the version's `author`. */
  person(): { name: string; email: string };
  /** Each scope (a creative's slug, or '@project') checked for the person: free is taken, someone else's throws 423 `locked`. */
  assertWritable(project: string, scopes: string[]): void;
  /** A dry run's check: someone else's lock throws 423 `locked`; nothing is taken or refreshed. */
  assertNotLocked(project: string, scopes: string[]): void;
  /** The person's locks on these scopes are freed. */
  released(project: string, scopes: string[]): void;
  /** The pushed ref is deleted from the quarantine repository. */
  done(project: string, ref: string): Promise<void>;
  /** A sync was applied (`source.sync` in the audit). */
  synced(project: string, details: { changed: string[]; versions: SyncResult['versions'] }): void;
}

export interface LocalSyncDeps {
  turns: CreativeTurnService;
  queue: JobQueue;
  git: Git;
  presets: () => Promise<FormatPreset[]>;
  plugin: PluginSync;
}

export interface ProjectRef { root: string; projectSlug: string; projectDir: string }

/** One line of `diff-tree --raw`. */
interface Change { path: string; dstMode: string; dstSha: string; deleted: boolean; added: boolean }

/** A creative the push writes a version of. */
interface Planned {
  slug: string; ref: CreativeRef; store: CreativeStore; creative: CreativeFile; versions: VersionEntry[]; latest: VersionEntry | undefined; n: number;
  /** format → files (path inside the format's folder, blob). */
  files: Map<string, Array<{ rel: string; sha: string }>>;
  carried: string[]; carriedComps: Map<string, CarriedComposition>; links: Record<string, string>;
}

const now = () => new Date().toISOString();
const isZero = (sha: string) => /^0{40}$/.test(sha);

/** Runs git on the quarantine repository (hardened: no hooks, no system or global config). */
function gitIn(gitDir: string, args: string[], o: { input?: string; maxBytes?: number } = {}): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...HARDENED_FLAGS, '--git-dir', gitDir, ...args], { env: hardenedGitEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let size = 0;
    let err = '';
    const max = o.maxBytes ?? 64 * 1024 * 1024;
    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size > max) { child.kill(); return; }
      out.push(d);
    });
    child.stderr.on('data', (d: Buffer) => { if (err.length < 4096) err += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (size > max) reject(new Error(`git ${args[0]}: output over ${max} bytes`));
      else resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr: err.trim() });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(o.input ?? '');
  });
}

/** Writes blob `sha` of the quarantine repository to `dest` (a new file). */
async function blobTo(gitDir: string, sha: string, dest: string): Promise<boolean> {
  const child = spawn('git', [...HARDENED_FLAGS, '--git-dir', gitDir, 'cat-file', 'blob', sha], { env: hardenedGitEnv(), stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = new Promise<number>((resolve) => { child.on('close', (code) => resolve(code ?? 1)); child.on('error', () => resolve(1)); });
  await pipeline(child.stdout, createWriteStream(dest, { flags: 'wx', mode: 0o644 }));
  return (await closed) === 0;
}

/** Parses `diff-tree -r -z --raw` output. */
function parseRaw(out: Buffer): Change[] {
  const parts = out.toString('utf8').split('\0');
  const changes: Change[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i]!;
    const path = parts[i + 1]!;
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([A-Z])\d*$/.exec(meta);
    if (!m) throw new Error(`git diff-tree: unexpected line ${meta.slice(0, 100)}`);
    changes.push({ path, dstMode: m[2]!, dstSha: m[4]!, deleted: m[5] === 'D' || isZero(m[4]!), added: m[1] === '000000' });
  }
  return changes;
}

type Kind =
  | { kind: 'brand' }
  | { kind: 'work'; creative: string }
  | { kind: 'composition'; creative: string; k: number; format: string; rel: string }
  | { kind: 'outputs'; creative: string; k: number }
  | { kind: 'managed' };

/** Where a path of the project belongs (Global Constraints, "Paths a push may change"). */
function classify(path: string): Kind {
  const s = path.split('/');
  if (s.some((x) => x === '' || x === '.' || x === '..' || x.toLowerCase() === '.git')) return { kind: 'managed' };
  if (path === 'brand/brand-kit.json' || path === 'brand/guidelines.md') return { kind: 'brand' };
  if (s[0] !== 'creatives' || s.length < 4 || !isCreativeFolderShape(s[1]!)) return { kind: 'managed' };
  const creative = s[1]!;
  const sub = s[3]!.toLowerCase();
  if (s[2] === 'work') return sub === 'editor' || sub === 'tmp' ? { kind: 'managed' } : { kind: 'work', creative };
  const v = s[2] === 'outputs' ? /^v([1-9]\d{0,5})$/.exec(s[3]!) : null;
  if (!v) return { kind: 'managed' };
  const k = Number(v[1]);
  if (s[4] === 'compositions' && s.length >= 7) return { kind: 'composition', creative, k, format: s[5]!, rel: s.slice(6).join('/') };
  return { kind: 'outputs', creative, k };
}

export class LocalSyncService {
  private readonly projects = new KeyedMutex();
  constructor(private readonly deps: LocalSyncDeps) {}

  /** Projects whose sync is running now (from its start to its end, dry runs included). */
  private readonly syncing = new Map<string, number>();

  isSyncing(projectDir: string): boolean { return (this.syncing.get(projectDir) ?? 0) > 0; }

  /** See the module comment. Throws translated `CodedError`s. */
  sync(project: ProjectRef, body: SyncBody, locale: Locale): Promise<SyncResult> {
    const parsed = syncBodySchema.safeParse(body);
    if (!parsed.success) throw new CodedError(400, messages(locale).errors.invalidRequestDetail({ detail: parsed.error.issues[0]?.message ?? '' }), 'invalid-request');
    // Counted from the call, not from the lock: a sync waiting for the lock is already one the project is busy with.
    const dir = project.projectDir;
    this.syncing.set(dir, (this.syncing.get(dir) ?? 0) + 1);
    return this.projects.run(dir, async () => {
      try {
        return await this.syncLocked(project, parsed.data, locale);
      } finally {
        // The pushed ref is used once, whatever the answer (a dry run's too): the plugin pushes a new one each time.
        await this.deps.plugin.done(project.projectSlug, parsed.data.ref).catch(() => {});
      }
    }).finally(() => {
      const left = (this.syncing.get(dir) ?? 1) - 1;
      if (left > 0) this.syncing.set(dir, left); else this.syncing.delete(dir);
    });
  }

  private async head(projectDir: string): Promise<string | null> {
    try {
      // `headOf` runs the checks every core git call runs: the project's quarantine and its git safety.
      return await this.deps.git.headOf(projectDir);
    } catch (err) {
      if (err instanceof ProjectQuarantinedError || err instanceof GitUnsafeError) throw new CodedError(409, err.message, 'git-unsafe');
      throw err;
    }
  }

  private async syncLocked(project: ProjectRef, body: SyncBody, locale: Locale): Promise<SyncResult> {
    const m = messages(locale);
    const s = m.sync;
    const behind = () => new CodedError(409, s.behind, 'sync-behind');
    if ((await this.head(project.projectDir)) !== body.base) throw behind();

    // The pushed commit, exactly where the ref says, in the quarantine repository.
    const gitDir = this.deps.plugin.incomingDir(project.projectSlug);
    const at = await gitIn(gitDir, ['rev-parse', '--verify', '--quiet', `${body.ref}^{commit}`]).catch(() => null);
    if (!at || at.code !== 0 || at.stdout.toString().trim() !== body.commit) throw new CodedError(404, s.commitMissing, 'sync-commit-missing');
    const diff = await gitIn(gitDir, ['diff-tree', '-r', '--no-renames', '--no-ext-diff', '--no-textconv', '-z', '--raw', body.base, body.commit]);
    if (diff.code !== 0) throw new CodedError(404, s.commitMissing, 'sync-commit-missing');
    const changes = parseRaw(diff.stdout);

    // The limits, before any creative is locked.
    if (changes.length > SYNC_LIMITS.paths) throw this.refused(locale, [s.tooManyFiles({ max: SYNC_LIMITS.paths })]);
    const blobs = [...new Set(changes.filter((c) => !c.deleted && /^100(644|755)$/.test(c.dstMode)).map((c) => c.dstSha))];
    const sizes = new Map<string, number>();
    if (blobs.length > 0) {
      const check = await gitIn(gitDir, ['cat-file', '--batch-check'], { input: `${blobs.join('\n')}\n` });
      for (const line of check.stdout.toString().split('\n')) {
        const x = /^([0-9a-f]{40}) blob (\d+)$/.exec(line.trim());
        if (x) sizes.set(x[1]!, Number(x[2]));
      }
    }
    let total = 0;
    for (const sha of blobs) total += sizes.get(sha) ?? 0;
    if (total > SYNC_LIMITS.totalBytes) throw this.refused(locale, [s.tooLarge({ maxGb: SYNC_LIMITS.totalBytes / 1024 ** 3 })]);

    // Every creative a path names (well-formed): each is locked for the whole sync, in one order.
    const touched = [...new Set(changes.map((c) => classify(c.path)).flatMap((k) => ('creative' in k ? [k.creative] : [])))].sort();
    const store = new CreativeStore(project.projectDir);
    const refOf = (slug: string): CreativeRef => ({ ...project, creativeSlug: slug });
    const locked = <T>(slugs: string[], fn: () => Promise<T>): Promise<T> =>
      (slugs.length === 0 ? fn() : this.deps.turns.runLocked(refOf(slugs[0]!), () => locked(slugs.slice(1), fn)));

    return locked(touched, async () => {
      if ((await this.head(project.projectDir)) !== body.base) throw behind();
      const problems: string[] = [];
      const problem = (text: string) => { if (!problems.includes(text)) problems.push(text); };
      const managed = (path: string) => problem(s.managed({ path }));

      // The creatives the paths name, read once.
      const creatives = new Map<string, { creative: CreativeFile; versions: VersionEntry[] } | null>();
      const creativeOf = async (slug: string) => {
        if (!creatives.has(slug)) {
          const read = await store.get(slug).then(async (creative) => ({ creative, versions: await store.readVersions(slug) })).catch((err: unknown) => {
            if (err instanceof WorkspaceError && (err.status === 404 || err.status === 400)) return null;
            throw err;
          });
          creatives.set(slug, read);
        }
        return creatives.get(slug)!;
      };

      const plans = new Map<string, Map<string, Array<{ rel: string; sha: string }>>>();
      const wrongVersion = new Set<string>();
      const writes: Change[] = []; // work/ and brand/ files, in place
      const changed: string[] = [];
      let brand = false;
      for (const c of changes) {
        if (!c.deleted && c.dstMode === '120000') { problem(s.link({ path: c.path })); continue; }
        if (!c.deleted && c.dstMode === '160000') { problem(s.submodule({ path: c.path })); continue; }
        if (!c.deleted && !/^100(644|755)$/.test(c.dstMode)) { managed(c.path); continue; }
        if (!c.deleted && (sizes.get(c.dstSha) ?? Infinity) > COMPOSITION_MAX_BYTES) {
          problem(s.fileTooLarge({ path: c.path, maxMb: Math.round(COMPOSITION_MAX_BYTES / 1024 ** 2) }));
          continue;
        }
        const k = classify(c.path);
        if (k.kind === 'managed') { managed(c.path); continue; }
        if (k.kind === 'brand') {
          if (c.deleted && c.path === 'brand/brand-kit.json') { managed(c.path); continue; }
          brand = true;
          writes.push(c);
          changed.push(c.path);
          continue;
        }
        const read = await creativeOf(k.creative);
        if (!read) { managed(c.path); continue; }
        if (k.kind === 'work') { writes.push(c); changed.push(c.path); continue; }
        const next = (read.versions.at(-1)?.n ?? 0) + 1;
        if (k.k === next && c.deleted) continue; // nothing to delete in a version that does not exist yet
        if (k.k < next) { managed(c.path); continue; }
        if (k.k > next) {
          if (!wrongVersion.has(k.creative)) problem(s.wrongVersion({ creative: k.creative, n: next }));
          wrongVersion.add(k.creative);
          continue;
        }
        if (k.kind === 'outputs') { managed(c.path); continue; }
        const formats = plans.get(k.creative) ?? new Map<string, Array<{ rel: string; sha: string }>>();
        plans.set(k.creative, formats);
        formats.set(k.format, [...(formats.get(k.format) ?? []), { rel: k.rel, sha: c.dstSha }]);
        changed.push(c.path);
      }

      // A discarded variant is read-only until restored: its work/ as much as its versions.
      for (const slug of touched) if (creatives.get(slug)) await this.deps.turns.assertNotDiscarded(refOf(slug));

      // Each versioned creative: primaries only, the rest of the version carriable, then the agent's checks on a staged copy.
      const presets = await this.deps.presets();
      const staging = join(project.projectDir, '.studio', 'cache', 'sync', randomUUID());
      const planned: Planned[] = [];
      try {
        for (const [slug, files] of [...plans].sort(([a], [b]) => a.localeCompare(b))) {
          if (wrongVersion.has(slug)) continue;
          const ref = refOf(slug);
          // Phase 15: a brief the variant group changed meanwhile applies first (the version is checked against it).
          await this.deps.turns.applyPendingBrief(ref);
          const creative = await store.get(slug);
          const versions = await store.readVersions(slug);
          const latest = versions.at(-1);
          const n = (latest?.n ?? 0) + 1;
          const { formats } = creative.brief;
          const links = effectiveLinks(creative.brief.links, formats);
          const label = (id: string) => formatDisplayName(presets, id, locale, creative.brief.formatLabels);
          const targets = [...files.keys()].sort();
          let ok = true;
          for (const f of targets) {
            if (!formats.includes(f) || Object.hasOwn(links, f)) { problem(s.notPrimary({ creative: slug, format: f })); ok = false; }
          }
          // Every other primary of the latest version is carried as it is (as a direct save does).
          const carried: string[] = [];
          const carriedComps = new Map<string, CarriedComposition>();
          const own = (v: VersionEntry, f: string) => v.compositions?.find((c) => c.format === f && c.followsFormat === undefined);
          for (const p of formats.filter((f) => !targets.includes(f) && !Object.hasOwn(links, f))) {
            if (!latest) break;
            const followed = latest.compositions?.find((c) => c.format === p && c.followsFormat !== undefined)?.followsFormat;
            const from = own(latest, p) ? p : followed !== undefined && own(latest, followed) ? followed : null;
            if (from === null) continue;
            const cc = await carriableComposition(store.dir(slug), latest, from);
            if (!cc) { problem(`${slug}/${p}: ${m.editor.carryFailed({ format: label(p), n: latest.n })}`); ok = false; continue; }
            carried.push(p);
            carriedComps.set(p, cc);
          }
          if (!ok) continue;
          const versionDir = join(staging, slug, 'outputs', `v${n}`);
          for (const [format, list] of files) {
            for (const f of list) {
              const dest = join(versionDir, 'compositions', format, ...f.rel.split('/'));
              await mkdir(dirname(dest), { recursive: true });
              if (!(await blobTo(gitDir, f.sha, dest))) throw new Error(`git cat-file: ${f.sha} cannot be read`);
            }
          }
          const durationSec = creative.brief.durationSec;
          const check = await checkTargets({ versionDir, targets, presets, briefDurationSec: durationSec, locale, acceptedDurations: acceptedDurationsOf(latest, targets, presets, durationSec) });
          for (const f of targets) {
            for (const text of check.byFormat.get(f) ?? []) {
              const prefix = `compositions/${f}: `;
              problem(`${slug}/${f}: ${text.startsWith(prefix) ? text.slice(prefix.length) : text}`);
            }
          }
          planned.push({ slug, ref, store, creative, versions, latest, n, files, carried, carriedComps, links });
        }

        // The brand kit must still be one.
        const kit = writes.find((c) => c.path === 'brand/brand-kit.json' && !c.deleted);
        if (kit) {
          const r = await gitIn(gitDir, ['cat-file', 'blob', kit.dstSha], { maxBytes: MAX_BRAND_KIT_BYTES });
          let detail: string | null = null;
          try {
            const v = brandKitSchema.safeParse(JSON.parse(r.stdout.toString('utf8')));
            if (!v.success) detail = v.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || '/'}: ${i.message}`).join('; ');
          } catch (e) { detail = (e as Error).message.slice(0, 200); }
          if (detail !== null) problem(s.brandKitInvalid({ detail }));
        }

        if (problems.length > 0) throw this.refused(locale, problems);

        // Locks, then busy creatives.
        const scopes = [...new Set([...touched.filter((c) => creatives.get(c)), ...(brand ? [PROJECT_LOCK_SCOPE] : [])])];
        if (body.dryRun) this.deps.plugin.assertNotLocked(project.projectSlug, scopes);
        else this.deps.plugin.assertWritable(project.projectSlug, scopes);
        if (touched.some((c) => creatives.get(c) && creativeBusy(this.deps.turns, this.deps.queue, refOf(c)))) throw new CodedError(409, s.busy, 'sync-busy');

        const versions = planned.map((p) => ({ creative: p.slug, version: p.n }));
        if (body.dryRun) return { head: body.base, versions, changed };
        return await this.apply(project, body, locale, { gitDir, staging, planned, writes, changed, versions, presets });
      } finally {
        await rm(staging, { recursive: true, force: true }).catch(() => {});
      }
    });
  }

  /**
   * Undoes a sync that failed after its first write (Review Focus 3): every new `outputs/v<n>/` removed, the branch moved
   * back to `base` while HEAD is still this sync's last commit, and the written files plus each versioned creative's records
   * (`versions.json`, `creative.json`, `conversation.jsonl`) brought back to `base`. Best effort: a step that fails does not
   * stop the others; the sync's own error is what the caller answers.
   */
  private async rollback(project: ProjectRef, body: SyncBody, planned: Planned[], written: string[], ours: string | null): Promise<void> {
    const { projectDir } = project;
    for (const p of planned) {
      const vdir = p.store.outputsDir(p.slug, p.n);
      const st = await lstat(vdir).catch(() => null);
      if (st) await rm(vdir, st.isDirectory() ? { recursive: true, force: true } : { force: true }).catch(() => {});
    }
    if (ours !== null) await this.deps.git.resetIfHead(projectDir, ours, body.base).catch(() => false);
    const records = planned.flatMap((p) => ['versions.json', 'creative.json', 'conversation.jsonl'].map((f) => `creatives/${p.slug}/${f}`));
    const paths = [...written, ...records];
    if (paths.length > 0) await this.deps.git.restoreFiles(projectDir, body.base, paths).catch(() => {});
  }

  private refused(locale: Locale, problems: string[]): CodedError {
    const err = new CodedError(422, messages(locale).sync.problems({ count: problems.length }), 'sync-problems');
    err.problems = problems.slice(0, MAX_PROBLEMS);
    return err;
  }

  private async apply(project: ProjectRef, body: SyncBody, locale: Locale, o: {
    gitDir: string; staging: string; planned: Planned[]; writes: Change[]; changed: string[]; versions: SyncResult['versions']; presets: FormatPreset[];
  }): Promise<SyncResult> {
    const m = messages(locale);
    const person = this.deps.plugin.person();
    const { projectDir } = project;
    const written: Change[] = [];
    const saved = new Map<string, Awaited<ReturnType<CreativeTurnService['finishCompositions']>>>();
    /** The last commit this sync made (HEAD while nothing else committed meanwhile). */
    let ours: string | null = null;
    let commit: string | null = null;
    try {
      // work/ and brand/ files, in place (through real folders and a temp file renamed into place).
      for (const c of o.writes) {
        const segs = c.path.split('/');
        const name = segs.pop()!;
        written.push(c);
        if (c.deleted) {
          // Only through real folders, never creating one.
          if ((await isRealDirChain(projectDir, segs)) !== 'ok') continue;
          const file = join(projectDir, ...segs, name);
          const st = await lstat(file).catch(() => null);
          if (st && !st.isDirectory()) await rm(file, { force: true });
          continue;
        }
        const dir = await realDirChain(projectDir, segs);
        if (!dir) throw new Error(`${segs.join('/')} is not a folder of the project`);
        const ok = await writeThroughTemp(dir, name, (temp) => blobTo(o.gitDir, c.dstSha, temp));
        if (!ok) throw new Error(`${c.path} could not be written`);
      }
      // Each creative's new version: the checked folders moved in, normalised, then finished as a direct save.
      for (const p of o.planned) {
        const creativeDir = p.store.dir(p.slug);
        await this.deps.turns.clearStaleOutputs(p.store, p.slug, p.n, p.versions);
        await versionDirReady(creativeDir, p.n);
        const comps = await realDirChain(creativeDir, ['outputs', `v${p.n}`, 'compositions']);
        if (!comps) throw new Error(`outputs/v${p.n}/compositions is not a folder of the creative`);
        for (const format of p.files.keys()) {
          await rename(join(o.staging, p.slug, 'outputs', `v${p.n}`, 'compositions', format), join(comps, format));
          await writeNormalized(join(comps, format));
        }
        const label = (id: string) => formatDisplayName(o.presets, id, locale, p.creative.brief.formatLabels);
        saved.set(p.slug, await this.deps.turns.finishCompositions(p.ref, p.store,
          { creative: p.creative, targets: [...p.files.keys()].sort(), carried: p.carried, carriedComps: p.carriedComps, links: p.links },
          o.presets, p.latest, p.n, label, locale, { direct: true }));
      }
      commit = await this.deps.git.commitAll(projectDir, `Claude Code (${person.name}): ${body.message}`, { headWhenClean: true, author: person });
      if (commit !== null && commit !== body.base) ours = commit;

      // The versions, recorded as a direct save records its own.
      for (const p of o.planned) {
        const r = saved.get(p.slug)!;
        const status = r.problems.length === 0 ? 'complete' : 'incomplete';
        await p.store.appendVersion(p.slug, {
          n: p.n, commit, sessionId: p.creative.resumeFrom?.sessionId ?? p.latest?.sessionId ?? null, status, createdAt: now(),
          request: body.message, outputs: r.outputs, problems: r.problems, tools: [], renderCommand: null, basedOn: p.latest?.n ?? null,
          compositions: r.compositions, origin: 'local', author: person.name, ...(r.localizations ? { localizations: r.localizations } : {}),
        });
        await p.store.appendConversation(p.slug, { type: 'version', at: now(), n: p.n, status });
        await this.deps.turns.versionSaved(p.ref, p.n, null);
        const resumeFrom = p.creative.resumeFrom ? { version: p.n, sessionId: p.creative.resumeFrom.sessionId } : null;
        await p.store.update(p.slug, { status: status === 'complete' ? 'ready' : 'incomplete', error: null, resumeFrom });
      }

      if (o.planned.length > 0) {
        // The versions' records, committed by the person too.
        const state = await this.deps.git.commitAll(projectDir, `Claude Code (${person.name}): ${body.message} · ${m.sync.stateCommit}`, { author: person });
        if (state !== null) ours = state;
      }
    } catch (err) {
      await this.rollback(project, body, o.planned, written.map((c) => c.path), ours);
      throw err;
    }
    for (const p of o.planned) {
      this.deps.turns.changed(p.ref);
      this.deps.turns.storyboardsLater(p.ref, p.store, p.n);
    }
    const scopes = o.planned.map((p) => p.slug);
    if (scopes.length > 0) this.deps.plugin.released(project.projectSlug, scopes);
    this.deps.plugin.synced(project.projectSlug, { changed: o.changed.slice(0, AUDIT_PATHS), versions: o.versions });
    return { head: (await this.deps.git.headOf(projectDir)) ?? commit ?? body.base, versions: o.versions, changed: o.changed };
  }
}
