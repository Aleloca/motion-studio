// The guide's demo seed and shot list (site/scripts/guide/demo.mjs, shots.mjs) name only demo data: the hero's brands, people
// at `@example.test`, never a real address, host, user folder or account. Runs without Chrome or a server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO } from '../scripts/guide/demo.mjs';
import { SEED, SHOTS, SHOT_NAMES } from '../scripts/guide/shots.mjs';

const FORBIDDEN = /thecove|farmakom|\/Users\/|aleloca/i;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** Every string inside a value (objects, arrays), and the source of every function. */
function strings(v, out = []) {
  if (typeof v === 'string') out.push(v);
  else if (typeof v === 'function') out.push(String(v));
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out);
  return out;
}

test('the demo seed names only demo data', () => {
  const all = strings([DEMO, SEED, SHOTS]);
  assert.ok(all.length > 20, 'the seed and the shot steps are read');
  for (const s of all) assert.doesNotMatch(s, FORBIDDEN);
  const emails = all.flatMap((s) => s.match(EMAIL) ?? []);
  assert.ok(emails.includes(DEMO.admin.email) && emails.includes(DEMO.member.email), 'the demo people are there');
  for (const e of emails) assert.match(e, /@example\.test$/, e);
});

test('the shot list has the server\'s screens and no retired one', () => {
  const required = ['sign-in', 'totp-enrol', 'workspaces', 'admin-users', 'admin-workspaces', 'admin-claude', 'admin-server',
    'admin-trash', 'admin-audit', 'workspace-members', 'project-archive', 'review-link', 'client-review'];
  for (const n of required) assert.ok(SHOT_NAMES.includes(n), `shot ${n}`);
  for (const n of ['welcome-check', 'delete-confirm']) assert.ok(!SHOT_NAMES.includes(n), `retired shot ${n}`);
  assert.equal(new Set(SHOT_NAMES).size, SHOT_NAMES.length, 'every name once');
  for (const n of SHOT_NAMES) assert.match(n, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, n);
});
