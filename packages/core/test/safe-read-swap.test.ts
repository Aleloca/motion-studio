import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * An atomic write (a new file renamed over the old one) that lands between the reader's `lstat` and its open: the reader
 * opens a regular file, but not the one it lstat-ed. It must start over and read the file, never report it as "not a
 * regular file" (a sister read its host's creative.json that way while the host was saved, and looked orphaned).
 * The swap is made to happen exactly there: right after the first `lstat` of the watched path.
 */
const swap = vi.hoisted(() => ({ path: '', left: 0 }));
const replace = (path: string) => {
  writeFileSync(`${path}.tmp`, '{"v":2}');
  renameSync(`${path}.tmp`, path);
};
vi.mock('node:fs/promises', async (orig) => {
  const real = await orig<typeof import('node:fs/promises')>();
  const lstat = (async (p: string, ...rest: unknown[]) => {
    const st = await (real.lstat as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
    if (p === swap.path && swap.left > 0) { swap.left--; replace(p); }
    return st;
  }) as typeof real.lstat;
  return { ...real, default: { ...real, lstat }, lstat };
});
vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>();
  const lstatSync = ((p: string, ...rest: unknown[]) => {
    const st = (real.lstatSync as (...a: unknown[]) => unknown)(p, ...rest);
    if (p === swap.path && swap.left > 0) { swap.left--; replace(p); }
    return st;
  }) as typeof real.lstatSync;
  return { ...real, default: { ...real, lstatSync }, lstatSync };
});
const { readRegularFile, readRegularFileSync } = await import('../src/safe-read.ts');

let dir = '';
afterEach(() => { swap.path = ''; swap.left = 0; if (dir) rmSync(dir, { recursive: true, force: true }); dir = ''; });
const file = () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-safe-swap-'));
  const p = join(dir, 'creative.json');
  writeFileSync(p, '{"v":1}');
  return p;
};

describe('a file replaced by an atomic write while it is read', () => {
  it('readRegularFile starts over and reads the new file', async () => {
    const p = file();
    Object.assign(swap, { path: p, left: 1 });
    const r = await readRegularFile(p, 100);
    expect(swap.left).toBe(0);
    expect(r.kind === 'file' && r.data.toString()).toBe('{"v":2}');
  });
  it('readRegularFileSync starts over and reads the new file', () => {
    const p = file();
    Object.assign(swap, { path: p, left: 1 });
    const r = readRegularFileSync(p, 100);
    expect(swap.left).toBe(0);
    expect(r.kind === 'file' && r.data.toString()).toBe('{"v":2}');
  });
  it('a path that keeps changing under every attempt is still refused (no endless loop)', async () => {
    const p = file();
    Object.assign(swap, { path: p, left: 1_000 });
    expect(await readRegularFile(p, 100)).toEqual({ kind: 'special' });
    expect(readRegularFileSync(p, 100)).toEqual({ kind: 'special' });
  });
});
