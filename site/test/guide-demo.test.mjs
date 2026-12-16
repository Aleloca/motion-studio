// The guide's demo platform server (site/scripts/guide/demo.mjs). It starts the real platform server under tsx with the
// demo agent as Claude Code, so it runs only with GUIDE_DEMO_TEST=1, like the other Chrome-dependent guide work:
//   GUIDE_DEMO_TEST=1 node --test site/test/guide-demo.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './helpers.mjs';
import { startDemo } from '../scripts/guide/demo.mjs';

const skip = process.env.GUIDE_DEMO_TEST !== '1' && 'set GUIDE_DEMO_TEST=1 to start the demo platform server';

test('starts a seeded demo', { skip, timeout: 180_000 }, async () => {
  const parent = realpathSync(tempDir('ms-guide-demo-'));
  const root = join(parent, 'demo');
  const demo = await startDemo({ root });
  try {
    assert.match(demo.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(demo.admin.email, 'ada@example.test');
    const t0 = Date.now();
    const code = await demo.admin.totp();
    assert.match(code, /^\d{6}$/);
    // The code is of a step newer than enrolment's: a sign-in with it right away is accepted.
    const login = await fetch(`${demo.url}/api/auth/login`, { method: 'POST', headers: { origin: demo.url, 'content-type': 'application/json' }, body: JSON.stringify({ email: demo.admin.email, password: demo.admin.password }) });
    assert.equal(login.status, 200, await login.clone().text());
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const verified = await fetch(`${demo.url}/api/auth/totp`, { method: 'POST', headers: { origin: demo.url, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
    assert.equal(verified.status, 200, await verified.clone().text());
    assert.ok(Date.now() - t0 < 31_000);

    const me = await demo.api('GET', '/api/auth/me');
    assert.equal(me.user.email, 'ada@example.test');
    assert.equal(me.user.name, 'Ada Park');
    assert.equal(me.user.isAdmin, true);
    assert.equal(me.user.totpEnabled, true);
    assert.equal(me.totpPending, false);

    const workspaces = await demo.api('GET', '/api/admin/workspaces');
    assert.deepEqual(workspaces.map((w) => w.name), ['Studio North']);
    assert.equal(workspaces[0].id, demo.workspace.id);
    assert.equal(typeof demo.workspace.slug, 'string');

    const members = await demo.api('GET', `/api/w/${demo.workspace.id}/members`);
    const leo = members.find((m) => m.name === 'Leo Marin');
    assert.ok(leo, `Leo is a member: ${JSON.stringify(members)}`);
    assert.equal(leo.role, 'member');

    const accounts = await demo.api('GET', '/api/admin/claude-accounts');
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].label, 'Demo account');
    assert.deepEqual(accounts[0].workspaceIds, [demo.workspace.id]);
  } finally {
    await demo.stop();
  }
  await assert.rejects(fetch(`${demo.url}/api/server-info`), 'the server is gone after stop()');
  rmSync(parent, { recursive: true, force: true });
});

test('refuses a non-empty root', { skip }, async () => {
  const root = tempDir('ms-guide-demo-');
  mkdirSync(join(root, 'left'));
  writeFileSync(join(root, 'left', 'file'), 'x');
  await assert.rejects(startDemo({ root }), /is not empty/);
  rmSync(root, { recursive: true, force: true });
});
