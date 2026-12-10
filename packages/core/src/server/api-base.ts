import type { UrlSigner } from './signed-urls.ts';

/** The public API base of a plain single-user core: the URLs it puts in responses start with it. */
export const DEFAULT_API_BASE = '/api';

/** `path` (starting with `/`, without the `/api` prefix) under the public API base; a trailing `/` of the base is ignored. */
export function apiUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path}`;
}

/**
 * A signed URL of the core route `/api<path>`: the signature covers the path this core serves (the request it later
 * verifies), while the URL handed to the client carries the public base (the platform maps it back to `/api`).
 */
export function signedApiUrl(signer: UrlSigner, base: string, path: string): { url: string; expiresAt: number } {
  const s = signer.sign(`${DEFAULT_API_BASE}${path}`);
  return { url: apiUrl(base, s.url.slice(DEFAULT_API_BASE.length)), expiresAt: s.expiresAt };
}
