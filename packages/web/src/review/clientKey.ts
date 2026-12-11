// What the client review page keeps in this browser: its client key (which notes are "mine"), the name the client typed,
// and the newest round it has shown. Storage can be off (private windows, blocked cookies): the page then still works for
// the visit, with the values kept in memory.

export const CLIENT_KEY = 'ms-review-client';
export const NAME_KEY = 'ms-review-name';
export const seenKey = (linkId: string) => `ms-review-seen:${linkId}`;
const KEY_RE = /^[A-Za-z0-9_-]{16,128}$/;
export const NAME_MAX = 80;

const memory = new Map<string, string>();

/** Storage first; then memory, which holds what storage refused (some browsers read fine but throw on every write). */
export function readStored(key: string): string | null {
  try {
    const v = localStorage.getItem(key);
    if (v !== null) return v;
  } catch { /* storage off: memory only */ }
  return memory.get(key) ?? null;
}

/** Tests: forget the in-memory values. */
export function resetStoredMemoryForTests(): void { memory.clear(); }

export function writeStored(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { memory.set(key, value); }
}

export function base64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** This browser's client key: 32 random bytes, base64url, made once and kept. */
export function clientKey(): string {
  const stored = readStored(CLIENT_KEY);
  if (stored && KEY_RE.test(stored)) return stored;
  const key = base64url(crypto.getRandomValues(new Uint8Array(32)));
  writeStored(CLIENT_KEY, key);
  return key;
}

/** The name the client typed (1–80 characters), or null. */
export function storedName(): string | null {
  const v = readStored(NAME_KEY)?.trim() ?? '';
  return v && v.length <= NAME_MAX ? v : null;
}

/** The newest round number this browser has shown for a link (0: none). */
export function seenRound(linkId: string): number {
  const n = Number(readStored(seenKey(linkId)));
  return Number.isInteger(n) && n > 0 ? n : 0;
}
