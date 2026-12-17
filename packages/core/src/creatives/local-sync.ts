import { lstat, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  brandKitSchema, effectiveLinks, formatDisplayName, messages,
  type CreativeFile, type FormatPreset, type Locale, type VersionEntry,
} from '@motion-studio/shared';
import type { Git } from '../git.ts';
import { GitUnsafeError } from '../git-safety.ts';
import type { JobQueue } from '../jobs/job-queue.ts';
import { KeyedMutex } from '../keyed-mutex.ts';
import { ProjectQuarantinedError } from '../project-integrity.ts';
import { CodedError, WorkspaceError } from '../workspace-store.ts';
import { versionDirReady } from './carry-over.ts';
import { checkTargets, writeNormalized } from './composition-contract.ts';
import { acceptedDurationsOf, carriableComposition, type CarriedComposition } from './composition-turn.ts';
import { copyFileNoFollow, isRealDirChain, realDirChain, writeThroughTemp } from './core-files.ts';
import { CreativeStore, isCreativeFolderShape } from './creative-store.ts';
import type { CreativeRef, CreativeTurnService } from './creative-turns.ts';
import { creativeBusy } from './direct-edit.ts';

/**
 * Remote MCP (spec §5.5): `applyVersion` makes one creative's version (or the brand files) from a person's server-side
 * draft, checked like an agent turn. Under a per-project mutex and the creative's lock (`runLocked`, the one turns and
 * direct edits take): the staged compositions planned and checked (`planCreative`: primaries only, the rest of the version
 * carriable, `checkTargets` on the staged copy), the brand kit checked with `brandKitSchema`, then written (`apply`): the
 * `work/` and `brand/` files in place, the compositions moved into `outputs/v<n>/compositions/`, normalised and finished as
 * a direct save, one commit by the person, then the version (`origin: 'mcp'`, `author`, `request` = the message) and its
 * state, committed by the person too. A failure anywhere after the first write undoes it all (`rollback`).
 *
 * (Until 0.3.0 the same steps also turned a commit pushed by the local plugin into versions, `origin: 'local'`; that path
 * was retired with the plugin. Its versions keep their origin.)
 */

/** Most problems one answer lists. */
const MAX_PROBLEMS = 500;
/** Largest `brand/brand-kit.json` read for the check. */
const MAX_BRAND_KIT_BYTES = 1024 * 1024;

/**
 * The platform's side of a draft save, bound per workspace by the WorkspaceHost; every call acts for the request's actor
 * (its `AsyncLocalStorage` scope).
 */
export interface DraftPlatform {
  /** Who saves: the commit's author and the version's `author`. */
  person(): { name: string; email: string };
  /** The person's locks on these scopes are freed. */
  released(project: string, scopes: string[]): void;
}

export interface LocalSyncDeps {
  turns: CreativeTurnService;
  queue: JobQueue;
  git: Git;
  presets: () => Promise<FormatPreset[]>;
}

export interface ProjectRef { root: string; projectSlug: string; projectDir: string }

/** A creative the draft writes a version of. */
interface Planned {
  slug: string; ref: CreativeRef; store: CreativeStore; creative: CreativeFile; versions: VersionEntry[]; latest: VersionEntry | undefined; n: number;
  /** The formats of the new version (sorted), checked in `stagedDir/compositions/<format>/`. */
  targets: string[];
  /** The staged copy, shaped like `outputs/v<n>` (moved into the creative's own when applied). */
  stagedDir: string;
  carried: string[]; carriedComps: Map<string, CarriedComposition>; links: Record<string, string>;
}

