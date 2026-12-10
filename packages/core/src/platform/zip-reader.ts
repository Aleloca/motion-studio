import { createReadStream, constants } from 'node:fs';
import { mkdir, open, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createInflateRaw } from 'node:zlib';

/**
 * The zip archives of codebase uploads, read and extracted in Node (RF 3). No system tool is involved: what is checked is
 * exactly what is written. The structure is read strictly — one end record at the very end of the file, a central directory
 * that fills exactly the space before it (zip64 end record included), every entry's local header where the directory says
 * with the same name — so no other reader could see other entries in the same bytes.
 */

export interface ZipCheckLimits { maxBytes: number; maxEntries: number }

/** A refusal: which rule, and the entry (display form) when there is one. */
export class ZipRefusal extends Error {
  readonly kind: 'invalid' | 'unsafe' | 'encrypted' | 'too-large' | 'too-many';
  readonly entry: string;
  constructor(kind: ZipRefusal['kind'], entry = '') { super(kind); this.kind = kind; this.entry = entry; }
}

/** One entry to extract: its path segments (validated), whether it is a folder, and where its data is. */
export interface ZipItem { path: string[]; dir: boolean; method: 0 | 8; crc: number; csize: number; usize: number; dataStart: number }
export interface ZipDirectory { items: ZipItem[]; entries: number; bytes: number }

/** A central directory larger than this is refused (50,000 entries with long names fit well below). */
const MAX_CENTRAL_DIRECTORY = 64 * 1024 * 1024;
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const SIG_END64 = 0x06064b50;
const SIG_LOCATOR64 = 0x07064b50;
const CP437_HIGH = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ '; // i18n-ignore the CP437 code page, not text
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Whether a zip entry name (its raw bytes) is refused: empty, a control character, a backslash, absolute (`/…` or a drive
 * `C:`), or a `..` segment.
 */
export function unsafeZipName(raw: Buffer): boolean {
  if (raw.length === 0) return true;
  for (const b of raw) if (b < 0x20 || b === 0x7f || b === 0x5c) return true;
  const name = raw.toString('latin1');
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return true;
  return name.split('/').some((seg) => seg === '..');
}

const shown = (raw: Buffer) => raw.toString('latin1').replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 200);

/** The header name as text: UTF-8 when the entry says so (refused if it does not decode), else the CP437 code page. */
function decodeName(raw: Buffer, utf8: boolean): string {
  if (utf8) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch { throw new ZipRefusal('invalid', shown(raw)); }
  }
  let s = '';
  for (const b of raw) s += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80];
  return s;
}

/**
 * Reads and checks the whole archive structure; refuses (ZipRefusal) anything that is not a plain, unencrypted zip of
 * files and folders with safe names within the limits. See the module comment for the structure rules; per entry: stored
 * or deflated only, no encryption, no symlink or device (no type bits at all = a plain file), the header's name and its
 * Unicode Path (0x7075) both safe, the local header at its offset with the same name and flags, data before the directory.
 */
