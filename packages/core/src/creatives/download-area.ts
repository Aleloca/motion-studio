import { randomBytes } from 'node:crypto';
import { createReadStream, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import type { ExportDownload } from '@motion-studio/shared';
import { zipSize, ZipTooLargeError, type ZipSourceEntry } from '../zip/zip-writer.ts';

/**
 * Server phase 6: the export downloads of one workspace, `<dataDir>/downloads/<workspaceId>/<downloadId>/`. An export writes
 * its files there (the folder is its `destination`); they are downloaded one by one or as a stored zip, for 24 h after the
 * export finished. Outside `workspaces/`, so never mirrored to the bucket. Each download folder holds a `meta.json` (written
 * first, so an exported file never takes that name: the export's no-overwrite rule names it `meta-2.json`) with the project it
 * was made from, its creative, the title and date the zip is named after, and when it was written.
 */

/** A download expires this long after its export finished. */
export const DOWNLOAD_TTL_MS = 24 * 60 * 60 * 1000;
const ID_RE = /^[0-9a-f]{16}$/;
const META = 'meta.json';

/** What a download was made from: the project (its slug, checked on every GET), the creative, and the zip's name parts. */
export interface DownloadInfo { project: string; creative: string; title: string; date: string }
interface Meta extends Partial<DownloadInfo> { createdAt: number; crcs?: Record<string, number> }

export interface DownloadFile { name: string; size: number }
export interface DownloadView { id: string; files: DownloadFile[]; expiresAt: number; zipBytes: number | null }

export class DownloadArea {
  constructor(readonly root: string, private readonly now: () => number = Date.now) {}

  /** A new, empty download folder (16 random hex characters), its `meta.json` already written. */
  allocate(info?: DownloadInfo): { id: string; dir: string } {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    for (;;) {
      const id = randomBytes(8).toString('hex');
      const dir = join(this.root, id);
      try { mkdirSync(dir, { mode: 0o700 }); } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw err;
      }
      this.writeMeta(dir, { ...info, createdAt: this.now() });
      return { id, dir };
    }
  }

  /**
   * The export into `id` is written: its 24 h start now, and every file's CRC is recorded (each zip download then reads the
   * files once). Returns the download as the export answers it, with the total bytes (for the audit).
   */
  async finish(id: string): Promise<{ download: ExportDownload; bytes: number }> {
    const meta = this.meta(id);
    if (!meta) throw new Error(`download ${id} is gone`);
    const dir = join(this.root, id);
    const files = walk(dir);
    const crcs: Record<string, number> = {};
    for (const f of files) {
      let crc = 0;
      for await (const chunk of createReadStream(join(dir, ...f.name.split('/')))) crc = crc32(chunk as Buffer, crc);
      crcs[f.name] = crc >>> 0;
    }
    this.writeMeta(dir, { ...meta, createdAt: this.now(), crcs });
    const view = this.list(id)!;
    return { download: { id, files: view.files.map((f) => f.name), zipBytes: view.zipBytes, expiresAt: view.expiresAt }, bytes: view.files.reduce((n, f) => n + f.size, 0) };
  }

  /** Removes a download (an export that failed or was cancelled leaves nothing behind). */
  async discard(id: string): Promise<void> {
    if (ID_RE.test(id)) await rm(join(this.root, id), { recursive: true, force: true });
  }

  /** Runs `write` into a new download folder and finishes it; the folder goes if `write` fails. */
  async stage<T>(info: DownloadInfo, write: (dir: string) => Promise<T>): Promise<{ result: T; download: ExportDownload; bytes: number }> {
    const { id, dir } = this.allocate(info);
    return this.complete(id, () => write(dir));
  }

  /** `write` (into the folder `allocate` gave `id`), then `finish`; the folder goes if either fails. */
  async complete<T>(id: string, write: () => Promise<T>): Promise<{ result: T; download: ExportDownload; bytes: number }> {
    try {
      const result = await write();
      return { result, ...(await this.finish(id)) };
    } catch (err) {
      await this.discard(id).catch(() => {});
      throw err;
    }
  }

  /** What the download was made from; null when it is unknown, expired or malformed. */
  info(id: string): (Partial<DownloadInfo> & { createdAt: number }) | null {
    const m = this.meta(id);
    return m ? { ...(m.project !== undefined ? { project: m.project } : {}), ...(m.creative !== undefined ? { creative: m.creative } : {}),
      ...(m.title !== undefined ? { title: m.title } : {}), ...(m.date !== undefined ? { date: m.date } : {}), createdAt: m.createdAt } : null;
  }

  /** The files of a download (POSIX paths inside it, sorted), when it expires, and its zip's size (null: no zip, too large). */
  list(id: string): DownloadView | null {
    const meta = this.meta(id);
    if (!meta) return null;
    const files = walk(join(this.root, id));
    let zipBytes: number | null;
    try { zipBytes = zipSize(files); } catch (err) {
      if (!(err instanceof ZipTooLargeError)) throw err;
      zipBytes = null;
    }
    return { id, files, expiresAt: meta.createdAt + DOWNLOAD_TTL_MS, zipBytes };
  }

  /** One file of a live download, by its listed name; null otherwise. */
  file(id: string, name: string): { path: string; size: number } | null {
    const view = this.list(id);
    const f = view?.files.find((x) => x.name === name);
    return f ? { path: join(this.root, id, ...f.name.split('/')), size: f.size } : null;
  }

  /** The zip's entries of a live download (with the CRCs `finish` recorded); null when it has none. */
  zipEntries(id: string): ZipSourceEntry[] | null {
    const view = this.list(id);
    if (!view || view.zipBytes === null) return null;
    const crcs = this.meta(id)?.crcs ?? {};
    const dir = join(this.root, id);
    return view.files.map((f) => {
      const path = join(dir, ...f.name.split('/'));
      const crc = crcs[f.name];
      return { name: f.name, size: f.size, mtime: lstatSync(path).mtime, open: async () => createReadStream(path), ...(crc !== undefined ? { crc } : {}) };
    });
  }

  /** Removes every expired or malformed download folder; returns how many it removed. */
  async sweep(): Promise<number> {
    let removed = 0;
    for (const name of await readdir(this.root).catch(() => [] as string[])) {
      if (!ID_RE.test(name)) continue;
      if (this.meta(name)) continue;
      // No readable meta: an expired download, or a folder whose meta is broken (judged on the folder's own age).
      const raw = this.rawMeta(name);
      if (!raw) {
        const st = await stat(join(this.root, name)).catch(() => null);
        if (st && this.now() - st.mtimeMs < DOWNLOAD_TTL_MS) continue;
      }
      try { await rm(join(this.root, name), { recursive: true, force: true }); removed++; } catch (err) {
        console.error(`Motion Studio: download ${name} was not removed: ${(err as Error).message}`);
      }
    }
    return removed;
  }

  /**
   * Service API (true deletion): removes every download made from project `project` (from one of `creatives` when given),
   * the expired ones too (their files stay on disk until the sweep). Returns how many folders it removed.
   */
  async discardFrom(project: string, creatives: readonly string[] | null = null): Promise<number> {
    let removed = 0;
    for (const name of await readdir(this.root).catch(() => [] as string[])) {
      const m = this.rawMeta(name);
      if (!m || m.project !== project || (creatives !== null && (m.creative === undefined || !creatives.includes(m.creative)))) continue;
      await rm(join(this.root, name), { recursive: true, force: true });
      removed++;
    }
    return removed;
  }

  private rawMeta(id: string): Meta | null {
    if (!ID_RE.test(id)) return null;
    try {
      const m = JSON.parse(readFileSync(join(this.root, id, META), 'utf8')) as Meta;
      return m && typeof m === 'object' && typeof m.createdAt === 'number' && Number.isFinite(m.createdAt) ? m : null;
    } catch { return null; }
  }

  /** The meta of a live download: null when unknown, malformed or expired. */
  private meta(id: string): Meta | null {
    const m = this.rawMeta(id);
    return m && this.now() < m.createdAt + DOWNLOAD_TTL_MS ? m : null;
  }

  private writeMeta(dir: string, meta: Meta): void {
    const tmp = join(dir, `.${META}.${randomBytes(4).toString('hex')}.tmp`);
    writeFileSync(tmp, JSON.stringify(meta), { mode: 0o600 });
    renameSync(tmp, join(dir, META));
  }
}

/** The regular files under `dir` (POSIX relative paths, sorted), without the download's own `meta.json`; links are left out. */
function walk(dir: string): DownloadFile[] {
  const out: DownloadFile[] = [];
  const visit = (abs: string, rel: string) => {
    for (const name of readdirSync(abs).sort()) {
      if (rel === '' && (name === META || name.startsWith(`.${META}.`))) continue;
      const st = lstatSync(join(abs, name));
      if (st.isDirectory()) visit(join(abs, name), `${rel}${name}/`);
      else if (st.isFile()) out.push({ name: `${rel}${name}`, size: st.size });
    }
  };
  visit(dir, '');
  return out;
}

/** Sweeps the downloads of every workspace (`<dataDir>/downloads/*`); returns how many it removed. */
export async function sweepDownloads(dataDir: string, now: () => number = Date.now): Promise<number> {
  const root = join(dataDir, 'downloads');
  let removed = 0;
  for (const ws of await readdir(root).catch(() => [] as string[])) removed += await new DownloadArea(join(root, ws), now).sweep();
  return removed;
}
