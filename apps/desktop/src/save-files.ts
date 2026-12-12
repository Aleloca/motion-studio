// «Salva in una cartella…» of an export download (server phase 6): the page hands the shell its download's files (each by its
// absolute URL on the server and its name in the download); the shell asks for a folder and streams every file there with
// the window's own session (its cookies), so no file passes through the page. A file is written as `<name>.part` and renamed
// once complete; an existing name is never overwritten (` (2)`, ` (3)`… before the extension).
import { constants as fsConstants, createWriteStream, type WriteStream } from 'node:fs';
import { once } from 'node:events';
import { copyFile, link, lstat, mkdir, realpath, rm, unlink } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { t } from './i18n.ts';

/** The most files one call saves (a store pack has a few dozen). */
export const MAX_SAVE_FILES = 200;
/** The longest file or folder name most file systems accept, in bytes. */
const MAX_SEGMENT_BYTES = 255;
/** Proposed when the page's folder name is not a plain name. */
const FALLBACK_FOLDER = 'Motion Studio';
/** `/api[/w/<workspace>]/projects/<slug>/downloads/<16 hex>/(files/<one encoded segment>|zip)` and nothing else. */
const DOWNLOAD_PATH = /^\/api(?:\/w\/[0-9a-f-]{36})?\/projects\/[^/]+\/downloads\/[0-9a-f]{16}\/(?:files\/[^/]+|zip)$/;

export interface SaveRequest { files: { url: string; name: string }[]; suggestedFolderName: string }
export interface SaveResult { folder: string; saved: string[] }

export interface SaveDeps {
  /** The system folder dialog, opened on `defaultPath`; null when cancelled. */
  pickFolder(defaultPath: string): Promise<string | null>;
  /** The user's Downloads folder. */
  downloadsDir: string;
  /** GET `url` with the server window's session (its cookies), stopped by `signal`. */
  fetch(url: string, signal?: AbortSignal): Promise<Response>;
  invalid(): Error;
  /** Aborts the save (the server window closed, the app quits): the file in progress leaves no `.part`. */
  signal?: AbortSignal;
  /** Tests only: runs once a file is complete, right before it is placed under its final name. */
  beforePlace?(dir: string, base: string): Promise<void> | void;
}

/** Whether `url` is one of the server's own download routes: its origin, no credentials, query or fragment. */
export function downloadUrlAllowed(url: unknown, serverOrigin: string): boolean {
  if (typeof url !== 'string' || url.length > 4096) return false;
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  return u.origin === serverOrigin && u.username === '' && u.password === '' && u.search === '' && u.hash === ''
    && !url.includes('?') && !url.includes('#') && DOWNLOAD_PATH.test(u.pathname);
}

const plainSegment = (s: string) => s !== '' && s !== '.' && s !== '..' && !/[\u0000-\u001f\u007f\\]/.test(s)
  && Buffer.byteLength(s, 'utf8') <= MAX_SEGMENT_BYTES;

/** A relative POSIX path made only of plain file names (a store pack's `pack/AppStore/x.png`): never `..`, `/x`, `a\b`. */
export function plainRelativeName(name: unknown): name is string {
  return typeof name === 'string' && name.length <= 4096 && !name.startsWith('/') && name.split('/').every(plainSegment);
}

function parse(arg: unknown, serverOrigin: string): SaveRequest | null {
  const a = arg as Partial<SaveRequest> | null;
  if (!a || typeof a !== 'object' || !Array.isArray(a.files) || a.files.length < 1 || a.files.length > MAX_SAVE_FILES) return null;
  if (typeof a.suggestedFolderName !== 'string' || a.suggestedFolderName.length > 1024) return null;
  const files: SaveRequest['files'] = [];
  for (const f of a.files as unknown[]) {
    const { url, name } = (f ?? {}) as { url?: unknown; name?: unknown };
    if (!downloadUrlAllowed(url, serverOrigin) || !plainRelativeName(name)) return null;
    files.push({ url: url as string, name });
  }
  return { files, suggestedFolderName: a.suggestedFolderName };
}

/** How many ` (n)` names are tried before giving up (a folder with thousands of copies of one name). */
const MAX_COPIES = 10_000;
const code = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code;

/** `base`, then `<stem> (2)<ext>`, `(3)`…: the names tried, in order. */
function* candidates(base: string): Generator<string> {
  yield base;
  const ext = extname(base);
  const stem = base.slice(0, base.length - ext.length);
  for (let n = 2; n <= MAX_COPIES; n++) yield `${stem} (${n})${ext}`;
}

/** The file operations of the final placement (tests replace `link` to take the copy path). */
export interface PlaceFs { link(from: string, to: string): Promise<void>; copyFile(from: string, to: string, mode: number): Promise<void> }
const realFs: PlaceFs = { link, copyFile };
/** Hard links are not available here (exFAT, some network shares): the exclusive copy is used instead. */
const NO_LINK = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS', 'EMLINK']);

