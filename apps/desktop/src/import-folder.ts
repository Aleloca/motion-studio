// «Importa una cartella» (server phase 6): the shell zips a project folder of the local app on the fly and streams it to the
// server's import route, so the user never makes the zip by hand. The folder must look like a project (a regular
// project.json and a .git folder) before anything is read; dependencies and caches (node_modules, .venv, .cache, anywhere)
// stay out, and a symbolic link is never followed nor sent. The body is a hand-built multipart/form-data with one part
// `file` (`project.zip`), sent with the server window's session (its cookies) and the server's own Origin (the platform's
// cross-origin check refuses any other).
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { ImportResult } from '@motion-studio/shared';
import { zipSize, zipStream, ZipTooLargeError, type ZipSourceEntry } from '@motion-studio/core/zip-writer';
import { t } from './i18n.ts';

/** The platform's import limits (`IMPORT_LIMITS` in the core): the upload, and the entries of the zip. */
export const IMPORT_LIMITS = { maxBytes: 2 * 1024 ** 3, maxEntries: 200_000 };
/** Left out wherever they are: rebuildable, and never the server's (the import drops them too). */
const SKIPPED = new Set(['node_modules', '.venv', '.cache']);
/** The largest answer read from the server (an ImportResult or an error is a few hundred bytes). */
const MAX_ANSWER = 64 * 1024;
const WORKSPACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Opens a file without following a link put there after the folder was read (no such flag on Windows). */
const NO_FOLLOW = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

export type ImportFolderResult = ImportResult | { error: 'not-a-project' } | { error: 'too-large' } | { error: 'too-many-files' }
  | { error: 'failed'; message: string };

/** The part of Electron's ClientRequest this module uses: a writable body, headers, and the `response` event. */
export interface ImportRequest extends Writable {
  chunkedEncoding: boolean;
  setHeader(name: string, value: string): void;
  abort(): void;
}
type ImportResponse = Readable & { statusCode: number };

export interface FolderEntry extends ZipSourceEntry { path: string }

export const workspaceIdValid = (id: unknown): id is string => typeof id === 'string' && WORKSPACE_ID.test(id);

/** A real folder, not a link to one (checked with lstat, right before it is read). */
const realFolder = async (dir: string) => (await lstat(dir).catch(() => null))?.isDirectory() === true;

/** A project folder of the local app: itself a folder (not a link), a regular `project.json` and a `.git` folder (never links). */
export async function isProjectFolder(dir: string): Promise<boolean> {
  if (!(await realFolder(dir))) return false;
  const [file, git] = await Promise.all([lstat(join(dir, 'project.json')).catch(() => null), lstat(join(dir, '.git')).catch(() => null)]);
  return !!file?.isFile() && !!git?.isDirectory();
}

/**
 * The zip's entries for `dir`, in a stable order: regular files, and empty folders as folder entries (git needs `.git/refs`
 * even when every ref is packed). node_modules, .venv and .cache are skipped anywhere, links and special files always.
 * Null as soon as there are more than `maxEntries`.
 */
export async function projectEntries(dir: string, maxEntries = Infinity): Promise<FolderEntry[] | null> {
  const out: FolderEntry[] = [];
  const walk = async (abs: string, rel: string): Promise<boolean> => {
    // A folder that became a link since its parent was listed is not read (never followed).
    if (!(await realFolder(abs))) return true;
    const items = (await readdir(abs, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of items) {
      if (SKIPPED.has(d.name) || d.isSymbolicLink()) continue;
      const path = join(abs, d.name);
      const name = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) {
        const before = out.length;
        if (!(await walk(path, name))) return false;
        if (out.length === before) out.push({ name, path, dir: true, size: 0, mtime: (await lstat(path)).mtime, open: async () => { throw new Error('a folder'); } });
      } else if (d.isFile()) {
        const st = await lstat(path);
        if (!st.isFile()) continue;
        out.push({ name, path, size: st.size, mtime: st.mtime, open: async () => (await open(path, NO_FOLLOW)).createReadStream() });
      }
      if (out.length > maxEntries) return false;
    }
    return true;
  };
  return (await walk(dir, '')) ? out : null;
}

/** Why the archive is refused: past the byte limit, or past the entries a zip without ZIP64 holds (65 535); null when it fits. */
function archiveRefusal(entries: FolderEntry[], maxBytes: number): 'too-large' | 'too-many-files' | null {
  try {
    return zipSize(entries) > maxBytes ? 'too-large' : null;
  } catch (e) {
    if (e instanceof ZipTooLargeError) return e.reason === 'entries' ? 'too-many-files' : 'too-large';
    throw e;
  }
}

async function* list<T>(items: T[]): AsyncGenerator<T> { for (const x of items) yield x; }

