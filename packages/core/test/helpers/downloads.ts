import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { DownloadArea } from '../../src/creatives/download-area.ts';

/** The default roots this test file used: removed once its tests are done, so nothing is left in the OS temp folder. */
const defaults: string[] = [];
/** Removes the default roots made so far (run after each test file's tests). */
export function cleanTestDownloads(): void { for (const root of defaults.splice(0)) rmSync(root, { recursive: true, force: true }); }
afterAll(cleanTestDownloads);

/**
 * Server phase 6: a core's export downloads for a test. `root`: where they go (the test's own temp folder, removed with it);
 * absent: a fresh folder in the OS temp folder (created only if the test exports something), removed after the file's tests.
 */
export function testDownloads(root?: string): DownloadArea {
  if (root) return new DownloadArea(root);
  const fresh = join(tmpdir(), `ms-test-downloads-${randomBytes(6).toString('hex')}`);
  defaults.push(fresh);
  return new DownloadArea(fresh);
}

/** Where an export answer's files are on disk: its download's folder under `root` (the answer names no path of the server). */
export function stagedDir(root: string, answer: { download: { id: string } }): string { return join(root, answer.download.id); }

/** The download folders an area holds now (an export refused before writing leaves none). */
export function stagedFolders(area: DownloadArea): string[] {
  return existsSync(area.root) ? readdirSync(area.root).filter((n) => /^[0-9a-f]{16}$/.test(n)) : [];
}
