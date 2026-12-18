import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { lstat, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { effectiveLinks, messages, PROJECT_LOCK_SCOPE, type Locale, type VersionEntry } from '@motion-studio/shared';
import { currentLocale } from '../i18n.ts';
import { KeyedMutex } from '../keyed-mutex.ts';
import type { MediaTools } from '../media/media-tools.ts';
import { CodedError, WorkspaceError } from '../workspace-store.ts';
import { copyFileNoFollow, isRealDirChain, realDirChain, writeThroughTemp } from './core-files.ts';
import { CreativeStore, isCreativeFolderShape } from './creative-store.ts';
import type { ApplyProblem, ApplyRefusal, LocalSyncService, ProjectRef } from './local-sync.ts';

/**
 * Remote MCP (spec §5.5): a person's draft, the files their own Claude edits on the server before saving them as a version.
 *
 * - Where: `<project>/.studio/drafts/<userId>/<creative slug | @project>/` (never in git: `LOCAL_EXCLUDES`). One draft per
 *   person per creative, plus one of the brand (`@project`). The owner is always the acting person: the routes never take it
 *   from the request.
 * - Seeded by `open` from the latest version's own compositions of the asked primary formats (`compositions/<format>/**`) and
 *   the creative's `work/` (but `work/editor/`, `work/tmp/`); a brand draft from `brand/brand-kit.json` and
 *   `brand/guidelines.md`. `draft.json` keeps the base version and the sha256 of every seeded file.
 * - Paths: relative, `/`-separated, no `..`, `.`, empty segment, backslash, NUL or absolute path; writable under
 *   `compositions/<a format of the draft>/**` and `work/**` (but `work/editor/**`, `work/tmp/**`), or the two brand files in a
 *   brand draft. A link anywhere on the path (planted in the draft) refuses the call. One write ≤ 5 MiB; the draft ≤ 500 MiB.
 * - Conflicts (`rebase`, `save`): a unit (a format's composition as a whole, or one `work/` or brand file) the person changed
 *   since the seed **and** that changed on the server since the seed is a conflict, unless `overwrite` names it (a format id
 *   or a draft path: the draft's side is kept), `takeServer` names it (same units: the server's side replaces the draft's,
 *   the person's edit to it is dropped) or both sides made the same change. A unit in both lists is refused
 *   (`draft-both-sides`). A unit only the server changed follows the server; one only the draft changed is kept. A rebase
 *   records the server's state as the new seed.
 * - `save` makes the version through `LocalSyncService.applyVersion` (`origin: 'mcp'`), then deletes the draft. Drafts untouched
 *   for 14 days are deleted by the daily sweep.
 */

const MiB = 1024 * 1024;
const DAY = 86_400_000;
/** Drafts untouched this long are deleted (spec §5.5). */
export const DRAFT_MAX_IDLE_MS = 14 * DAY;

export const DRAFT_LIMITS = {
  /** One `write` (text or decoded base64), an `edit`'s result, a `composition.json`. */
  fileBytes: 5 * MiB,
  /** The whole draft. */
  maxTotalBytes: 500 * MiB,
  /** Most files walked in one draft or seeded folder. */
  files: 20_000,
} as const;
export type DraftLimits = { -readonly [K in keyof typeof DRAFT_LIMITS]: number };

/** A read's size above which no range was asked: the metadata only. */
const READ_WHOLE_MAX = 5 * MiB;
/** The long side an image read is brought down to (when asked). */
export const IMAGE_MAX_SIDE = 1568;
const META = 'draft.json';
const BRAND_FILES = ['brand/brand-kit.json', 'brand/guidelines.md'] as const;
const USER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface DraftOwner { userId: string; name: string; email?: string }
export interface DraftFile { path: string; size: number; changed: boolean }
export interface DraftView { target: string; base: number; formats: string[]; files: DraftFile[] }
/** A problem of the draft: where (a format id or a draft path) and what. */
export type Problem = ApplyProblem;
/** What a rebase does: the conflicts, the units taken from the server, the server's state and latest version. */
interface RebasePlan { conflicts: string[]; follow: string[]; server: Map<string, string>; latest: number; latestEntry: VersionEntry | undefined }
interface DraftMeta { base: number; seeded: Record<string, string>; formats: string[]; openedAt: number; touchedAt: number }

export type DraftCode =
  | 'path-refused' | 'not-found' | 'draft-missing' | 'draft-file-missing' | 'draft-file-too-large' | 'draft-too-large'
  | 'edit-not-unique' | 'draft-not-text' | 'draft-content' | 'format-not-primary' | 'draft-asset-missing' | 'draft-nothing'
  | 'draft-both-sides' | 'draft-exists' | 'version-missing';

const STATUS: Record<DraftCode, 400 | 404 | 409 | 413 | 422> = {
  'path-refused': 400, 'not-found': 404, 'draft-missing': 404, 'draft-file-missing': 404, 'draft-file-too-large': 413,
  'draft-too-large': 413, 'edit-not-unique': 422, 'draft-not-text': 422, 'draft-content': 400, 'format-not-primary': 400,
  'draft-asset-missing': 404, 'draft-nothing': 409, 'draft-both-sides': 400, 'draft-exists': 409, 'version-missing': 404,
};

/** A draft's refusal: its code is the answer's `code`, its text translated. */
export class DraftError extends CodedError {
  constructor(code: DraftCode, p: { path?: string; count?: number; format?: string } = {}, locale: Locale = currentLocale()) {
    const m = messages(locale);
    const d = m.drafts;
    const path = p.path ?? '';
    const text: Record<DraftCode, () => string> = {
      'path-refused': () => d.pathRefused({ path }),
      'not-found': () => m.errors.notFound,
      'draft-missing': () => d.missing,
      'draft-file-missing': () => d.fileMissing({ path }),
      'draft-file-too-large': () => d.fileTooLarge({ maxMb: DRAFT_LIMITS.fileBytes / MiB }),
      'draft-too-large': () => d.tooLarge({ maxMb: DRAFT_LIMITS.maxTotalBytes / MiB }),
      'edit-not-unique': () => d.editNotUnique({ path, count: p.count ?? 0 }),
      'draft-not-text': () => d.notText({ path }),
      'draft-content': () => d.content,
      'format-not-primary': () => d.notPrimary({ format: p.format ?? '' }),
      'draft-asset-missing': () => d.assetMissing({ path }),
      'draft-nothing': () => d.nothing,
      'draft-both-sides': () => d.bothSides({ unit: path }),
      'draft-exists': () => d.exists,
      'version-missing': () => d.versionMissing({ version: p.count ?? 0 }),
    };
    super(STATUS[code], text[code](), code);
    this.name = 'DraftError';
  }
}

/** A path as a refusal shows it: bounded, NUL visible. */
const shown = (path: unknown) => (typeof path === 'string' ? path.slice(0, 200).replace(/\0/g, '\\0') : '');

const TEXT_TYPES: Record<string, string> = {
  '.json': 'application/json', '.md': 'text/markdown', '.txt': 'text/plain', '.html': 'text/html', '.htm': 'text/html',
  '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml', '.csv': 'text/csv',
  '.xml': 'application/xml', '.srt': 'text/plain', '.vtt': 'text/vtt', '.yaml': 'text/yaml', '.yml': 'text/yaml',
};
const BINARY_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.pdf': 'application/pdf',
};
const mimeOf = (path: string) => TEXT_TYPES[extname(path).toLowerCase()] ?? BINARY_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream';
const isTextPath = (path: string) => Object.hasOwn(TEXT_TYPES, extname(path).toLowerCase());
const SCALABLE_IMAGES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** UTF-8 text with no NUL, or null. */
function asText(buf: Buffer): string | null {
  if (buf.includes(0)) return null;
  const text = buf.toString('utf8');
  return Buffer.byteLength(text) === buf.length && !text.includes('�') ? text : null;
}

