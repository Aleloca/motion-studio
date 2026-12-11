import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyReply } from 'fastify';

/** How long a signed media URL lasts; the client page renews it by reading the state again. */
export const REVIEW_MEDIA_TTL_MS = 6 * 3600_000;

const SIG = /^(\d{1,16})\.([A-Za-z0-9_-]{43})$/;

/**
 * Server phase 5: the signatures of the client's media URLs (`/r-media/<link>/<round>/<file>?s=<exp>.<mac>`). The MAC is
 * HMAC-SHA256 over `"<link>\n<generation>\n<round>\n<file>\n<exp>"`, keyed by `hkdf(SECRET_KEY, 'review-media')`: the URLs
 * survive a restart, never carry the token, and stop working when the link is regenerated (its generation changes).
 */
export class ReviewMediaSigner {
  private readonly key: Buffer;

  constructor(secretKey: Buffer, private readonly now: () => number = Date.now, private readonly ttlMs = REVIEW_MEDIA_TTL_MS) {
    this.key = Buffer.from(hkdfSync('sha256', secretKey, Buffer.alloc(0), 'review-media', 32));
  }

  sign(link: { id: string; generation: number }, roundId: string, file: string): string {
    const exp = this.now() + this.ttlMs;
    return `${exp}.${this.mac(link, roundId, file, exp).toString('base64url')}`;
  }

  /** Whether `s` was signed for this link generation, round and file and has not expired; the MAC compared in constant time. */
  verify(link: { id: string; generation: number }, roundId: string, file: string, s: string | undefined): boolean {
    const m = SIG.exec(s ?? '');
    if (!m) return false;
    const exp = Number(m[1]);
    const given = Buffer.from(m[2]!, 'base64url');
    const want = this.mac(link, roundId, file, exp);
    const same = given.length === want.length && timingSafeEqual(given, want);
    return same && exp > this.now();
  }

  private mac(link: { id: string; generation: number }, roundId: string, file: string, exp: number): Buffer {
    return createHmac('sha256', this.key).update(`${link.id}\n${link.generation}\n${roundId}\n${file}\n${exp}`).digest();
  }
}

/**
 * Sends `rel` under `base` the way `sendConfinedFile` does, for the client's media: no `..`, no absolute path, a regular
 * file with one link, and its real path exactly `realpath(base)/rel` (no symlink at any level below `base`). Answers with
 * the media headers (sandboxed, same-origin, no referrer, private cache); `reply.sendFile` gives Range and 206. False when
 * the file does not qualify (the caller answers 404).
 */
export async function sendReviewMedia(reply: FastifyReply, base: string, rel: string): Promise<FastifyReply | false> {
  const parts = rel.split('/');
  if (rel.startsWith('/') || parts.some((p) => p === '' || p === '.' || p === '..' || p.includes('\\') || p.includes('\0'))) return false;
  const path = join(base, ...parts);
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.nlink !== 1) return false;
  const [real, realBase] = await Promise.all([realpath(path).catch(() => null), realpath(base).catch(() => null)]);
  if (!real || !realBase || real !== join(realBase, ...parts)) return false;
  reply
    .header('Content-Security-Policy', 'sandbox')
    .header('X-Content-Type-Options', 'nosniff')
    .header('Cross-Origin-Resource-Policy', 'same-origin')
    .header('Referrer-Policy', 'no-referrer')
    .header('Cache-Control', 'private, max-age=3600');
  return reply.sendFile(parts.join('/'), realBase, { cacheControl: false, dotfiles: 'deny' });
}
