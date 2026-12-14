// @vitest-environment node
/** The compositions of each creative's latest version, from the server's zip: size bounds and symbolic links. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Api } from '../src/client.ts';
import { refreshOutputs, unzip } from '../src/outputs.ts';
import { fakeApi } from './fake-api.ts';

/** A zip of `files` (deflated), central directory included; `usize` overrides the declared size. */
function zipOf(files: Array<{ name: string; data: Buffer; usize?: number }>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name);
    const comp = deflateRawSync(f.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(f.usize ?? f.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(f.usize ?? f.data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    locals.push(local, name, comp);
    central.push(cd, name);
    offset += 30 + name.length + comp.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, end]);
}

describe('unzip', () => {
  it('reads files within the bounds', () => {
    const files = unzip(zipOf([{ name: 'f/composition.json', data: Buffer.from('{"a":1}') }]));
    expect(files.map((f) => [f.name, f.data.toString()])).toEqual([['f/composition.json', '{"a":1}']]);
  });

  it('refuses a file that inflates past the per-file bound, whatever size it declares', () => {
    const big = Buffer.alloc(4096, 0x61);
    expect(() => unzip(zipOf([{ name: 'a.bin', data: big, usize: 10 }]), { file: 1024, total: 1_000_000 })).toThrow('too large once unpacked');
    expect(() => unzip(zipOf([{ name: 'a.bin', data: big }]), { file: 1024, total: 1_000_000 })).toThrow('too large once unpacked');
  });

  it('refuses files that together pass the total bound', () => {
    const part = Buffer.alloc(600, 0x62);
    const zip = zipOf([{ name: 'a.bin', data: part }, { name: 'b.bin', data: part }]);
    expect(() => unzip(zip, { file: 1024, total: 1000 })).toThrow('too large once unpacked');
    expect(unzip(zip, { file: 1024, total: 1200 })).toHaveLength(2);
  });
});

describe('refreshOutputs', () => {
  let root: string;
  let outside: string;
  let api: Awaited<ReturnType<typeof fakeApi>>;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ms-outputs-'));
    outside = mkdtempSync(join(tmpdir(), 'ms-outputs-outside-'));
  });
  afterEach(async () => {
    await api?.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('never writes or removes through a symbolic link of outputs/', async () => {
    api = await fakeApi({});
    api.use();
    mkdirSync(join(root, 'creatives', 'promo'), { recursive: true });
    writeFileSync(join(root, 'creatives', 'promo', 'versions.json'), JSON.stringify({ versions: [{ n: 3 }] }));
    mkdirSync(join(outside, 'v1'));
    writeFileSync(join(outside, 'v1', 'keep.txt'), 'mine');
    symlinkSync(outside, join(root, 'creatives', 'promo', 'outputs'));
    const out = await refreshOutputs(await Api.connect(), { server: api.url, workspaceId: 'w', project: 'acme' }, root);
    expect(out.notes.join('\n')).toContain('promo: outputs/ (or a folder in it) is a symbolic link');
    expect(api.seen).toEqual([]);
    expect(readFileSync(join(outside, 'v1', 'keep.txt'), 'utf8')).toBe('mine');
    expect(readdirSync(outside)).toEqual(['v1']);
    expect(existsSync(join(outside, 'v3'))).toBe(false);
  });
});