/** Remote MCP: what `applyVersion` makes a version of (see there). */
export interface ApplyInput {
  /** The creative's slug; null: the brand files only. */
  creative: string | null;
  /** The formats whose compositions are in `staged`. */
  targets: string[];
  /** A folder holding `compositions/<format>/**` for each target (null with no target). */
  staged: string | null;
  /** Project paths written in place: `creatives/<creative>/work/**`, `brand/brand-kit.json`, `brand/guidelines.md`. `from`: the file to copy (never followed when a link); null deletes. */
  files: Array<{ path: string; from: string | null }>;
  /** The version's `request` and the commit's subject. */
  message: string;
  origin: 'mcp';
  /** Who saves: the commit's author and the version's `author`. */
  person: { name: string; email: string };
  locale: Locale;
  /** The latest version the caller planned on: another one is 409 `draft-behind`. */
  expectLatest?: number;
  /** Checks only: nothing is written. */
  dryRun?: boolean;
}

/** One problem of an `applyVersion` refusal: where (a format id or a project path) and what. */
export interface ApplyProblem { where: string; text: string }
/** The 422 an `applyVersion` refusal throws: `problems` as text, `items` as `ApplyProblem`s. */
export type ApplyRefusal = CodedError & { items?: ApplyProblem[] };

const now = () => new Date().toISOString();

type Kind =
  | { kind: 'brand' }
  | { kind: 'work'; creative: string }
  | { kind: 'composition'; creative: string; k: number; format: string; rel: string }
  | { kind: 'outputs'; creative: string; k: number }
  | { kind: 'managed' };

