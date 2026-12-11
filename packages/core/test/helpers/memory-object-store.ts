import { mkdir, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { StorageError, type ObjectInfo, type ObjectStore, type StorageErrorCode } from '../../src/platform/storage/object-store.ts';

/** The first `size` bytes of the handle from offset 0, like S3ObjectStore streams them; the handle stays open. */
async function readHandle(handle: FileHandle, size: number): Promise<Buffer> {
  if (size === 0) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  for await (const chunk of handle.createReadStream({ start: 0, end: size - 1, autoClose: false })) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** In-memory ObjectStore for tests, with fault injection: `failWith('unreachable')` makes every call throw until `failWith(null)`. */
export class MemoryObjectStore implements ObjectStore {
  private readonly objects = new Map<string, { body: Buffer; lastModified: number }>();
  private fault: StorageErrorCode | null = null;
  private failingPut = 0;
  private landingPut = 0;
  /** Number of `put` calls made (failed ones included). */
  puts = 0;
  /** Keys per listing page (only to mirror S3's paging; the listing is the same). */
  pageSize = 1000;

  failWith(code: StorageErrorCode | null): void { this.fault = code; }
  /** The n-th `put` from now (1-based) throws 'unreachable', once. */
  failNthPut(n: number): void { this.failingPut = this.puts + n; }
  /** The n-th `put` from now (1-based) stores its object, then throws 'unreachable' (a reply lost after the write landed), once. */
  landThenFailNthPut(n: number): void { this.landingPut = this.puts + n; }
  keys(): string[] { return [...this.objects.keys()].sort(); }

  private check(): void {
    if (this.fault) throw new StorageError(this.fault, `injected fault: ${this.fault}`);
  }

  async put(key: string, body: Buffer | { handle: FileHandle; size: number }): Promise<void> {
    this.puts += 1;
    if (this.puts === this.failingPut) throw new StorageError('unreachable', 'injected fault on this put');
    this.check();
    const buf = Buffer.isBuffer(body) ? Buffer.from(body) : await readHandle(body.handle, body.size);
    this.objects.set(key, { body: buf, lastModified: Date.now() });
    if (this.puts === this.landingPut) throw new StorageError('unreachable', 'injected fault after the put landed');
  }
  async get(key: string): Promise<Buffer | null> {
    this.check();
    const o = this.objects.get(key);
    return o ? Buffer.from(o.body) : null;
  }
  async getToFile(key: string, file: string): Promise<boolean> {
    this.check();
    const o = this.objects.get(key);
    if (!o) return false;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, o.body);
    return true;
  }
  async head(key: string): Promise<ObjectInfo | null> {
    this.check();
    const o = this.objects.get(key);
    return o ? { size: o.body.length, lastModified: o.lastModified } : null;
  }
  async *list(prefix: string): AsyncIterable<ObjectInfo & { key: string }> {
    this.check();
    for (const key of this.keys()) {
      if (!key.startsWith(prefix)) continue;
      const o = this.objects.get(key)!;
      yield { key, size: o.body.length, lastModified: o.lastModified };
    }
  }
  async delete(key: string): Promise<void> {
    this.check();
    this.objects.delete(key);
  }
}