async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest('hex');
}

/**
 * The regular files under `dir` (relative `/` paths → size), walked through real folders only (links and anything else
 * skipped). `skip(rel)`: a folder left out. Throws `draft-too-large` past the file count.
 */
async function walk(dir: string, skip: (rel: string) => boolean = () => false): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const go = async (abs: string, rel: string) => {
    for (const name of (await readdir(abs).catch(() => [] as string[])).sort()) {
      const r = rel ? `${rel}/${name}` : name;
      const st = await lstat(join(abs, name)).catch(() => null);
      if (!st) continue;
      if (st.isDirectory()) { if (!skip(r)) await go(join(abs, name), r); continue; }
      if (!st.isFile()) continue;
      out.set(r, st.size);
      if (out.size > DRAFT_LIMITS.files) throw new DraftError('draft-too-large');
    }
  };
  const st = await lstat(dir).catch(() => null);
  if (st?.isDirectory()) await go(dir, '');
  return out;
}

/** `rel → sha256` of the regular files under `dir` (as `walk`), each key prefixed by `prefix`. */
async function hashes(dir: string, prefix: string, skip?: (rel: string) => boolean): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const rel of (await walk(dir, skip)).keys()) out.set(`${prefix}${rel}`, await sha256File(join(dir, ...rel.split('/'))));
  return out;
}

/** `work/editor/` and `work/tmp/` (any case) are the editor's and the agent's: never in a draft. */
const workSkip = (rel: string) => !rel.includes('/') && (rel.toLowerCase() === 'editor' || rel.toLowerCase() === 'tmp');

/** The unit of a draft path a conflict is about: a format (its whole composition) or the file itself. */
const unitOf = (path: string) => (path.startsWith('compositions/') ? path.split('/')[1]! : path);
const isFormatUnit = (unit: string) => !unit.includes('/');

