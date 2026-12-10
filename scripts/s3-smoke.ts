/**
 * `pnpm s3:smoke`: checks the bucket of the `S3_*` settings in the repository's `.env` (or, without a `.env`, in the
 * environment) with the server's own S3 client. Under `smoke/<random>/` it puts a small object and a 6 MB file, reads them
 * back, lists them, deletes them, and checks they are gone. Prints the endpoint host and bucket, never a key.
 * Exit 0: PASS; 1: FAIL; 2: no settings.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseS3Env } from '../packages/core/src/platform/storage/s3-config.ts';
import { S3ObjectStore } from '../packages/core/src/platform/storage/s3-object-store.ts';

const ENV_FILE = fileURLToPath(new URL('../.env', import.meta.url));

async function main(): Promise<number> {
  if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
  const config = parseS3Env(process.env); // throws on a partial set, naming the missing variables (never the values)
  if (!config) {
    console.error('s3:smoke: no S3_* settings (in .env or the environment): nothing to check');
    return 2;
  }
  console.log(`s3:smoke: ${new URL(config.endpoint).host}, bucket ${config.bucket}, ${config.pathStyle ? 'path-style' : 'virtual-hosted'}`);
  const store = new S3ObjectStore(config);
  const prefix = `smoke/${randomBytes(8).toString('hex')}/`;
  const dir = await mkdtemp(join(tmpdir(), 'ms-s3-smoke-'));
  const written: string[] = [];
  const step = async (name: string, fn: () => Promise<void>) => {
    const t0 = Date.now();
    await fn();
    console.log(`  ok  ${name} (${Date.now() - t0} ms)`);
  };
  try {
    const small = randomBytes(1024);
    const bigFile = join(dir, 'big.bin');
    const big = randomBytes(6 * 1024 * 1024);
    await writeFile(bigFile, big);
    await step('put a small object', async () => { written.push(`${prefix}small.bin`); await store.put(`${prefix}small.bin`, small); });
    await step('put a 6 MB file', async () => { written.push(`${prefix}big.bin`); await store.put(`${prefix}big.bin`, { file: bigFile, size: big.length }); });
    await step('get the small object', async () => {
      if (!(await store.get(`${prefix}small.bin`))?.equals(small)) throw new Error('the small object read back differs');
    });
    await step('get the file', async () => {
      const out = join(dir, 'big.out');
      if (!(await store.getToFile(`${prefix}big.bin`, out)) || !(await readFile(out)).equals(big)) throw new Error('the file read back differs');
    });
    await step('head', async () => {
      if ((await store.head(`${prefix}big.bin`))?.size !== big.length) throw new Error('head gives the wrong size');
    });
    await step('list', async () => {
      const keys: string[] = [];
      for await (const o of store.list(prefix)) keys.push(o.key);
      if (keys.sort().join(',') !== [`${prefix}big.bin`, `${prefix}small.bin`].join(',')) throw new Error(`list gives ${keys.length} keys, expected 2`);
    });
    await step('delete', async () => {
      for (const k of written.splice(0)) await store.delete(k);
      for await (const _ of store.list(prefix)) throw new Error('objects are left after delete');
      if ((await store.head(`${prefix}small.bin`)) !== null) throw new Error('a deleted object still answers');
    });
    console.log('s3:smoke: PASS');
    return 0;
  } catch (err) {
    console.error(`s3:smoke: FAIL: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    for (const k of written) await store.delete(k).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}

main().then((code) => { process.exitCode = code; }, (err: unknown) => {
  console.error(`s3:smoke: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 2;
});
