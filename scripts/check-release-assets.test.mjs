import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

const script = fileURLToPath(new URL('./check-release-assets.mjs', import.meta.url));

function check(files) {
  const dir = mkdtempSync(join(tmpdir(), 'release-assets-'));
  try {
    for (const f of files) writeFileSync(join(dir, f), 'version: 0.2.0\n');
    return spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('refuses a latest-mac.yml', () => {
  const r = check(['server-mac.yml', 'latest-mac.yml']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /latest-mac\.yml/);
});

test('refuses a dist with no server yml', () => {
  const r = check(['Motion-Studio.dmg']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /server\*\.yml/);
});

test('accepts server-mac.yml alone', () => {
  const r = check(['server-mac.yml', 'Motion-Studio.dmg']);
  assert.equal(r.status, 0, r.stderr);
});