/**
 * Moves the complete `part` to the first free name of `base` in `dir`, atomically exclusive: a hard link (EEXIST when the
 * name was taken, even a moment ago: the next ` (n)`), else an exclusive copy (COPYFILE_EXCL); then `part` goes. A file
 * already there is never overwritten (a plain rename would). Answers the name taken.
 */
export async function placeExclusive(part: string, dir: string, base: string, fs: PlaceFs = realFs): Promise<string> {
  let linking = true;
  for (const name of candidates(base)) {
    const target = join(dir, name);
    try {
      if (linking) {
        try {
          await fs.link(part, target);
        } catch (e) {
          if (!NO_LINK.has(code(e) ?? '')) throw e;
          linking = false;
        }
      }
      if (!linking) await fs.copyFile(part, target, fsConstants.COPYFILE_EXCL);
    } catch (e) {
      if (code(e) === 'EEXIST') continue;
      throw e;
    }
    await unlink(part).catch(() => {});
    return name;
  }
  throw new Error(t().desktop.saveNoFreeName);
}

/** Why the server refused a file: its message, with its code (the page recognises `download-expired`). */
async function refusal(res: Response): Promise<string> {
  const body = await res.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
  const text = typeof body?.error === 'string' ? body.error : `HTTP ${res.status}`;
  return typeof body?.code === 'string' ? `${text} (${body.code})` : text;
}

/** `folder/<segs…>`, each subfolder created one at a time: an existing link or file on the way is refused, never followed. */
async function subfolder(folder: string, realFolder: string, segs: string[]): Promise<string> {
  let dir = folder;
  for (const seg of segs) {
    dir = join(dir, seg);
    const st = await lstat(dir).catch(() => null);
    if (st === null) await mkdir(dir).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'EEXIST') throw e; });
    else if (!st.isDirectory()) throw new Error(t().desktop.saveOutsideFolder);
  }
  const real = await realpath(dir);
  if (real !== realFolder && !real.startsWith(realFolder + sep)) throw new Error(t().desktop.saveOutsideFolder);
  return dir;
}

/** Saves one file under `folder` (its subfolders created there, never through a link out of it); answers its saved name. */
async function saveOne(folder: string, realFolder: string, file: { url: string; name: string }, deps: SaveDeps): Promise<string> {
  const segs = file.name.split('/');
  const base = segs.pop()!;
  let part: string | null = null;
  try {
    const dir = await subfolder(folder, realFolder, segs);
    deps.signal?.throwIfAborted();
    const res = await deps.fetch(file.url, deps.signal);
    if (!res.ok) throw new Error(await refusal(res));
    // A free `.part` name (never a file of the user's), created exclusively here: only then is it ours to remove.
    let out: WriteStream | null = null;
    for (const name of candidates(`${base}.part`)) {
      const stream = createWriteStream(join(dir, name), { flags: 'wx' });
      try {
        await once(stream, 'open');
      } catch (e) {
        if (code(e) === 'EEXIST') continue;
        throw e;
      }
      part = join(dir, name);
      out = stream;
      break;
    }
    if (!out || !part) throw new Error(t().desktop.saveNoFreeName);
    const body = res.body ? Readable.fromWeb(res.body as WebReadableStream<Uint8Array>) : Readable.from([]);
    await (deps.signal ? pipeline(body, out, { signal: deps.signal }) : pipeline(body, out));
    deps.signal?.throwIfAborted();
    await deps.beforePlace?.(dir, base);
    const name = await placeExclusive(part, dir, base);
    part = null;
    return [...segs, name].join('/');
  } catch (e) {
    if (part) await rm(part, { force: true }).catch(() => {});
    throw new Error(t().desktop.saveFileFailed({ name: file.name, detail: e instanceof Error ? e.message : String(e) }));
  }
}

/**
 * `ms:save-files`: checks the request (1 to 200 files, every url a download route of `serverOrigin`, every name a plain
 * relative path), asks for the folder (`~/Downloads/<suggestedFolderName>` proposed), then saves the files one by one.
 * Null when the dialog is cancelled; a failed file removes its `.part` and throws an error naming it.
 */
export async function saveFiles(arg: unknown, serverOrigin: string, deps: SaveDeps): Promise<SaveResult | null> {
  const req = parse(arg, serverOrigin);
  if (!req) throw deps.invalid();
  const suggested = plainSegment(req.suggestedFolderName) && !req.suggestedFolderName.startsWith('.') ? req.suggestedFolderName : FALLBACK_FOLDER;
  const folder = await deps.pickFolder(join(deps.downloadsDir, suggested));
  if (!folder) return null;
  await mkdir(folder, { recursive: true });
  const realFolder = await realpath(folder);
  const saved: string[] = [];
  for (const f of req.files) {
    deps.signal?.throwIfAborted();
    saved.push(await saveOne(folder, realFolder, f, deps));
  }
  return { folder, saved };
}

/** The folders `saveFiles` returned in this run: the only ones `ms:open-saved-folder` opens. */
export function createSavedFolders(): { add(folder: string): void; has(folder: unknown): folder is string } {
  const folders = new Set<string>();
  return {
    add: (folder) => { folders.add(folder); },
    has: (folder): folder is string => typeof folder === 'string' && folders.has(folder),
  };
}

