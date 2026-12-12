import { sha256Hex } from './composition/hash.ts';

const tags = new Map<string, string>();

/**
 * Server phase 6 (ruling R-T4a): the workspace part of a job key. Job keys reach the clients (`JobSummary.key`, a project's
 * or creative's `jobKey`), so they never carry the server's folder: the workspace root is replaced by the first 16 hex
 * characters of its SHA-256. The tag keeps keys of two roots apart and has no ':' (clients split keys on ':' and read the
 * slugs from the end).
 */
export function jobRootTag(root: string): string {
  let tag = tags.get(root);
  if (tag === undefined) {
    tag = sha256Hex(new TextEncoder().encode(root)).slice(0, 16);
    if (tags.size > 1000) tags.clear();
    tags.set(root, tag);
  }
  return tag;
}