export async function readZipDirectory(file: string, limits: ZipCheckLimits): Promise<ZipDirectory> {
  const fh = await open(file, 'r');
  try {
    const size = (await fh.stat()).size;
    const read = async (pos: number, len: number): Promise<Buffer> => {
      if (!Number.isSafeInteger(pos) || pos < 0 || len < 0 || pos + len > size) throw new ZipRefusal('invalid');
      const b = Buffer.alloc(len);
      const { bytesRead } = await fh.read(b, 0, len, pos);
      if (bytesRead !== len) throw new ZipRefusal('invalid');
      return b;
    };

    // The end record: the LAST signature in the search window, which must end (with its comment) at the end of the file.
    const tailLen = Math.min(size, 22 + 0xffff);
    const tail = await read(size - tailLen, tailLen);
    let at = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === SIG_END) { at = i; break; }
    if (at < 0 || at + 22 + tail.readUInt16LE(at + 20) !== tail.length) throw new ZipRefusal('invalid');
    const endAt = size - tailLen + at;
    if (tail.readUInt16LE(at + 4) !== 0 || tail.readUInt16LE(at + 6) !== 0) throw new ZipRefusal('invalid'); // multi-disk
    const classic = { onDisk: tail.readUInt16LE(at + 8), count: tail.readUInt16LE(at + 10), cdSize: tail.readUInt32LE(at + 12), cdOffset: tail.readUInt32LE(at + 16) };
    if (classic.onDisk !== classic.count) throw new ZipRefusal('invalid');

    let count = classic.count;
    let cdSize = classic.cdSize;
    let cdOffset = classic.cdOffset;
    let cdEnd = endAt;
    // A zip64 locator right before the end record: its end record (right before the locator) is the one that counts.
    const locator = endAt >= 20 ? await read(endAt - 20, 20) : null;
    if (locator && locator.readUInt32LE(0) === SIG_LOCATOR64) {
      if (locator.readUInt32LE(4) !== 0 || locator.readUInt32LE(16) > 1) throw new ZipRefusal('invalid');
      const recAt = Number(locator.readBigUInt64LE(8));
      const rec = await read(recAt, 56);
      if (rec.readUInt32LE(0) !== SIG_END64 || recAt + 12 + Number(rec.readBigUInt64LE(4)) !== endAt - 20) throw new ZipRefusal('invalid');
      if (rec.readUInt32LE(16) !== 0 || rec.readUInt32LE(20) !== 0) throw new ZipRefusal('invalid');
      const onDisk64 = Number(rec.readBigUInt64LE(24));
      count = Number(rec.readBigUInt64LE(32));
      cdSize = Number(rec.readBigUInt64LE(40));
      cdOffset = Number(rec.readBigUInt64LE(48));
      // The classic fields are either the zip64 markers or the very same values.
      if (onDisk64 !== count
        || (classic.count !== 0xffff && classic.count !== count)
        || (classic.cdSize !== 0xffffffff && classic.cdSize !== cdSize)
        || (classic.cdOffset !== 0xffffffff && classic.cdOffset !== cdOffset)) throw new ZipRefusal('invalid');
      cdEnd = recAt;
    } else if (classic.count === 0xffff || classic.cdSize === 0xffffffff || classic.cdOffset === 0xffffffff) {
      throw new ZipRefusal('invalid');
    }
    if (count === 0) throw new ZipRefusal('invalid');
    if (count > limits.maxEntries) throw new ZipRefusal('too-many');
    if (cdSize > MAX_CENTRAL_DIRECTORY) throw new ZipRefusal('invalid');
    // The directory fills exactly the space before its end record: nothing prepended, nothing in between.
    if (cdOffset + cdSize !== cdEnd) throw new ZipRefusal('invalid');
    const cd = await read(cdOffset, cdSize);

    const items: ZipItem[] = [];
    const kinds = new Map<string, 'file' | 'dir'>();
    let pos = 0;
    let total = 0;
    for (let n = 0; n < count; n++) {
      if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== SIG_CENTRAL) throw new ZipRefusal('invalid');
      const flags = cd.readUInt16LE(pos + 8);
      const method = cd.readUInt16LE(pos + 10);
      const crc = cd.readUInt32LE(pos + 16);
      let csize = cd.readUInt32LE(pos + 20);
      let usize = cd.readUInt32LE(pos + 24);
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      const disk = cd.readUInt16LE(pos + 34);
      const attrs = cd.readUInt32LE(pos + 38);
      let offset = cd.readUInt32LE(pos + 42);
      const end = pos + 46 + nameLen + extraLen + commentLen;
      if (end > cd.length) throw new ZipRefusal('invalid');
      const raw = cd.subarray(pos + 46, pos + 46 + nameLen);
      if (unsafeZipName(raw)) throw new ZipRefusal('unsafe', shown(raw));
      if (flags & 0x1) throw new ZipRefusal('encrypted', shown(raw));
      if (method !== 0 && method !== 8) throw new ZipRefusal('invalid', shown(raw));
      const type = (attrs >>> 16) & S_IFMT;
      if (type !== 0 && type !== S_IFREG && type !== S_IFDIR) throw new ZipRefusal('unsafe', shown(raw));
      let unicode: string | null = null;
      const extra = cd.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);
      for (let e = 0; e + 4 <= extra.length;) {
        const id = extra.readUInt16LE(e);
        const len = extra.readUInt16LE(e + 2);
        const body = extra.subarray(e + 4, e + 4 + len);
        if (body.length !== len) throw new ZipRefusal('invalid');
        if (id === 0x0001) {
          // Zip64 sizes and offset, present only for the fields marked 0xFFFFFFFF, in this order.
          let k = 0;
          const next = () => { if (k + 8 > body.length) throw new ZipRefusal('invalid'); const v = Number(body.readBigUInt64LE(k)); k += 8; return v; };
          if (usize === 0xffffffff) usize = next();
          if (csize === 0xffffffff) csize = next();
          if (offset === 0xffffffff) offset = next();
        }
        if (id === 0x7075) {
          if (body.length < 5) throw new ZipRefusal('invalid');
          const u = body.subarray(5);
          if (unsafeZipName(u)) throw new ZipRefusal('unsafe', shown(u));
          // Used only when it stands for this very header name (its CRC), as the format says.
          if (body.readUInt32LE(1) === crc32(raw)) unicode = decodeName(u, true);
        }
        e += 4 + len;
      }
      if (disk !== 0 || usize > limits.maxBytes) throw new ZipRefusal(disk !== 0 ? 'invalid' : 'too-large');
      total += usize;
      if (total > limits.maxBytes) throw new ZipRefusal('too-large');
      if (method === 0 && csize !== usize) throw new ZipRefusal('invalid', shown(raw));

      const name = unicode ?? decodeName(raw, (flags & 0x800) !== 0);
      if (CONTROL.test(name) || name.includes('\\')) throw new ZipRefusal('unsafe', shown(raw));
      const path = name.split('/').filter((seg) => seg !== '' && seg !== '.');
      if (path.some((seg) => seg === '..')) throw new ZipRefusal('unsafe', shown(raw));
      const dir = name.endsWith('/') || type === S_IFDIR;
      if (dir && usize !== 0) throw new ZipRefusal('invalid', shown(raw));

      // The local header where the directory says, with the same name, flags and method; the data before the directory.
      const local = await read(offset, 30);
      if (local.readUInt32LE(0) !== SIG_LOCAL || local.readUInt16LE(26) !== nameLen) throw new ZipRefusal('invalid', shown(raw));
      if ((local.readUInt16LE(6) & 0x1) !== (flags & 0x1) || local.readUInt16LE(8) !== method) throw new ZipRefusal('invalid', shown(raw));
      if (!(await read(offset + 30, nameLen)).equals(raw)) throw new ZipRefusal('invalid', shown(raw));
      const dataStart = offset + 30 + nameLen + local.readUInt16LE(28);
      if (dataStart + csize > cdOffset) throw new ZipRefusal('invalid', shown(raw));

      if (path.length > 0) {
        const key = path.join('/');
        const prev = kinds.get(key);
        if (prev === 'file' || (prev === 'dir' && !dir)) throw new ZipRefusal('invalid', shown(raw)); // a name twice
        for (let i = 1; i < path.length; i++) if (kinds.get(path.slice(0, i).join('/')) === 'file') throw new ZipRefusal('invalid', shown(raw));
        kinds.set(key, dir ? 'dir' : 'file');
        items.push({ path, dir, method: method as 0 | 8, crc, csize, usize, dataStart });
      }
      pos = end;
    }
    // Exactly `count` headers fill the directory: none hidden after them.
    if (pos !== cd.length) throw new ZipRefusal('invalid');
    // A folder that is also a file's parent (declared later as a file) is caught at extraction by `wx`.
    return { items, entries: count, bytes: total };
  } finally {
    await fh.close();
  }
}