/** The server's answer: its status and at most MAX_ANSWER bytes of its body. */
function answer(req: ImportRequest): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    req.once('error', reject);
    req.once('response', (res: ImportResponse) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => { if (size < MAX_ANSWER) { chunks.push(Buffer.from(c)); size += c.length; } });
      res.once('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      res.once('error', reject);
    });
  });
}

/** Waits until `req` can take more, or has failed or answered (then the caller stops writing). */
const drained = (req: ImportRequest) => new Promise<void>((resolve) => {
  const done = () => { req.off('drain', done); req.off('error', done); req.off('response', done); req.off('close', done); resolve(); };
  req.on('drain', done); req.on('error', done); req.on('response', done); req.on('close', done);
});

const isImportResult = (v: unknown): v is ImportResult => {
  const r = v as Partial<ImportResult> | null;
  return !!r && typeof r === 'object' && typeof r.slug === 'string' && typeof r.name === 'string' && typeof r.renamed === 'boolean'
    && typeof r.droppedCodebases === 'number' && typeof r.stored === 'boolean';
};

function result(status: number, text: string): ImportFolderResult {
  let body: unknown = null;
  try { body = JSON.parse(text); } catch { /* a proxy's page */ }
  if (status === 413) return { error: 'too-large' };
  if (status >= 200 && status < 300) return isImportResult(body) ? body : { error: 'failed', message: t().desktop.importBadAnswer };
  const error = (body as { error?: unknown } | null)?.error;
  return { error: 'failed', message: typeof error === 'string' && error ? error : `HTTP ${status}` };
}

/**
 * `ms:import-project-folder`: asks for the folder, checks it is a project and within the import limits, then streams its
 * zip to `POST <server>/api/w/<workspaceId>/projects/import`. Answers the server's ImportResult, `not-a-project`,
 * `too-large` (bytes), `too-many-files` (entries), `failed` with the server's (or the network's) message, or null when the dialog is cancelled.
 */
export async function importProjectFolder(o: {
  workspaceId: string;
  serverOrigin: string;
  pickFolder(): Promise<string | null>;
  /** A POST to `url` with the server window's session and its cookies (Electron's `net.request`). */
  request(url: string): ImportRequest;
  limits?: { maxBytes: number; maxEntries: number };
}): Promise<ImportFolderResult | null> {
  const limits = o.limits ?? IMPORT_LIMITS;
  const dir = await o.pickFolder();
  if (!dir) return null;
  if (!(await isProjectFolder(dir))) return { error: 'not-a-project' };
  const readFailed = (e: unknown) => ({ error: 'failed' as const, message: t().desktop.importReadFailed({ detail: e instanceof Error ? e.message : String(e) }) });
  let entries: FolderEntry[] | null;
  try {
    entries = await projectEntries(dir, limits.maxEntries);
    if (!entries) return { error: 'too-many-files' };
    const refused = archiveRefusal(entries, limits.maxBytes);
    if (refused) return { error: refused };
  } catch (e) {
    // An unreadable folder, or a name a zip cannot hold (a backslash, a control character).
    return readFailed(e);
  }

  const boundary = `----MotionStudio${randomBytes(12).toString('hex')}`;
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="project.zip"\r\nContent-Type: application/zip\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const req = o.request(`${o.serverOrigin}/api/w/${o.workspaceId}/projects/import`);
  // Electron would buffer a body without chunked encoding in memory (and Content-Length is a header it refuses).
  req.chunkedEncoding = true;
  req.setHeader('Origin', o.serverOrigin);
  req.setHeader('Content-Type', `multipart/form-data; boundary=${boundary}`);
  // Any later error (after the answer, after an abort) is already accounted for: never an uncaught `error` event.
  req.on('error', () => {});
  let answered = false;
  let failed = false;
  const reply = answer(req);
  reply.then(() => { answered = true; }, () => { failed = true; });

  try {
    if (!req.write(head)) await drained(req);
    for await (const chunk of zipStream(list(entries))) {
      if (answered || failed) break;
      if (!req.write(chunk)) await drained(req);
    }
    if (!answered && !failed) req.end(tail);
    // The server answered before the whole body was sent (a refusal): the rest is not sent.
    else try { req.abort(); } catch { /* already closed */ }
  } catch (e) {
    // A file changed or vanished while it was read: the upload stops, the server never gets a broken archive.
    try { req.abort(); } catch { /* already closed */ }
    void reply.catch(() => {});
    return readFailed(e);
  }
  try {
    const { status, text } = await reply;
    return result(status, text);
  } catch (e) {
    return { error: 'failed', message: e instanceof Error ? e.message : String(e) };
  }
}
