import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StorageError, type ObjectStore } from '../src/platform/storage/object-store.ts';
import { S3ObjectStore } from '../src/platform/storage/s3-object-store.ts';
import type { S3Config } from '../src/platform/storage/s3-config.ts';
import { MemoryObjectStore } from './helpers/memory-object-store.ts';

// The MinIO half runs when MS_TEST_S3_ENDPOINT is set (scripts/minio-test.sh up; the credentials are the script's fixed ones).
const ENDPOINT = process.env.MS_TEST_S3_ENDPOINT;
const MINIO: S3Config = { endpoint: ENDPOINT ?? '', bucket: 'ms-test', accessKey: 'ms-test-access', secretKey: 'ms-test-secret-key', region: 'us-east-1', pathStyle: true };

interface Harness { name: string; make(): ObjectStore & { pageSize: number }; wrongSecret(): ObjectStore }
const harnesses: Harness[] = [{
  name: 'MemoryObjectStore',
  make: () => new MemoryObjectStore(),
  wrongSecret: () => { const s = new MemoryObjectStore(); s.failWith('auth'); return s; },
}];
if (ENDPOINT) {
  harnesses.push({
    name: 'S3ObjectStore (MinIO)',
    make: () => new S3ObjectStore(MINIO),
    wrongSecret: () => new S3ObjectStore({ ...MINIO, secretKey: 'definitely-the-wrong-secret' }),
  });
}

let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'ms-s3c-')); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe.each(harnesses)('ObjectStore contract: $name', ({ make, wrongSecret }) => {
  const run = randomBytes(4).toString('hex');
  const k = (name: string) => `contract-${run}/${name}`;

  it('put a Buffer / get round trip, head, and keys with special characters', async () => {
    const s = make();
    const body = randomBytes(1000);
    await s.put(k('a b/ü&(1).bin'), body);
    expect((await s.get(k('a b/ü&(1).bin')))!.equals(body)).toBe(true);
    const head = await s.head(k('a b/ü&(1).bin'));
    expect(head?.size).toBe(1000);
    expect(Math.abs(head!.lastModified - Date.now())).toBeLessThan(10 * 60_000);
  });

  it('put a 20 MB file / getToFile is identical', async () => {
    const s = make();
    const src = join(dir, `big-${run}.bin`);
    const out = createWriteStream(src);
    for (let i = 0; i < 20; i++) out.write(randomBytes(1024 * 1024));
    out.end();
    await once(out, 'finish');
    const size = 20 * 1024 * 1024;
    await s.put(k('big.bin'), { file: src, size });
    expect((await s.head(k('big.bin')))?.size).toBe(size);
    const dst = join(dir, `big-out-${run}.bin`);
    expect(await s.getToFile(k('big.bin'), dst)).toBe(true);
    expect((await readFile(dst)).equals(await readFile(src))).toBe(true);
  });

  it('a missing key: head null, get null, getToFile false (and no file)', async () => {
    const s = make();
    expect(await s.head(k('nope'))).toBeNull();
    expect(await s.get(k('nope'))).toBeNull();
    const dst = join(dir, `missing-${run}`);
    expect(await s.getToFile(k('nope'), dst)).toBe(false);
    await expect(readFile(dst)).rejects.toThrow();
  });

  it('list paginates', async () => {
    const s = make();
    const many = harnesses.length > 0 && s instanceof MemoryObjectStore;
    const n = many ? 1200 : 25;
    if (!many) s.pageSize = 7;
    for (let i = 0; i < n; i += 50) {
      await Promise.all(Array.from({ length: Math.min(50, n - i) }, (_, j) => s.put(k(`list/${String(i + j).padStart(5, '0')}`), Buffer.from([j]))));
    }
    await s.put(k('other/x'), Buffer.from('x'));
    const keys: string[] = [];
    for await (const o of s.list(k('list/'))) { keys.push(o.key); expect(o.size).toBe(1); }
    expect(keys).toHaveLength(n);
    expect(keys).toEqual([...keys].sort());
    expect(new Set(keys).size).toBe(n);
  });

  it('delete then get -> null; deleting a missing key is fine', async () => {
    const s = make();
    await s.put(k('gone'), Buffer.from('x'));
    await s.delete(k('gone'));
    expect(await s.get(k('gone'))).toBeNull();
    await s.delete(k('gone'));
  });

  it('wrong secret -> StorageError auth, message without the secret', async () => {
    const s = wrongSecret();
    for (const call of [() => s.get(k('x')), () => s.put(k('x'), Buffer.from('x')), async () => { for await (const o of s.list(k(''))) void o; }]) {
      const err = await call().then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(StorageError);
      expect((err as StorageError).code).toBe('auth');
      expect((err as StorageError).message).not.toContain('definitely-the-wrong-secret');
      expect((err as StorageError).message).not.toContain(MINIO.secretKey);
    }
  });
});

describe('S3ObjectStore without a server', () => {
  const cfg: S3Config = { endpoint: 'http://127.0.0.1:1', bucket: 'b', accessKey: 'a', secretKey: 'zzz-secret', region: 'r', pathStyle: true };
  it('unreachable', async () => {
    const err = await new S3ObjectStore(cfg).get('k').then(() => null, (e: unknown) => e);
    expect((err as StorageError).code).toBe('unreachable');
    expect((err as StorageError).message).not.toContain('zzz-secret');
  });
  it('a file over 5 GiB is too-large, without reading it', async () => {
    const f = join(dir, 'x');
    await writeFile(f, 'x');
    const err = await new S3ObjectStore(cfg).put('k', { file: f, size: 6 * 1024 ** 3 }).then(() => null, (e: unknown) => e);
    expect((err as StorageError).code).toBe('too-large');
  });
  it('maps statuses: 500 unreachable, 400 protocol, 404 on get is null', async () => {
    const mk = (status: number) => new S3ObjectStore(cfg, (async () => new Response('<Error><Code>Boom</Code></Error>', { status })) as typeof fetch);
    expect(((await mk(500).get('k').catch((e: unknown) => e)) as StorageError).code).toBe('unreachable');
    expect(((await mk(400).get('k').catch((e: unknown) => e)) as StorageError).code).toBe('protocol');
    expect(await mk(404).get('k')).toBeNull();
  });
});