/** Where a path of the project belongs (the paths a version may change). */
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

  /** Projects a version is being saved in now (from the call to its end, dry runs included). */
  private readonly syncing = new Map<string, number>();

  isSyncing(projectDir: string): boolean { return (this.syncing.get(projectDir) ?? 0) > 0; }

  private async head(projectDir: string): Promise<string | null> {
    try {
      // `headOf` runs the checks every core git call runs: the project's quarantine and its git safety.
      return await this.deps.git.headOf(projectDir);
    } catch (err) {
      if (err instanceof ProjectQuarantinedError || err instanceof GitUnsafeError) throw new CodedError(409, err.message, 'git-unsafe');
      throw err;
    }
  }

  /**
   * One creative's new version, planned under its lock: a group's pending brief applied first, `targets` must be primaries
   * of the brief, every other primary of the latest version carriable as it is (as a direct save carries it), then the
   * target compositions, staged by `stage(n)` into a folder shaped like `outputs/v<n>` (its name may differ), checked like
   * an agent's (`checkTargets`: the brief's duration, the durations the latest version accepted). Each problem goes to
   * `problem` (or `notPrimary`); null when any was found.
   */
  private async planCreative(project: ProjectRef, store: CreativeStore, slug: string, targets: string[], presets: FormatPreset[], locale: Locale, o: {
    problem: (format: string, text: string) => void;
    notPrimary: (format: string) => void;
    stage: (n: number) => Promise<string>;
  }): Promise<Planned | null> {
    const m = messages(locale);
    const ref: CreativeRef = { ...project, creativeSlug: slug };
    // Phase 15: a brief the variant group changed meanwhile applies first (the version is checked against it).
    await this.deps.turns.applyPendingBrief(ref);
    const creative = await store.get(slug);
    const versions = await store.readVersions(slug);
    const latest = versions.at(-1);
    const n = (latest?.n ?? 0) + 1;
    const { formats } = creative.brief;
    const links = effectiveLinks(creative.brief.links, formats);
    const label = (id: string) => formatDisplayName(presets, id, locale, creative.brief.formatLabels);
    let ok = true;
    for (const f of targets) {
      if (!formats.includes(f) || Object.hasOwn(links, f)) { o.notPrimary(f); ok = false; }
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
      if (!cc) { o.problem(p, m.editor.carryFailed({ format: label(p), n: latest.n })); ok = false; continue; }
      carried.push(p);
      carriedComps.set(p, cc);
    }
    if (!ok) return null;
    const versionDir = await o.stage(n);
    const durationSec = creative.brief.durationSec;
    const check = await checkTargets({ versionDir, targets, presets, briefDurationSec: durationSec, locale, acceptedDurations: acceptedDurationsOf(latest, targets, presets, durationSec) });
    let clean = true;
    for (const f of targets) {
      for (const text of check.byFormat.get(f) ?? []) {
        const prefix = `compositions/${f}: `;
        o.problem(f, text.startsWith(prefix) ? text.slice(prefix.length) : text);
        clean = false;
      }
    }
    return clean ? { slug, ref, store, creative, versions, latest, n, targets, stagedDir: versionDir, carried, carriedComps, links } : null;
  }

  /**
   * Remote MCP (spec §5.5): a person's draft becomes a version. Under the project's mutex and the creative's lock
   * (`runLocked`):
   *
   * - `creative` (null: the brand files only) must exist and not be a discarded variant;
   * - `targets` are the formats whose compositions are staged in `staged` (`compositions/<format>/**`), planned and checked as
   *   an agent's (`planCreative`); `files` are written in place (`creatives/<creative>/work/**`, `brand/brand-kit.json` and
   *   `brand/guidelines.md`; `from: null` deletes), the brand kit checked with `brandKitSchema`;
   * - any problem: 422 `draft-problems`, with every problem (`items`: where and what);
   * - `expectLatest`: the latest version the caller planned on; another one: 409 `draft-behind`;
   * - `dryRun` answers here (the version it would make); otherwise a busy creative is 409, then `apply`.
   *
   * Locks are the caller's (the route's lock gate took the creative's or `@project`'s for the person). Answers the new
   * version's number, or the latest one when only files changed (0: no version, or a brand-only save).
   */
  applyVersion(project: ProjectRef, input: ApplyInput): Promise<{ version: number; created: boolean }> {
    const dir = project.projectDir;
    this.syncing.set(dir, (this.syncing.get(dir) ?? 0) + 1);
    return this.projects.run(dir, () => {
      const slug = input.creative;
      const ref = slug === null ? null : { ...project, creativeSlug: slug };
      return ref ? this.deps.turns.runLocked(ref, () => this.applyVersionLocked(project, input)) : this.applyVersionLocked(project, input);
    }).finally(() => {
      const left = (this.syncing.get(dir) ?? 1) - 1;
      if (left > 0) this.syncing.set(dir, left); else this.syncing.delete(dir);
    });
  }

  private async applyVersionLocked(project: ProjectRef, input: ApplyInput): Promise<{ version: number; created: boolean }> {
    const m = messages(input.locale);
    const store = new CreativeStore(project.projectDir);
    const slug = input.creative;
    const head = await this.head(project.projectDir);
    if (head === null) throw new CodedError(409, m.drafts.behind, 'draft-behind');
    // Only the files a version may change, and only the creative's own work/.
    for (const f of input.files) {
      const k = classify(f.path);
      const fits = k.kind === 'brand' ? !(f.from === null && f.path === 'brand/brand-kit.json') : k.kind === 'work' && k.creative === slug;
      if (!fits) throw new Error(`applyVersion: ${f.path} is not a file a version may change`);
    }
    let latestN = 0;
    if (slug !== null) {
      await store.get(slug); // 404 for an unknown creative
      await this.deps.turns.assertNotDiscarded({ ...project, creativeSlug: slug });
      latestN = (await store.readVersions(slug)).at(-1)?.n ?? 0;
    }
    if (input.expectLatest !== undefined && input.expectLatest !== latestN) throw new CodedError(409, m.drafts.behind, 'draft-behind');

    const items: ApplyProblem[] = [];
    const add = (where: string, text: string) => { if (!items.some((x) => x.where === where && x.text === text)) items.push({ where, text }); };
    const presets = await this.deps.presets();
    const planned: Planned[] = [];
    if (slug !== null && input.targets.length > 0) {
      if (input.staged === null) throw new Error('applyVersion: targets without a staged folder');
      const staged = input.staged;
      const plan = await this.planCreative(project, store, slug, [...input.targets].sort(), presets, input.locale, {
        problem: add, notPrimary: (format) => add(format, m.drafts.notPrimary({ format })), stage: async () => staged,
      });
      if (plan) planned.push(plan);
    }
    const kit = input.files.find((f) => f.path === 'brand/brand-kit.json' && f.from !== null);
    if (kit) {
      const raw = await readFile(kit.from!).catch(() => null);
      const detail = raw === null ? m.drafts.brandKitMissing : raw.length > MAX_BRAND_KIT_BYTES ? `> ${MAX_BRAND_KIT_BYTES / 1024} KB` : brandKitProblem(raw);
      if (detail !== null) add('brand/brand-kit.json', m.sync.brandKitInvalid({ detail }));
    }
    if (items.length > 0) {
      const err = new CodedError(422, m.drafts.problems({ count: items.length }), 'draft-problems');
      err.problems = items.slice(0, MAX_PROBLEMS).map((x) => `${x.where}: ${x.text}`);
      (err as ApplyRefusal).items = items.slice(0, MAX_PROBLEMS);
      throw err;
    }
    const version = planned[0]?.n ?? latestN;
    // A version is made only when compositions changed; `work/` or brand files alone are committed without one.
    const created = planned.length > 0;
    if (input.dryRun) return { version, created };
    if (slug !== null && creativeBusy(this.deps.turns, this.deps.queue, { ...project, creativeSlug: slug })) {
      throw new CodedError(409, m.drafts.busy, 'draft-busy');
    }
    await this.apply(project, { base: head, message: input.message, origin: input.origin, person: input.person, locale: input.locale }, {
      planned, presets,
      writes: input.files.map((f) => ({ path: f.path, deleted: f.from === null, write: (temp: string) => copyFileNoFollow(f.from!, temp) })),
    });
    return { version, created };
  }

  /**
   * Undoes a save that failed after its first write (Review Focus 3): every new `outputs/v<n>/` removed, the branch moved
   * back to `base` while HEAD is still this save's last commit, and the written files plus each versioned creative's records
   * (`versions.json`, `creative.json`, `conversation.jsonl`) brought back to `base`. Best effort: a step that fails does not
   * stop the others; the save's own error is what the caller answers.
   */
  private async rollback(project: ProjectRef, base: string, planned: Planned[], written: string[], ours: string | null): Promise<void> {
    const { projectDir } = project;
    for (const p of planned) {
      const vdir = p.store.outputsDir(p.slug, p.n);
      const st = await lstat(vdir).catch(() => null);
      if (st) await rm(vdir, st.isDirectory() ? { recursive: true, force: true } : { force: true }).catch(() => {});
    }
    if (ours !== null) await this.deps.git.resetIfHead(projectDir, ours, base).catch(() => false);
    const records = planned.flatMap((p) => ['versions.json', 'creative.json', 'conversation.jsonl'].map((f) => `creatives/${p.slug}/${f}`));
    const paths = [...written, ...records];
    if (paths.length > 0) await this.deps.git.restoreFiles(projectDir, base, paths).catch(() => {});
  }

  /**
   * The apply steps, once everything is checked: `work/` and `brand/` files written in place (each
   * through a temp file its `write` fills), each planned creative's staged compositions moved into `outputs/v<n>/`,
   * normalised and finished as a direct save; one commit by the person, then the versions (`origin`, `author`, `request`)
   * and their state, committed by the person too. Any failure until then is undone (`rollback`, back to `base`).
   */
  private async apply(project: ProjectRef, ctx: { base: string; message: string; origin: 'mcp'; person: { name: string; email: string }; locale: Locale }, o: {
    planned: Planned[]; presets: FormatPreset[]; writes: Array<{ path: string; deleted: boolean; write: (temp: string) => Promise<boolean> }>;
  }): Promise<{ commit: string | null }> {
    const m = messages(ctx.locale);
    const { person } = ctx;
    const { projectDir } = project;
    const by = `Claude (${person.name})`;
    const written: string[] = [];
    const saved = new Map<string, Awaited<ReturnType<CreativeTurnService['finishCompositions']>>>();
    /** The last commit this apply made (HEAD while nothing else committed meanwhile). */
    let ours: string | null = null;
    let commit: string | null = null;
    try {
      // work/ and brand/ files, in place (through real folders and a temp file renamed into place).
      for (const c of o.writes) {
        const segs = c.path.split('/');
        const name = segs.pop()!;
        written.push(c.path);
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
        const ok = await writeThroughTemp(dir, name, c.write);
        if (!ok) throw new Error(`${c.path} could not be written`);
      }
      // Each creative's new version: the checked folders moved in, normalised, then finished as a direct save.
      for (const p of o.planned) {
        const creativeDir = p.store.dir(p.slug);
        await this.deps.turns.clearStaleOutputs(p.store, p.slug, p.n, p.versions);
        await versionDirReady(creativeDir, p.n);
        const comps = await realDirChain(creativeDir, ['outputs', `v${p.n}`, 'compositions']);
        if (!comps) throw new Error(`outputs/v${p.n}/compositions is not a folder of the creative`);
        for (const format of p.targets) {
          await rename(join(p.stagedDir, 'compositions', format), join(comps, format));
          await writeNormalized(join(comps, format));
        }
        const label = (id: string) => formatDisplayName(o.presets, id, ctx.locale, p.creative.brief.formatLabels);
        saved.set(p.slug, await this.deps.turns.finishCompositions(p.ref, p.store,
          { creative: p.creative, targets: p.targets, carried: p.carried, carriedComps: p.carriedComps, links: p.links },
          o.presets, p.latest, p.n, label, ctx.locale, { direct: true }));
      }
      commit = await this.deps.git.commitAll(projectDir, `${by}: ${ctx.message}`, { headWhenClean: true, author: person });
      if (commit !== null && commit !== ctx.base) ours = commit;

      // The versions, recorded as a direct save records its own.
      for (const p of o.planned) {
        const r = saved.get(p.slug)!;
        const status = r.problems.length === 0 ? 'complete' : 'incomplete';
        await p.store.appendVersion(p.slug, {
          n: p.n, commit, sessionId: p.creative.resumeFrom?.sessionId ?? p.latest?.sessionId ?? null, status, createdAt: now(),
          request: ctx.message, outputs: r.outputs, problems: r.problems, tools: [], renderCommand: null, basedOn: p.latest?.n ?? null,
          compositions: r.compositions, origin: ctx.origin, author: person.name, ...(r.localizations ? { localizations: r.localizations } : {}),
        });
        await p.store.appendConversation(p.slug, { type: 'version', at: now(), n: p.n, status });
        await this.deps.turns.versionSaved(p.ref, p.n, null);
        const resumeFrom = p.creative.resumeFrom ? { version: p.n, sessionId: p.creative.resumeFrom.sessionId } : null;
        await p.store.update(p.slug, { status: status === 'complete' ? 'ready' : 'incomplete', error: null, resumeFrom });
      }

      if (o.planned.length > 0) {
        // The versions' records, committed by the person too.
        const state = await this.deps.git.commitAll(projectDir, `${by}: ${ctx.message} · ${m.sync.stateCommit}`, { author: person });
        if (state !== null) ours = state;
      }
    } catch (err) {
      await this.rollback(project, ctx.base, o.planned, written, ours);
      throw err;
    }
    for (const p of o.planned) {
      this.deps.turns.changed(p.ref);
      this.deps.turns.storyboardsLater(p.ref, p.store, p.n);
    }
    return { commit };
  }
}

/** Why `raw` is not a brand kit (the first issues), or null when it is one. */
function brandKitProblem(raw: Buffer): string | null {
  try {
    const v = brandKitSchema.safeParse(JSON.parse(raw.toString('utf8')));
    return v.success ? null : v.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || '/'}: ${i.message}`).join('; ');
  } catch (e) { return (e as Error).message.slice(0, 200); }
}