function pick(map: ReadonlyMap<string, string>, unit: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of map) if (unitOf(k) === unit) out.set(k, v);
  return out;
}
function same(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

export interface DraftServiceDeps {
  applyVersion: LocalSyncService['applyVersion'];
  now: () => number;
  /** Image reads brought down to IMAGE_MAX_SIDE; absent or unavailable: sent as they are. */
  media?: MediaTools;
  /** Test seam: smaller limits. */
  limits?: Partial<DraftLimits>;
}

export class DraftService {
  private readonly mutex = new KeyedMutex();
  private readonly limits: DraftLimits;

  constructor(private readonly deps: DraftServiceDeps) {
    this.limits = { ...DRAFT_LIMITS, ...deps.limits };
  }

  /** The draft's folder (absolute), whether it exists or not. Task 5 (preview) serves it. */
  dir(p: ProjectRef, owner: Pick<DraftOwner, 'userId'>, target: string): string {
    if (!USER_ID_RE.test(owner.userId) || !(target === PROJECT_LOCK_SCOPE || isCreativeFolderShape(target))) {
      throw new DraftError('path-refused', { path: shown(target) });
    }
    return join(p.projectDir, '.studio', 'drafts', owner.userId, target);
  }

  /**
   * Opens the person's draft of `target`, seeding it when it does not exist (see the module comment). Re-opening returns it;
   * `formats` it lacks are added, seeded from its base. `fromVersion` (decision 2246, a new creative draft only): the
   * compositions are that version's, while the base and the seeded hashes stay the latest version's, so the draft holds
   * that version as the person's change: the save makes the next version, and a colleague's change since is a conflict.
   */
  open(p: ProjectRef, owner: DraftOwner, target: string, formats?: string[], fromVersion?: number): Promise<DraftView> {
    const dir = this.dir(p, owner, target);
    return this.mutex.run(dir, async () => {
      const existing = await this.readMeta(dir);
      if (existing && fromVersion !== undefined) throw new DraftError('draft-exists');
      if (existing) {
        const extra = (formats ?? []).filter((f) => !existing.formats.includes(f));
        if (extra.length > 0 && target !== PROJECT_LOCK_SCOPE) {
          const { primaries, versions } = await this.creativeOf(p, target);
          for (const f of extra) if (!primaries.includes(f)) throw new DraftError('format-not-primary', { format: f });
          const seeded = await this.seedFormats(p, target, dir, versions.find((v) => v.n === existing.base), extra);
          existing.formats.push(...extra);
          Object.assign(existing.seeded, Object.fromEntries(seeded));
        }
        existing.touchedAt = this.deps.now();
        await this.writeMeta(dir, existing);
        return this.view(dir, target, existing);
      }
      const made = await realDirChain(p.projectDir, ['.studio', 'drafts', owner.userId, target]);
      if (!made) throw new DraftError('path-refused', { path: target });
      try {
        const seeded = new Map<string, string>();
        let base = 0;
        let draftFormats: string[] = [];
        if (target === PROJECT_LOCK_SCOPE) {
          for (const rel of BRAND_FILES) {
            const segs = rel.split('/');
            if ((await isRealDirChain(p.projectDir, segs.slice(0, -1))) !== 'ok') continue;
            const dest = await realDirChain(dir, segs.slice(0, -1));
            if (!dest) continue;
            if (await copyFileNoFollow(join(p.projectDir, ...segs), join(dest, segs.at(-1)!))) seeded.set(rel, await sha256File(join(dir, ...segs)));
          }
        } else {
          const { primaries, versions } = await this.creativeOf(p, target);
          for (const f of formats ?? []) if (!primaries.includes(f)) throw new DraftError('format-not-primary', { format: f });
          draftFormats = formats ? [...new Set(formats)] : primaries;
          const latest = versions.at(-1);
          base = latest?.n ?? 0;
          const from = fromVersion === undefined ? latest : versions.find((v) => v.n === fromVersion);
          if (fromVersion !== undefined && !from) throw new DraftError('version-missing', { count: fromVersion });
          if (from && latest && from.n !== latest.n) {
            // A format the older version lacks is seeded from the latest, so the draft never reads as its removal.
            const has = (v: VersionEntry, f: string) => v.compositions?.some((c) => c.format === f && c.followsFormat === undefined) === true;
            await this.seedFormats(p, target, dir, from, draftFormats.filter((f) => has(from, f)));
            await this.seedFormats(p, target, dir, latest, draftFormats.filter((f) => !has(from, f)));
            for (const [k, v] of await this.versionHashes(p, target, latest, draftFormats)) seeded.set(k, v);
          } else {
            for (const [k, v] of await this.seedFormats(p, target, dir, latest, draftFormats)) seeded.set(k, v);
          }
          const work = new CreativeStore(p.projectDir).dir(target);
          if ((await isRealDirChain(work, ['work'])) === 'ok') {
            await this.copyTree(join(work, 'work'), dir, ['work'], workSkip);
            for (const [k, v] of await hashes(join(dir, 'work'), 'work/')) seeded.set(k, v);
          }
        }
        if ([...(await walk(dir)).values()].reduce((a, b) => a + b, 0) > this.limits.maxTotalBytes) throw new DraftError('draft-too-large');
        const now = this.deps.now();
        const meta: DraftMeta = { base, seeded: Object.fromEntries(seeded), formats: draftFormats, openedAt: now, touchedAt: now };
        await this.writeMeta(dir, meta);
        return await this.view(dir, target, meta);
      } catch (err) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
    });
  }

  list(p: ProjectRef, owner: DraftOwner, target: string): Promise<DraftFile[]> {
    return this.withDraft(p, owner, target, async (dir, meta) => (await this.view(dir, target, meta)).files);
  }

  /**
   * A file of the draft: text (UTF-8 text types) or base64, with its type and size. `range` (bytes) for a large file; with
   * none, a file over 5 MiB answers its type and size only. `imageMaxSide`: a PNG, JPEG, WebP or GIF larger than that is sent
   * brought down to it (as JPEG), when the media tools are there.
   */
  read(p: ProjectRef, owner: DraftOwner, target: string, path: string, range?: { offset: number; length: number }, o: { imageMaxSide?: number } = {}):
    Promise<{ text?: string; base64?: string; mime: string; size: number }> {
    return this.withDraft(p, owner, target, async (dir, meta) => {
      const file = await this.existing(dir, meta, target, path);
      const size = (await lstat(file)).size;
      const mime = mimeOf(path);
      if (!range && o.imageMaxSide !== undefined && SCALABLE_IMAGES.has(mime)) {
        const small = await this.smaller(file, o.imageMaxSide);
        if (small) return { base64: small.toString('base64'), mime: 'image/jpeg', size };
      }
      if (!range && size > READ_WHOLE_MAX) return { mime, size };
      const offset = Math.max(0, Math.min(range?.offset ?? 0, size));
      const length = Math.max(0, Math.min(range?.length ?? size, READ_WHOLE_MAX, size - offset));
      const buf = await readNoFollow(file, offset, length);
      if (isTextPath(path)) return { text: buf.toString('utf8'), mime, size };
      return { base64: buf.toString('base64'), mime, size };
    });
  }

  write(p: ProjectRef, owner: DraftOwner, target: string, path: string, content: { text?: string; base64?: string }): Promise<void> {
    return this.withDraft(p, owner, target, async (dir, meta) => {
      const segs = draftPath(path, target, meta.formats);
      const has = (x: unknown) => typeof x === 'string';
      if (has(content.text) === has(content.base64)) throw new DraftError('draft-content');
      let bytes: Buffer;
      if (typeof content.text === 'string') {
        if (Buffer.byteLength(content.text) > this.limits.fileBytes) throw new DraftError('draft-file-too-large');
        bytes = Buffer.from(content.text, 'utf8');
      } else {
        const b64 = content.base64!.replace(/\s+/g, '');
        if (b64.length > Math.ceil(this.limits.fileBytes / 3) * 4 + 4) throw new DraftError('draft-file-too-large');
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new DraftError('draft-content');
        bytes = Buffer.from(b64, 'base64');
        if (bytes.length > this.limits.fileBytes) throw new DraftError('draft-file-too-large');
      }
      await this.put(dir, segs, path, bytes);
    });
  }

  edit(p: ProjectRef, owner: DraftOwner, target: string, path: string, oldText: string, newText: string): Promise<void> {
    return this.withDraft(p, owner, target, async (dir, meta) => {
      const segs = draftPath(path, target, meta.formats);
      if (typeof oldText !== 'string' || oldText === '' || typeof newText !== 'string') throw new DraftError('draft-content');
      const file = await this.existing(dir, meta, target, path);
      const size = (await lstat(file)).size;
      if (size > this.limits.fileBytes) throw new DraftError('draft-file-too-large');
      const text = asText(await readNoFollow(file, 0, size));
      if (text === null) throw new DraftError('draft-not-text', { path: shown(path) });
      let count = 0;
      for (let at = text.indexOf(oldText); at >= 0 && count < 2; at = text.indexOf(oldText, at + 1)) count++;
      if (count !== 1) throw new DraftError('edit-not-unique', { path: shown(path), count: count === 0 ? 0 : countAll(text, oldText) });
      const next = text.replace(oldText, () => newText);
      if (Buffer.byteLength(next) > this.limits.fileBytes) throw new DraftError('draft-file-too-large');
      await this.put(dir, segs, path, Buffer.from(next, 'utf8'));
    });
  }

  remove(p: ProjectRef, owner: DraftOwner, target: string, path: string): Promise<void> {
    return this.withDraft(p, owner, target, async (dir, meta) => {
      // The brand kit is replaced, never deleted (a project always has one to read).
      if (target === PROJECT_LOCK_SCOPE && path === 'brand/brand-kit.json') throw new DraftError('path-refused', { path });
      await rm(await this.existing(dir, meta, target, path), { force: true });
    });
  }

  /** Copies a file of the project's Assets (`assetPath`, under `assets/`; a leading `assets/` is allowed) to draft path `to`. */
  copyFromAssets(p: ProjectRef, owner: DraftOwner, target: string, assetPath: string, to: string): Promise<void> {
    return this.withDraft(p, owner, target, async (dir, meta) => {
      const segs = draftPath(to, target, meta.formats);
      const rel = typeof assetPath === 'string' && assetPath.startsWith('assets/') ? assetPath.slice('assets/'.length) : assetPath;
      const from = plainSegments(rel);
      if (!from) throw new DraftError('path-refused', { path: shown(assetPath) });
      const chain = await isRealDirChain(p.projectDir, ['assets', ...from.slice(0, -1)]);
      if (chain === 'unsafe') throw new DraftError('path-refused', { path: shown(assetPath) });
      const src = join(p.projectDir, 'assets', ...from);
      const st = chain === 'ok' ? await lstat(src).catch(() => null) : null;
      if (st?.isSymbolicLink()) throw new DraftError('path-refused', { path: shown(assetPath) });
      if (!st?.isFile()) throw new DraftError('draft-asset-missing', { path: shown(assetPath) });
      await this.assertRoom(dir, segs, st.size);
      const parent = await this.parentOf(dir, segs, to);
      const ok = await writeThroughTemp(parent, segs.at(-1)!, (temp) => copyFileNoFollow(src, temp));
      if (!ok) throw new DraftError('draft-asset-missing', { path: shown(assetPath) });
    });
  }

  /** The checks a version gets (`applyVersion` as a dry run) on what the draft changed. */
  validate(p: ProjectRef, owner: DraftOwner, target: string): Promise<{ ok: boolean; problems: Problem[] }> {
    return this.withDraft(p, owner, target, async (dir, meta) => {
      const draft = await this.draftHashes(dir);
      const seeded = new Map(Object.entries(meta.seeded));
      const units = [...new Set([...seeded.keys(), ...draft.keys()].map(unitOf))].filter((u) => !same(pick(seeded, u), pick(draft, u)));
      if (units.length === 0) return { ok: true, problems: [] };
      const problems = await this.withStaging(p, dir, target, units, draft, async (input) => {
        try {
          await this.deps.applyVersion(p, { ...input, message: 'validate', person: { name: owner.name, email: emailOf(owner) }, dryRun: true });
          return [];
        } catch (err) { return problemsOf(err); }
      });
      return { ok: problems.length === 0, problems };
    });
  }

  /** Moves the draft onto the latest version (see the module comment): `{ conflicts }`, empty once done. */
  rebase(p: ProjectRef, owner: DraftOwner, target: string, overwrite: string[] = [], takeServer: string[] = []): Promise<{ conflicts: string[] }> {
    return this.withDraft(p, owner, target, async (dir, meta) => {
      const plan = await this.plan(p, dir, target, meta, overwrite, takeServer);
      if (plan.conflicts.length > 0) return { conflicts: plan.conflicts };
      await this.follow(p, dir, target, meta, plan);
      return { conflicts: [] };
    });
  }

  /**
   * Saves the draft as the next version (spec §5.5): moved onto the latest version first (conflicts refuse, nothing
   * changes), checked, then made by `applyVersion` (`origin: 'mcp'`, by the person); the draft is then deleted. A brand
   * draft makes no version: `{ version: 0, created: false }`; nor does a draft that changed `work/` files only
   * (`{ version: <latest>, created: false }`). Nothing changed: `draft-nothing`.
   */
  save(p: ProjectRef, owner: DraftOwner, target: string, message: string, overwrite: string[] = [], takeServer: string[] = []):
    Promise<{ version: number; created: boolean } | { conflicts: string[] } | { problems: Problem[] }> {
    return this.withDraft(p, owner, target, async (dir, meta) => {
      const plan = await this.plan(p, dir, target, meta, overwrite, takeServer);
      if (plan.conflicts.length > 0) return { conflicts: plan.conflicts };
      await this.follow(p, dir, target, meta, plan);
      const draft = await this.draftHashes(dir);
      const units = [...new Set([...plan.server.keys(), ...draft.keys()].map(unitOf))].filter((u) => !same(pick(plan.server, u), pick(draft, u)));
      if (units.length === 0) throw new DraftError('draft-nothing');
      const out = await this.withStaging(p, dir, target, units, draft, async (input): Promise<{ version: number; created: boolean } | { problems: Problem[] }> => {
        try {
          const made = await this.deps.applyVersion(p, { ...input, message, person: { name: owner.name, email: emailOf(owner) }, expectLatest: plan.latest });
          return { version: made.version, created: made.created === true };
        } catch (err) {
          const problems = problemsOf(err);
          if (problems.length > 0) return { problems };
          throw err;
        }
      });
      if ('version' in out) await rm(dir, { recursive: true, force: true });
      return out;
    });
  }

  discard(p: ProjectRef, owner: DraftOwner, target: string): Promise<void> {
    const dir = this.dir(p, owner, target);
    return this.mutex.run(dir, () => rm(dir, { recursive: true, force: true }));
  }

  /** Deletes the project's drafts untouched for `olderThanMs` (see `sweepDrafts`); answers how many. */
  sweep(projectDir: string, olderThanMs = DRAFT_MAX_IDLE_MS): Promise<number> {
    return sweepDrafts(projectDir, { now: this.deps.now(), olderThanMs });
  }

  // ---- internals ----

  /** Runs `fn` on the person's existing draft (under its mutex), then records the activity. None: `draft-missing`. */
  private withDraft<T>(p: ProjectRef, owner: DraftOwner, target: string, fn: (dir: string, meta: DraftMeta) => Promise<T>): Promise<T> {
    const dir = this.dir(p, owner, target);
    return this.mutex.run(dir, async () => {
      if ((await isRealDirChain(p.projectDir, ['.studio', 'drafts', owner.userId, target])) !== 'ok') throw new DraftError('draft-missing');
      const meta = await this.readMeta(dir);
      if (!meta) throw new DraftError('draft-missing');
      const out = await fn(dir, meta);
      if (await lstat(dir).catch(() => null)) {
        meta.touchedAt = this.deps.now();
        await this.writeMeta(dir, meta);
      }
      return out;
    });
  }

  private readMeta(dir: string): Promise<DraftMeta | null> { return readMetaFile(dir); }

  private async writeMeta(dir: string, meta: DraftMeta): Promise<void> {
    const ok = await writeThroughTemp(dir, META, async (temp) => { await writeFile(temp, JSON.stringify(meta), { flag: 'wx' }); return true; });
    if (!ok) throw new Error('draft.json could not be written');
  }

  /** The creative's primary formats (its brief's, without the followers) and versions. Unknown: `not-found`. */
  private async creativeOf(p: ProjectRef, slug: string): Promise<{ primaries: string[]; versions: VersionEntry[] }> {
    const store = new CreativeStore(p.projectDir);
    const creative = await store.get(slug).catch((err: unknown) => {
      if (err instanceof WorkspaceError && (err.status === 404 || err.status === 400)) throw new DraftError('not-found');
      throw err;
    });
    const links = effectiveLinks(creative.brief.links, creative.brief.formats);
    return { primaries: creative.brief.formats.filter((f) => !Object.hasOwn(links, f)), versions: await store.readVersions(slug) };
  }

  /** `version`'s own compositions of `formats`, copied into the draft; their hashes (draft paths). */
  /** The sha256 of every file of `version`'s compositions of `formats`, keyed as the draft names them (nothing copied). */
  private async versionHashes(p: ProjectRef, slug: string, version: VersionEntry, formats: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const creativeDir = new CreativeStore(p.projectDir).dir(slug);
    for (const f of formats) {
      const entry = version.compositions?.find((c) => c.format === f && c.followsFormat === undefined);
      if (!entry) continue;
      const rels = ['outputs', `v${version.n}`, ...entry.dir.split('/')];
      if ((await isRealDirChain(creativeDir, rels)) !== 'ok') continue;
      for (const [k, v] of await hashes(join(creativeDir, ...rels), `compositions/${f}/`)) out.set(k, v);
    }
    return out;
  }

  private async seedFormats(p: ProjectRef, slug: string, dir: string, version: VersionEntry | undefined, formats: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!version) return out;
    const creativeDir = new CreativeStore(p.projectDir).dir(slug);
    for (const f of formats) {
      const entry = version.compositions?.find((c) => c.format === f && c.followsFormat === undefined);
      if (!entry) continue;
      const rels = ['outputs', `v${version.n}`, ...entry.dir.split('/')];
      if ((await isRealDirChain(creativeDir, rels)) !== 'ok') continue;
      await this.copyTree(join(creativeDir, ...rels), dir, ['compositions', f]);
      for (const [k, v] of await hashes(join(dir, 'compositions', f), `compositions/${f}/`)) out.set(k, v);
    }
    return out;
  }

  /**
   * Copies the regular files under `src` to `<dir>/<into…>/`, through real folders only (links skipped). The source's
   * folders are checked again right before each copy (`O_NOFOLLOW` guards the last component only): a folder swapped for a
   * link since the walk (`work/` is the agent's to write) refuses the copy, so nothing outside `src` is ever read.
   */
  private async copyTree(src: string, dir: string, into: string[], skip?: (rel: string) => boolean): Promise<void> {
    for (const rel of (await walk(src, skip)).keys()) {
      const segs = rel.split('/');
      await copyChecked(src, segs, async () => {
        const dest = await realDirChain(dir, [...into, ...segs.slice(0, -1)]);
        return dest ? join(dest, segs.at(-1)!) : null;
      });
    }
  }

  private async draftHashes(dir: string): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const top of ['compositions', 'work', 'brand']) for (const [k, v] of await hashes(join(dir, top), `${top}/`)) out.set(k, v);
    return out;
  }

  private async view(dir: string, target: string, meta: DraftMeta): Promise<DraftView> {
    const files: DraftFile[] = [];
    for (const top of ['compositions', 'work', 'brand']) {
      for (const [rel, size] of await walk(join(dir, top))) {
        const path = `${top}/${rel}`;
        const seeded = meta.seeded[path];
        files.push({ path, size, changed: seeded === undefined || seeded !== await sha256File(join(dir, top, ...rel.split('/'))) });
      }
    }
    // A seeded file the person deleted is a change too (listed with size 0).
    const present = new Set(files.map((f) => f.path));
    for (const path of Object.keys(meta.seeded)) if (!present.has(path)) files.push({ path, size: 0, changed: true });
    files.sort((a, b) => a.path.localeCompare(b.path));
    return { target, base: meta.base, formats: [...meta.formats], files };
  }

  /** The checked absolute path of an existing regular file of the draft (no link on the way). */
  private async existing(dir: string, meta: DraftMeta, target: string, path: string): Promise<string> {
    const segs = draftPath(path, target, meta.formats);
    const chain = await isRealDirChain(dir, segs.slice(0, -1));
    if (chain === 'unsafe') throw new DraftError('path-refused', { path: shown(path) });
    const file = join(dir, ...segs);
    const st = chain === 'ok' ? await lstat(file).catch(() => null) : null;
    if (st?.isSymbolicLink()) throw new DraftError('path-refused', { path: shown(path) });
    if (!st?.isFile()) throw new DraftError('draft-file-missing', { path: shown(path) });
    return file;
  }

  /** The real parent folder of `segs` in the draft, made when missing; a link on the way refuses. */
  private async parentOf(dir: string, segs: string[], path: string): Promise<string> {
    const parent = await realDirChain(dir, segs.slice(0, -1));
    if (!parent) throw new DraftError('path-refused', { path: shown(path) });
    const st = await lstat(join(parent, segs.at(-1)!)).catch(() => null);
    if (st && !st.isFile()) throw new DraftError('path-refused', { path: shown(path) });
    return parent;
  }

  /** The draft's total with `segs` at `size` bytes (its current size not counted twice) stays within the cap. */
  private async assertRoom(dir: string, segs: string[], size: number): Promise<void> {
    const sizes = await walk(dir);
    const rel = segs.join('/');
    let total = size;
    for (const [k, v] of sizes) if (k !== rel && k !== META) total += v;
    if (total > this.limits.maxTotalBytes) throw new DraftError('draft-too-large');
  }

  private async put(dir: string, segs: string[], path: string, bytes: Buffer): Promise<void> {
    const parent = await this.parentOf(dir, segs, path);
    await this.assertRoom(dir, segs, bytes.length);
    const ok = await writeThroughTemp(parent, segs.at(-1)!, async (temp) => { await writeFile(temp, bytes, { flag: 'wx' }); return true; });
    if (!ok) throw new DraftError('path-refused', { path: shown(path) });
  }

  /** The server's state of what the draft holds: the latest version's own compositions of its formats, `work/`, the brand files. */
  private async serverState(p: ProjectRef, target: string, meta: DraftMeta): Promise<{ latest: VersionEntry | undefined; files: Map<string, string> }> {
    const files = new Map<string, string>();
    if (target === PROJECT_LOCK_SCOPE) {
      if ((await isRealDirChain(p.projectDir, ['brand'])) === 'ok') {
        for (const rel of BRAND_FILES) {
          const file = join(p.projectDir, ...rel.split('/'));
          if ((await lstat(file).catch(() => null))?.isFile()) files.set(rel, await sha256File(file));
        }
      }
      return { latest: undefined, files };
    }
    const { versions } = await this.creativeOf(p, target);
    const latest = versions.at(-1);
    const creativeDir = new CreativeStore(p.projectDir).dir(target);
    for (const f of meta.formats) {
      const entry = latest?.compositions?.find((c) => c.format === f && c.followsFormat === undefined);
      if (!latest || !entry) continue;
      const rels = ['outputs', `v${latest.n}`, ...entry.dir.split('/')];
      if ((await isRealDirChain(creativeDir, rels)) !== 'ok') continue;
      for (const [k, v] of await hashes(join(creativeDir, ...rels), `compositions/${f}/`)) files.set(k, v);
    }
    if ((await isRealDirChain(creativeDir, ['work'])) === 'ok') {
      for (const [k, v] of await hashes(join(creativeDir, 'work'), 'work/', workSkip)) files.set(k, v);
    }
    return { latest, files };
  }

  /** The conflicts and the units to take from the server (see the module comment). */
  private async plan(p: ProjectRef, dir: string, target: string, meta: DraftMeta, overwrite: string[], takeServer: string[] = []): Promise<RebasePlan> {
    const unitSet = (xs: unknown) => new Set((Array.isArray(xs) ? xs : []).filter((x): x is string => typeof x === 'string').map(unitOf));
    const forced = unitSet(overwrite);
    const taken = unitSet(takeServer);
    const both = [...forced].find((u) => taken.has(u));
    if (both !== undefined) throw new DraftError('draft-both-sides', { path: shown(both) });
    const { latest, files: server } = await this.serverState(p, target, meta);
    const draft = await this.draftHashes(dir);
    const seeded = new Map(Object.entries(meta.seeded));
    const units = [...new Set([...seeded.keys(), ...server.keys(), ...draft.keys()].map(unitOf))].sort();
    const conflicts: string[] = [];
    const follow: string[] = [];
    for (const u of units) {
      const s = pick(seeded, u);
      const sv = pick(server, u);
      const d = pick(draft, u);
      const serverChanged = !same(s, sv);
      const draftChanged = !same(s, d);
      if (taken.has(u)) { if (!same(d, sv)) follow.push(u); continue; }
      if (serverChanged && draftChanged && !same(d, sv) && !forced.has(u)) conflicts.push(u);
      else if (serverChanged && !draftChanged) follow.push(u);
    }
    return { conflicts, follow, server, latest: latest?.n ?? 0, latestEntry: latest };
  }

  /** Takes the units only the server changed (and those `takeServer` named) into the draft, then records the server's state as the seed. */
  private async follow(p: ProjectRef, dir: string, target: string, meta: DraftMeta, plan: RebasePlan): Promise<void> {
    for (const u of plan.follow) {
      if (isFormatUnit(u)) {
        await rm(join(dir, 'compositions', u), { recursive: true, force: true });
        if (pick(plan.server, u).size > 0) await this.seedFormats(p, target, dir, plan.latestEntry, [u]);
        continue;
      }
      const segs = u.split('/');
      const draftFile = join(dir, ...segs);
      await rm(draftFile, { force: true });
      if (!plan.server.has(u)) continue;
      const root = target === PROJECT_LOCK_SCOPE ? p.projectDir : new CreativeStore(p.projectDir).dir(target);
      await copyChecked(root, segs, async () => {
        const parent = await realDirChain(dir, segs.slice(0, -1));
        return parent ? join(parent, segs.at(-1)!) : null;
      });
    }
    meta.base = plan.latest;
    meta.seeded = Object.fromEntries(plan.server);
    await this.writeMeta(dir, meta);
  }

  /**
   * Stages the changed `units` for `applyVersion`: the formats copied to a folder shaped like `outputs/v<n>` (in the
   * project's cache, removed after `fn`), the files named by their project path and read from the draft (deleted ones
   * `from: null`).
   */
  private async withStaging<T>(p: ProjectRef, dir: string, target: string, units: string[], draft: Map<string, string>,
    fn: (input: { creative: string | null; targets: string[]; staged: string | null; files: Array<{ path: string; from: string | null }>; origin: 'mcp'; locale: Locale }) => Promise<T>): Promise<T> {
    const brand = target === PROJECT_LOCK_SCOPE;
    const targets = brand ? [] : units.filter(isFormatUnit).sort();
    const files = units.filter((u) => !isFormatUnit(u)).map((u) => ({
      path: brand ? u : `creatives/${target}/${u}`,
      from: draft.has(u) ? join(dir, ...u.split('/')) : null,
    }));
    let staging: string | null = null;
    try {
      let staged: string | null = null;
      if (targets.length > 0) {
        const cache = await realDirChain(p.projectDir, ['.studio', 'cache', 'drafts']);
        if (!cache) throw new Error('.studio/cache/drafts is not a folder of the project');
        staging = await mkdtemp(join(cache, `${randomUUID().slice(0, 8)}-`));
        staged = join(staging, 'outputs', 'draft');
        for (const f of targets) {
          const into = await realDirChain(staging, ['outputs', 'draft', 'compositions', f]);
          if (!into) throw new Error('the staging folder could not be made');
          await this.copyTree(join(dir, 'compositions', f), staging, ['outputs', 'draft', 'compositions', f]);
        }
      }
      return await fn({ creative: brand ? null : target, targets, staged, files, origin: 'mcp', locale: currentLocale() });
    } finally {
      if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** `file` brought down to `maxSide` on its long side as JPEG, or null (small enough, or no media tools). */
  private smaller(file: string, maxSide: number): Promise<Buffer | null> {
    return downscaledImage(this.deps.media, file, maxSide);
  }

}

/**
 * Deletes the drafts of the project untouched for `olderThanMs` (their `draft.json`'s `touchedAt`, else the folder's time),
 * and the people's folders left empty; answers how many. Links are removed as entries, never followed. The platform runs it
 * daily on every project (spec §5.5: 14 days).
 */
export async function sweepDrafts(projectDir: string, o: { now?: number; olderThanMs?: number } = {}): Promise<number> {
  const root = join(projectDir, '.studio', 'drafts');
  if (!(await lstat(root).catch(() => null))?.isDirectory()) return 0;
  const now = o.now ?? Date.now();
  const olderThan = o.olderThanMs ?? DRAFT_MAX_IDLE_MS;
  let removed = 0;
  for (const user of await readdir(root).catch(() => [] as string[])) {
    const udir = join(root, user);
    const ust = await lstat(udir).catch(() => null);
    if (!ust) continue;
    if (!ust.isDirectory()) { await rm(udir, { force: true }).catch(() => {}); continue; }
    for (const target of await readdir(udir).catch(() => [] as string[])) {
      const dir = join(udir, target);
      const st = await lstat(dir).catch(() => null);
      if (!st) continue;
      const touched = st.isDirectory() ? (await readMetaFile(dir))?.touchedAt ?? st.mtimeMs : 0;
      if (now - touched < olderThan) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      removed++;
    }
    if ((await readdir(udir).catch(() => ['?'])).length === 0) await rm(udir, { recursive: true, force: true }).catch(() => {});
  }
  return removed;
}

/** A draft's `draft.json`, or null when missing or not one. */
async function readMetaFile(dir: string): Promise<DraftMeta | null> {
  const st = await lstat(join(dir, META)).catch(() => null);
  if (!st?.isFile() || st.size > 64 * MiB) return null;
  try {
    const m = JSON.parse(await readFile(join(dir, META), 'utf8')) as DraftMeta;
    if (typeof m.base !== 'number' || !Array.isArray(m.formats) || typeof m.seeded !== 'object' || m.seeded === null) return null;
    return { base: m.base, seeded: m.seeded, formats: m.formats.filter((f) => typeof f === 'string'), openedAt: Number(m.openedAt) || 0, touchedAt: Number(m.touchedAt) || 0 };
  } catch { return null; }
}

/** The draft path's segments when it is one the draft may hold (see the module comment), else `path-refused`. */
function draftPath(path: string, target: string, formats: readonly string[]): string[] {
  const segs = plainSegments(path);
  const refused = () => new DraftError('path-refused', { path: shown(path) });
  if (!segs) throw refused();
  if (target === PROJECT_LOCK_SCOPE) {
    if (!(BRAND_FILES as readonly string[]).includes(path)) throw refused();
    return segs;
  }
  if (segs[0] === 'compositions' && segs.length >= 3 && formats.includes(segs[1]!)) return segs;
  if (segs[0] === 'work' && segs.length >= 2) {
    const sub = segs[1]!.toLowerCase();
    if (sub !== 'editor' && sub !== 'tmp') return segs;
  }
  throw refused();
}

/** A relative `/` path's segments: none empty, `.`, `..` or `.git`; no backslash, NUL, absolute path or drive. Else null. */
function plainSegments(path: unknown): string[] | null {
  if (typeof path !== 'string' || path.length === 0 || path.length > 1024) return null;
  if (/[\\\0]/.test(path) || path.startsWith('/') || /^[A-Za-z]:/.test(path)) return null;
  const segs = path.split('/');
  return segs.some((s) => s === '' || s === '.' || s === '..' || s.toLowerCase() === '.git') ? null : segs;
}

function countAll(text: string, sub: string): number {
  let n = 0;
  for (let at = text.indexOf(sub); at >= 0; at = text.indexOf(sub, at + 1)) n++;
  return n;
}

/**
 * Copies `<root>/<segs…>` to the path `dest()` answers (null: skipped), only when every folder on the way under `root` is
 * still a real one: a folder swapped for a link refuses (`path-refused`), a folder gone meanwhile skips the file.
 */
async function copyChecked(root: string, segs: string[], dest: () => Promise<string | null>): Promise<void> {
  const chain = await isRealDirChain(root, segs.slice(0, -1));
  if (chain === 'unsafe') throw new DraftError('path-refused', { path: shown(segs.join('/')) });
  if (chain === 'missing') return;
  const to = await dest();
  if (to) await copyFileNoFollow(join(root, ...segs), to);
}

/** Reads `length` bytes at `offset` of a regular file, never through a link. */
async function readNoFollow(file: string, offset: number, length: number): Promise<Buffer> {
  const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!(await fh.stat()).isFile()) throw new Error('not a file');
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, offset);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** The person's address for the commit: theirs, else a placeholder under their id. */
const emailOf = (owner: DraftOwner) => owner.email ?? `${owner.userId}@users.motion-studio.invalid`;

