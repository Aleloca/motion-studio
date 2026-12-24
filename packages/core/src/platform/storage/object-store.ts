import type { FileHandle } from 'node:fs/promises';

/**
 * The bucket as the platform sees it (server phase 3): a flat key space with whole-object put/get/delete and a paginated
 * listing. S3ObjectStore is the real thing; the tests' MemoryObjectStore (test/helpers) is the fake.
 */
export type StorageErrorCode = 'unreachable' | 'auth' | 'not-found' | 'too-large' | 'protocol';

/** A failed bucket call. The message never carries credentials. */
export class StorageError extends Error {
  readonly code: StorageErrorCode;
  constructor(code: StorageErrorCode, message: string) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
  }
}

export interface ObjectInfo { size: number; lastModified: number }

export interface ObjectStore {
  /**
   * One PUT. A file is streamed from an open handle (the payload is not signed): its first `size` bytes from offset 0. The
   * handle stays open (the caller opened it, without following links, and closes it).
   */
  put(key: string, body: Buffer | { handle: FileHandle; size: number }): Promise<void>;
  /** The object, or null when it does not exist. */
  get(key: string): Promise<Buffer | null>;
  /** Streams the object into `file` (replaced atomically); false when the object does not exist. */
  getToFile(key: string, file: string): Promise<boolean>;
  /** The object's size and last-modified time (ms), or null when it does not exist. */
  head(key: string): Promise<ObjectInfo | null>;
  /** Every object under `prefix`, in key order. */
  list(prefix: string): AsyncIterable<ObjectInfo & { key: string }>;
  /** Deleting a missing object is not an error. */
  delete(key: string): Promise<void>;
  /**
   * Every stored version of the objects under `prefix`, delete markers included (a bucket with object versioning keeps the
   * old bytes of a deleted or overwritten key). Absent: the store cannot list versions (the self-hoster must then keep
   * versioning off on the bucket, or the purge of a client's pictures leaves their old versions there).
   */
  versions?(prefix: string): AsyncIterable<{ key: string; versionId: string }>;
  /** Deletes one version of `key` for good (a missing one is not an error). */
  deleteVersion?(key: string, versionId: string): Promise<void>;
}

/**
 * Deletes `key` and, when the store can list versions, every stored version of it (true deletion: no old bytes left in a
 * versioned bucket). `exact`: only that key; otherwise every key under it as a prefix.
 */
export async function deleteForGood(store: ObjectStore, key: string, exact = true): Promise<void> {
  if (exact) await store.delete(key);
  else for await (const o of store.list(key)) await store.delete(o.key);
  if (!store.versions || !store.deleteVersion) return;
  const doomed: Array<{ key: string; versionId: string }> = [];
  for await (const v of store.versions(key)) if (!exact || v.key === key) doomed.push(v);
  for (const v of doomed) await store.deleteVersion(v.key, v.versionId);
}
