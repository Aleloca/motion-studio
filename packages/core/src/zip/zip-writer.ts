import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';

/**
 * Server phase 6: a stored (uncompressed) zip, written on the fly with no dependency (`zlib.crc32`). Videos and images are
 * already compressed, so nothing is deflated. No ZIP64: an archive past 4 GiB − 1 or with more than 65 535 entries is a
 * ZipTooLargeError (the UI then offers the files one by one). Every size is known before the entry is written, so each local
 * header carries its CRC and sizes (no data descriptor); the CRC is taken from the entry when it knows it, else read first.
 * Names are POSIX paths, stored as UTF-8 (flag bit 11). A `dir` entry (Task 6: an empty folder of a project the desktop shell
 * uploads, such as the `.git/refs` git needs) is a folder: its name gets the trailing slash, it has no data and is never opened.
 */

/** The largest archive, in bytes, without ZIP64. */
export const ZIP_MAX_BYTES = 0xffffffff;
/** The most entries without ZIP64. */
export const ZIP_MAX_ENTRIES = 0xffff;

export class ZipTooLargeError extends Error {
  constructor(readonly reason: 'bytes' | 'entries') {
    super(reason === 'bytes' ? 'zip larger than 4 GiB - 1' : 'zip with more than 65535 entries');
    this.name = 'ZipTooLargeError';
  }
}

/** One file of the archive. `crc` (optional): its CRC-32 when already known, so the file is read once. `dir`: a folder (size 0). */
export interface ZipSourceEntry {
  name: string;
  size: number;
  dir?: boolean;
  mtime: Date;
  open(): Promise<NodeJS.ReadableStream>;
  crc?: number;
}

const LOCAL = 30;
const CENTRAL = 46;
const END = 22;
const UTF8 = 0x800;
const VERSION = 20;
const FILE_MODE = 0o100644;
const DIR_MODE = 0o040755;
/** MS-DOS attribute of a folder, beside the Unix mode in the external attributes. */
const DOS_DIR = 0x10;

/** The entry name as bytes; a name that is not a plain relative POSIX path (`..`, a leading `/`, a backslash…) is refused. */
function nameBytes(name: string): Buffer {
  const segs = name.split('/');
  if (!name || name.startsWith('/') || name.includes('\\') || /[\u0000-\u001f\u007f]/.test(name)
    || segs.some((s) => s === '' || s === '.' || s === '..')) {
    throw new Error(`zip: refused entry name ${JSON.stringify(name)}`);
  }
  const b = Buffer.from(name, 'utf8');
  if (b.length > 0xffff) throw new Error('zip: entry name too long');
  return b;
}

function checkedSize(size: number): number {
  if (!Number.isSafeInteger(size) || size < 0) throw new Error(`zip: invalid size ${size}`);
  return size;
}

/** The stored name (a folder's with its trailing slash) and size of an entry; a folder with data is refused. */
function stored(e: { name: string; size: number; dir?: boolean }): { name: Buffer; size: number } {
  const name = nameBytes(e.name);
  if (!e.dir) return { name, size: checkedSize(e.size) };
  if (e.size !== 0) throw new Error(`zip: folder ${JSON.stringify(e.name)} with a size`);
  if (name.length + 1 > 0xffff) throw new Error('zip: entry name too long');
  return { name: Buffer.concat([name, Buffer.from('/')]), size: 0 };
}

/** The exact byte length of the archive `zipStream` writes for these entries (ZipTooLargeError past the limits). */
export function zipSize(entries: ReadonlyArray<{ name: string; size: number; dir?: boolean }>): number {
  if (entries.length > ZIP_MAX_ENTRIES) throw new ZipTooLargeError('entries');
  let total = END;
  for (const e of entries) {
    const { name, size } = stored(e);
    total += LOCAL + name.length + size + CENTRAL + name.length;
  }
  if (total > ZIP_MAX_BYTES) throw new ZipTooLargeError('bytes');
  return total;
}

/** MS-DOS time and date (local time, 2-second steps; 1980 at the earliest, as the format cannot say less). */
function dosTime(d: Date): { time: number; date: number } {
  const t = Number.isNaN(d.getTime()) || d.getFullYear() < 1980 ? new Date(1980, 0, 1) : d;
  return {
    time: (t.getHours() << 11) | (t.getMinutes() << 5) | Math.floor(t.getSeconds() / 2),
    date: ((Math.min(t.getFullYear(), 2107) - 1980) << 9) | ((t.getMonth() + 1) << 5) | t.getDate(),
  };
}

const asBuffer = (c: unknown): Buffer => (Buffer.isBuffer(c) ? c : typeof c === 'string' ? Buffer.from(c) : Buffer.from(c as Uint8Array));

async function crcOf(e: ZipSourceEntry): Promise<number> {
  let crc = 0;
  for await (const chunk of await e.open()) crc = crc32(asBuffer(chunk), crc);
  return crc >>> 0;
}

async function* archive(entries: AsyncIterable<ZipSourceEntry>): AsyncGenerator<Buffer> {
  const central: Buffer[] = [];
  let offset = 0;
  let count = 0;
  let centralSize = 0;
  for await (const e of entries) {
    const { name, size } = stored(e);
    if (++count > ZIP_MAX_ENTRIES) throw new ZipTooLargeError('entries');
    // Every offset and size must fit in 32 bits, the end of the archive included: refused before the file is opened.
    if (offset + LOCAL + name.length + size + centralSize + CENTRAL + name.length + END > ZIP_MAX_BYTES) throw new ZipTooLargeError('bytes');
    const crc = e.dir ? 0 : e.crc !== undefined ? e.crc >>> 0 : await crcOf(e);
    const { time, date } = dosTime(e.mtime);

    const local = Buffer.alloc(LOCAL);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(VERSION, 4);
    local.writeUInt16LE(UTF8, 6);
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    yield Buffer.concat([local, name]);

    // The bytes read must be exactly the size and the CRC announced: otherwise the stream fails, never a broken archive.
    let read = 0;
    let actual = 0;
    if (!e.dir) for await (const chunk of await e.open()) {
      const b = asBuffer(chunk);
      read += b.length;
      if (read > size) throw new Error(`zip: ${e.name} changed while it was read`);
      actual = crc32(b, actual);
      yield b;
    }
    if (read !== size || (actual >>> 0) !== crc) throw new Error(`zip: ${e.name} changed while it was read`);

    const c = Buffer.alloc(CENTRAL);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE((3 << 8) | VERSION, 4); // made by: Unix
    c.writeUInt16LE(VERSION, 6);
    c.writeUInt16LE(UTF8, 8);
    c.writeUInt16LE(0, 10);
    c.writeUInt16LE(time, 12);
    c.writeUInt16LE(date, 14);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(size, 20);
    c.writeUInt32LE(size, 24);
    c.writeUInt16LE(name.length, 28);
    // extra, comment, disk, internal attributes: 0
    c.writeUInt32LE(e.dir ? ((DIR_MODE << 16) | DOS_DIR) >>> 0 : (FILE_MODE << 16) >>> 0, 38);
    c.writeUInt32LE(offset, 42);
    central.push(c, name);
    centralSize += CENTRAL + name.length;
    offset += LOCAL + name.length + size;
  }
  for (const b of central) yield b;
  const end = Buffer.alloc(END);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  yield end;
}

/** The archive of `entries`, in their order, as a byte stream (it fails, mid-way if need be, on a refused name or limit). */
export function zipStream(entries: AsyncIterable<ZipSourceEntry>): Readable {
  return Readable.from(archive(entries), { objectMode: false });
}
