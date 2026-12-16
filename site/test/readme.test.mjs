import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { REPO } from './helpers.mjs';

const READMES = ['README.md', 'README.it.md'];
const text = (f) => readFileSync(join(REPO, f), 'utf8');
const slug = (h) => h.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s/g, '-');
const anchors = (md) => new Set([...md.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => slug(m[1])));

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

for (const file of READMES) {
  const md = text(file);

  test(`${file}: README links resolve`, () => {
    const links = [...md.matchAll(/\]\(([^)\s]+)\)/g), ...md.matchAll(/\b(?:href|src)="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(links.length > 0);
    for (const link of links) {
      if (/^(https?:|mailto:)/.test(link)) continue;
      const [path, hash] = link.split('#');
      const target = path ? join(dirname(join(REPO, file)), path) : join(REPO, file);
      assert.ok(existsSync(target), `${file}: ${link}`);
      if (hash && target.endsWith('.md')) {
        assert.ok(anchors(readFileSync(target, 'utf8')).has(hash), `${file}: anchor ${link}`);
      }
    }
  });

  test(`${file}: has #server, the plugin command, and no phase 8`, () => {
    assert.ok(anchors(md).has('server'), 'heading that yields #server');
    assert.ok(md.includes('/plugin marketplace add Aleloca/motion-studio'));
    assert.ok(md.includes('/plugin install motion-studio@motion-studio'));
    assert.ok(!/phase 8|fase 8/i.test(md));
    assert.ok(md.includes('0.2.0'));
    assert.ok(md.split('\n').length <= 160, 'stays short');
  });
}

test('README.md uses the English admin labels, README.it.md the Italian ones', () => {
  assert.ok(!/Amministrazione|Account Claude/.test(text('README.md')));
  assert.ok(!/Administration|Claude accounts/.test(text('README.it.md')));
});

test('neither README nor deploy/ names the maintainer host', () => {
  for (const f of READMES) assert.ok(!/thecove/i.test(text(f)), f);
  for (const p of walk(join(REPO, 'deploy'))) {
    assert.ok(!/thecove/i.test(readFileSync(p, 'utf8')), p);
  }
});

test('deploy/README.md tells the standalone setup to copy its Caddyfile', () => {
  const md = text('deploy/README.md');
  assert.match(md, /cp <repo>\/deploy\/caddy\/Caddyfile\.standalone/);
});
