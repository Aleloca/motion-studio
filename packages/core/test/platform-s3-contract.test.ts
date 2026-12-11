import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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
    const fh = await open(src, 'r');
    try { await s.put(k('big.bin'), { handle: fh, size }); } finally { await fh.close(); }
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
    const fh = await open(f, 'r');
    const err = await new S3ObjectStore(cfg).put('k', { handle: fh, size: 6 * 1024 ** 3 }).then(() => null, (e: unknown) => e).finally(() => fh.close());
    expect((err as StorageError).code).toBe('too-large');
  });
  it('maps statuses: 500 unreachable, 400 protocol, 404 without NoSuchKey is not-found', async () => {
    const mk = (status: number) => new S3ObjectStore(cfg, (async () => new Response('<Error><Code>Boom</Code></Error>', { status })) as typeof fetch);
    expect(((await mk(500).get('k').catch((e: unknown) => e)) as StorageError).code).toBe('unreachable');
    expect(((await mk(400).get('k').catch((e: unknown) => e)) as StorageError).code).toBe('protocol');
    expect(((await mk(404).get('k').catch((e: unknown) => e)) as StorageError).code).toBe('not-found'); // not NoSuchKey: not "absent"
  });
});

describe('S3ObjectStore with a fake fetch', () => {
  const cfg: S3Config = { endpoint: 'http://s3.test', bucket: 'b', accessKey: 'a', secretKey: 'zzz-secret', region: 'r', pathStyle: true };
  const err = (code: string, status = 404) => new Response(`<Error><Code>${code}</Code></Error>`, { status });
  const store = (f: (req: Request) => Response | Promise<Response>) => new S3ObjectStore(cfg, (async (req: Request) => f(req)) as unknown as typeof fetch);

  it('get/getToFile: NoSuchKey is absent; NoSuchBucket is an error', async () => {
    expect(await store(() => err('NoSuchKey')).get('k')).toBeNull();
    expect(await store(() => err('NoSuchKey')).getToFile('k', join(dir, 'f1'))).toBe(false);
    for (const call of [(s: S3ObjectStore) => s.get('k'), (s: S3ObjectStore) => s.getToFile('k', join(dir, 'f2'))]) {
      const e = await call(store(() => err('NoSuchBucket'))).catch((x: unknown) => x);
      expect((e as StorageError).code).toBe('not-found');
    }
  });

  it('head: a 404 is absent only when the bucket exists', async () => {
    const ok = store((req) => (req.method === 'HEAD' ? new Response(null, { status: 404 }) : new Response('<ListBucketResult></ListBucketResult>')));
    expect(await ok.head('k')).toBeNull();
    const wrong = store((req) => (req.method === 'HEAD' ? new Response(null, { status: 404 }) : err('NoSuchBucket')));
    expect(((await wrong.head('k').catch((x: unknown) => x)) as StorageError).code).toBe('not-found');
  });

  it('list pages over two results, with an XML-escaped key', async () => {
    const seen: string[] = [];
    const s = store((req) => {
      const u = new URL(req.url);
      seen.push(u.searchParams.get('continuation-token') ?? '-');
      const item = (k: string) => `<Contents><Key>${k}</Key><LastModified>2026-01-01T00:00:00.000Z</LastModified><Size>3</Size></Contents>`;
      return new Response(u.searchParams.has('continuation-token')
        ? `<ListBucketResult><IsTruncated>false</IsTruncated>${item('p/c')}</ListBucketResult>`
        : `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok+1/=</NextContinuationToken>${item('p/a&amp;b&lt;1&gt;')}${item('p/b')}</ListBucketResult>`);
    });
    const keys: string[] = [];
    for await (const o of s.list('p/')) keys.push(o.key);
    expect(keys).toEqual(['p/a&b<1>', 'p/b', 'p/c']);
    expect(seen).toEqual(['-', 'tok+1/=']);
  });

  it('list: truncated without a continuation token is a protocol error', async () => {
    const s = store(() => new Response('<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>'));
    const e = await (async () => { for await (const o of s.list('p/')) void o; })().catch((x: unknown) => x);
    expect((e as StorageError).code).toBe('protocol');
  });

  it('put streams a handle from offset 0, at most size bytes, and leaves it open for the caller', async () => {
    const f = join(dir, 'handle-src');
    await writeFile(f, 'hello world');
    const fh = await open(f, 'r');
    try {
      await fh.read(Buffer.alloc(4), 0, 4, null); // the handle's own position moved: the upload still starts at 0
      let sent: Buffer | null = null;
      await store(async (req) => { sent = Buffer.from(await req.arrayBuffer()); return new Response(''); }).put('k', { handle: fh, size: 5 });
      expect(sent!.toString()).toBe('hello');
      expect((await fh.stat()).size).toBe(11); // still open
    } finally { await fh.close(); }
  });

  it('local I/O errors are not bucket errors', async () => {
    // (A file to upload is opened by the caller, without following links: its open errors never reach the store.)
    // The target's folder is a file: the write fails locally, and no .part is left.
    const blocker = join(dir, 'blocker');
    await writeFile(blocker, 'x');
    const e2 = await store(() => new Response('data')).getToFile('k', join(blocker, 'out')).catch((x: unknown) => x);
    expect(e2).toBeInstanceOf(Error);
    expect(e2).not.toBeInstanceOf(StorageError);
    const ok = join(dir, 'okdir');
    await store(() => new Response('data')).getToFile('k', join(ok, 'out'));
    expect(await readdir(ok)).toEqual(['out']);
  });
});
