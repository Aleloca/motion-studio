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
    assert.ok(md.includes('0.3.0'));
    assert.ok(md.split('\n').length <= 160, 'stays short');
  });
}

for (const file of READMES) {
  test(`${file}: README mentions /mcp and the claude mcp add command`, () => {
    const md = text(file);
    assert.match(md, /https:\/\/studio\.example\.com\/mcp/);
    assert.ok(md.includes('claude mcp add --transport http motion-studio https://studio.example.com/mcp'));
    assert.ok(!/clone a project, edit and push|clona un progetto, modifica e fai push/i.test(md), 'the old plugin flow is gone');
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

test('no other product of the maintainer is named', () => {
  const files = [...READMES.map((f) => join(REPO, f)), ...walk(join(REPO, 'deploy')), join(REPO, 'docs/self-hosting.md'), join(REPO, 'docs/self-hosting.it.md')];
  for (const p of files) assert.ok(!/stubwise/i.test(readFileSync(p, 'utf8')), p);
  assert.ok(!walk(join(REPO, 'deploy')).some((p) => /stubwise/i.test(p)));
});

test('README names the bucket and the Settings > General > Language path', () => {
  assert.match(text('README.md'), /S3-compatible bucket/);
  assert.match(text('README.md'), /Settings → General → Language/);
  assert.match(text('README.it.md'), /bucket compatibile S3/);
  assert.match(text('README.it.md'), /Impostazioni → Generali → Lingua/);
});

test('deploy/README.md tells the standalone setup to copy its Caddyfile', () => {
  const md = text('deploy/README.md');
  assert.match(md, /cp <repo>\/deploy\/caddy\/Caddyfile\.standalone/);
});

test('the READMEs say how to let Claude upload a video: the server domain under Capabilities', () => {
  for (const f of READMES) {
    const md = text(f);
    assert.match(md, /Settings → Capabilities|Impostazioni → Capabilities/, f);
    assert.match(md, /studio\.example\.com/, f);
    assert.match(md, /Team/, f);
    assert.match(md, /network egress/, f);
  }
});
