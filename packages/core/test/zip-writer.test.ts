// @vitest-environment node
/** Server phase 6, Task 3: the stored zip of an export download, written on the fly (`zlib.crc32`, no dependency, no ZIP64). */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractZip, readZipDirectory } from '../src/platform/zip-reader.ts';
import { zipSize, zipStream, ZipTooLargeError, type ZipSourceEntry } from '../src/zip/zip-writer.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ms-zipw-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const mtime = new Date('2026-12-12T10:20:30Z');
const entry = (name: string, data: Buffer): ZipSourceEntry => ({ name, size: data.length, mtime, open: async () => Readable.from([data]) });
async function* each<T>(list: T[]): AsyncIterable<T> { for (const x of list) yield x; }
const collect = async (s: Readable): Promise<Buffer> => { const parts: Buffer[] = []; for await (const c of s) parts.push(c as Buffer); return Buffer.concat(parts); };
const LIMITS = { maxBytes: 1 << 30, maxEntries: 1000 };

describe('zip writer', () => {
  it("a stored zip of three files opens with the platform's own zip-reader and every byte and name matches", async () => {
    const files = [
      entry('a.mp4', Buffer.from('video bytes '.repeat(1000))),
      entry('set/icon.png', Buffer.from([0, 1, 2, 255, 254])),
      entry('empty.txt', Buffer.alloc(0)),
    ];
    const zip = join(dir, 'out.zip');
    writeFileSync(zip, await collect(zipStream(each(files))));
    const d = await readZipDirectory(zip, LIMITS);
    expect(d.items.map((i) => i.path.join('/'))).toEqual(['a.mp4', 'set/icon.png', 'empty.txt']);
    expect(d.items.every((i) => i.method === 0)).toBe(true);
    const stage = join(dir, 'x');
    await mkdir(stage);
    await extractZip(zip, d, stage, LIMITS.maxBytes, new AbortController().signal);
    expect(readFileSync(join(stage, 'a.mp4'))).toEqual(Buffer.from('video bytes '.repeat(1000)));
    expect(readFileSync(join(stage, 'set', 'icon.png'))).toEqual(Buffer.from([0, 1, 2, 255, 254]));
    expect(readFileSync(join(stage, 'empty.txt')).length).toBe(0);
  });

  it('zipSize equals the streamed length', async () => {
    const files = [entry('one.bin', Buffer.alloc(12_345, 7)), entry('two/è.txt', Buffer.from('ciao'))];
    const bytes = await collect(zipStream(each(files)));
    expect(zipSize(files)).toBe(bytes.length);
    expect(zipSize([])).toBe((await collect(zipStream(each([])))).length);
  });

  it('a UTF-8 name round-trips', async () => {
    const name = 'Consegna è già/Ünïcødé 名前 🎬.mp4';
    const zip = join(dir, 'u.zip');
    writeFileSync(zip, await collect(zipStream(each([entry(name, Buffer.from('x'))]))));
    const d = await readZipDirectory(zip, LIMITS);
    expect(d.items[0]!.path.join('/')).toBe(name);
    // Bit 11 (UTF-8 names) is set in the local and the central header.
    const raw = readFileSync(zip);
    expect(raw.readUInt16LE(6) & 0x800).toBe(0x800);
    const cd = raw.readUInt32LE(raw.length - 22 + 16);
    expect(raw.readUInt32LE(cd)).toBe(0x02014b50);
    expect(raw.readUInt16LE(cd + 8) & 0x800).toBe(0x800);
  });

  it('past 4 GiB − 1 (sizes faked) or 65 536 entries is ZipTooLargeError', async () => {
    const big = (name: string, size: number): ZipSourceEntry => ({ name, size, mtime, open: async () => { throw new Error('never opened'); } });
    expect(() => zipSize([big('a', 2 ** 31), big('b', 2 ** 31)])).toThrow(ZipTooLargeError);
    expect(() => zipSize([big('a', 0xffffffff)])).toThrow(ZipTooLargeError);
    const many = Array.from({ length: 65_536 }, (_, i) => ({ name: `f${i}`, size: 0 }));
    expect(() => zipSize(many)).toThrow(ZipTooLargeError);
    expect(() => zipSize(many.slice(1))).not.toThrow();
    // The stream refuses before it opens the file that would cross the limit.
    await expect(collect(zipStream(each([entry('a', Buffer.from('x')), big('b', 0xffffffff - 60)])))).rejects.toBeInstanceOf(ZipTooLargeError);
  });

  it('a folder entry (an empty folder git needs) opens as an empty folder; zipSize counts its slash', async () => {
    const files: ZipSourceEntry[] = [
      entry('project.json', Buffer.from('{}')),
      { name: '.git/refs/heads', dir: true, size: 0, mtime, open: async () => { throw new Error('never opened'); } },
    ];
    const bytes = await collect(zipStream(each(files)));
    expect(zipSize(files)).toBe(bytes.length);
    const zip = join(dir, 'd.zip');
    writeFileSync(zip, bytes);
    const d = await readZipDirectory(zip, LIMITS);
    expect(d.items.map((i) => [i.path.join('/'), i.dir])).toEqual([['project.json', false], ['.git/refs/heads', true]]);
    const stage = join(dir, 'y');
    await mkdir(stage);
    await extractZip(zip, d, stage, LIMITS.maxBytes, new AbortController().signal);
    expect(statSync(join(stage, '.git', 'refs', 'heads')).isDirectory()).toBe(true);
    expect(() => zipSize([{ name: 'a', dir: true, size: 1 }])).toThrow();
  });

  it('.. and leading / are refused', async () => {
    for (const name of ['../x', 'a/../b', '/etc/passwd', 'a\\b', '', 'a//b', 'a/']) {
      expect(() => zipSize([{ name, size: 0 }]), name).toThrow();
      await expect(collect(zipStream(each([entry(name, Buffer.from('x'))]))), name).rejects.toThrow();
    }
  });

  it('a file whose size changed while it is read fails the stream (never a broken archive)', async () => {
    const liar: ZipSourceEntry = { name: 'a.txt', size: 3, mtime, open: async () => Readable.from([Buffer.from('four')]) };
    await expect(collect(zipStream(each([liar])))).rejects.toThrow();
  });
});