/** The problems of an `applyVersion` refusal (422), else none. */
function problemsOf(err: unknown): Problem[] {
  if (!(err instanceof CodedError) || err.status !== 422) return [];
  const items = (err as ApplyRefusal).items;
  if (items && items.length > 0) return items;
  return (err.problems ?? []).map((text) => ({ where: '', text }));
}

/**
 * Remote MCP: an image (PNG, JPEG, WebP or GIF) larger than `maxSide` on its long side, brought down to it as JPEG bytes
 * (for a model to look at); null when it is not larger, or when the media tools are missing or fail. The JPEG is made in a
 * temporary folder under `tmpParent` (default: beside the file), removed after.
 */
export async function downscaledImage(media: MediaTools | undefined, file: string, maxSide: number, tmpParent: string = join(file, '..')): Promise<Buffer | null> {
  if (!media?.available) return null;
  const info = await media.probe(file).catch(() => null);
  if (!info || Math.max(info.width, info.height) <= maxSide) return null;
  const width = Math.max(2, Math.round(info.width * Math.min(1, maxSide / Math.max(info.width, info.height))));
  const tmp = await mkdtemp(join(tmpParent, '.preview-'));
  try {
    const out = join(tmp, 'image.jpg');
    if (!(await media.frame(file, out, 0, { width }).catch(() => false))) return null;
    return await readFile(out);
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}
