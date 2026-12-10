/**
 * Blob clean-up (server phase 3): a unit's blobs that its current manifest does not name are deleted once they are older
 * than `olderThanMs`. A unit whose manifest is missing, unreadable or not a mirror manifest is skipped whole: absence
 * never means deletion. The caller must keep snapshots of the unit from running meanwhile (StorageService.gcAll).
 */
import { forgetRemoteState, MANIFEST_SCHEMA } from './folder-mirror.ts';
import type { ObjectStore } from './object-store.ts';

const SHA = /^[0-9a-f]{64}$/;

/** The blob shas the manifest names, or null when the manifest is missing or cannot be trusted. */
async function referenced(store: ObjectStore, prefix: string): Promise<Set<string> | null> {
  const body = await store.get(`${prefix}/manifest.json`);
  if (!body) return null;
  let m: unknown;
  try { m = JSON.parse(body.toString('utf8')); } catch { return null; }
  if (!m || typeof m !== 'object') return null;
  const { schema, files } = m as { schema?: unknown; files?: unknown };
  if (schema !== MANIFEST_SCHEMA || !Array.isArray(files)) return null;
  const out = new Set<string>();
  for (const f of files as unknown[]) {
    const sha = f && typeof f === 'object' ? (f as { sha256?: unknown }).sha256 : undefined;
    if (typeof sha !== 'string' || !SHA.test(sha)) return null;
    out.add(sha);
  }
  return out;
}

/** Deletes the unit's unreferenced blobs last modified before `now - olderThanMs`. Returns how many were deleted. */
export async function gcBlobs(store: ObjectStore, prefix: string, olderThanMs: number, now: number = Date.now()): Promise<number> {
  const keep = await referenced(store, prefix);
  if (keep === null) return 0;
  const cutoff = now - olderThanMs;
  const blobsPrefix = `${prefix}/blobs/`;
  const doomed: string[] = [];
  for await (const o of store.list(blobsPrefix)) {
    const sha = o.key.slice(blobsPrefix.length);
    if (!keep.has(sha) && o.lastModified < cutoff) doomed.push(o.key);
  }
  let deleted = 0;
  try {
    for (const key of doomed) {
      await store.delete(key);
      deleted += 1;
    }
  } finally {
    // The mirror caches which blobs the bucket has: a deleted one it still counted would never be uploaded again.
    if (doomed.length > 0) forgetRemoteState(prefix);
  }
  return deleted;
}