/** The archive's entry count and declared uncompressed total, or a ZipRefusal. */
export async function inspectZip(file: string, limits: ZipCheckLimits): Promise<{ entries: number; bytes: number }> {
  const d = await readZipDirectory(file, limits);
  return { entries: d.entries, bytes: d.bytes };
}

const NOFOLLOW = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;

/**
 * Writes the checked entries under `stage` (which must be a fresh, empty folder of ours): folders with mkdir, files created
 * exclusively (`wx`, never following a link), no link ever created. Each file is inflated (deflate) or copied (stored)
 * with its size and CRC-32 checked, and a byte counter over the whole archive stops at `maxBytes` while inflating.
 */
export async function extractZip(file: string, d: ZipDirectory, stage: string, maxBytes: number, signal: AbortSignal): Promise<void> {
  let total = 0;
  for (const item of d.items) {
    if (signal.aborted) throw new ZipRefusal('invalid');
    const target = join(stage, ...item.path);
    if (item.dir) { await mkdir(target, { recursive: true }); continue; }
    await mkdir(dirname(target), { recursive: true });
    let fh: FileHandle | null = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o644);
    let crc = 0;
    let written = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, done) {
        written += chunk.length;
        total += chunk.length;
        if (written > item.usize) return done(new ZipRefusal('invalid', item.path.join('/')));
        if (total > maxBytes) return done(new ZipRefusal('too-large'));
        crc = crc32(chunk, crc);
        done(null, chunk);
      },
    });
    const source = item.csize === 0 ? Readable.from([]) : createReadStream(file, { start: item.dataStart, end: item.dataStart + item.csize - 1 });
    const sink = fh.createWriteStream();
    fh = null; // the write stream closes it
    try {
      if (item.method === 8) await pipeline(source, createInflateRaw(), counter, sink, { signal });
      else await pipeline(source, counter, sink, { signal });
    } catch (e) {
      if (e instanceof ZipRefusal) throw e;
      if (signal.aborted) throw e;
      throw new ZipRefusal('invalid', item.path.join('/'));
    }
    if (written !== item.usize || (crc >>> 0) !== item.crc) throw new ZipRefusal('invalid', item.path.join('/'));
  }
}
