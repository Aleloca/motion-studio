import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DownloadArea } from '../../src/creatives/download-area.ts';

/**
 * Server phase 6: a core's export downloads for a test. `root`: where they go (the test's own temp folder, removed with it);
 * absent: a fresh folder in the OS temp folder, created only if the test exports something.
 */
export function testDownloads(root?: string): DownloadArea {
  return new DownloadArea(root ?? join(tmpdir(), 'ms-test-downloads', randomBytes(6).toString('hex')));
}

/** The download folders an area holds now (an export refused before writing leaves none). */
export function stagedFolders(area: DownloadArea): string[] {
  return existsSync(area.root) ? readdirSync(area.root).filter((n) => /^[0-9a-f]{16}$/.test(n)) : [];
}
