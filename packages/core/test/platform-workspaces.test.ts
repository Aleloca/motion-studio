import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { User } from '@motion-studio/shared';
import { Accounts } from '../src/platform/accounts.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { Workspaces, WorkspaceAccessError } from '../src/platform/workspaces.ts';

let dir: string;
let p: PlatformDb;
let ws: Workspaces;
let acc: Accounts;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ms-ws-'));
  p = openPlatformDb(dir);
  ws = new Workspaces(p, dir, () => 1_800_000_000_000);
  acc = new Accounts(p, randomBytes(32), () => 1_800_000_000_000);
});
afterEach(() => p.close());

async function user(email: string, isAdmin = false): Promise<User> {
  const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
  return (await acc.acceptInvite(token, { name: email, password: 'correct horse battery' })).user;
}
const code = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as WorkspaceAccessError).accessCode; } return undefined; };

describe('workspaces', () => {
  it('create makes the folder', async () => {
    const u = await user('a@x.test');
    const w = ws.create(' Acme ', u.id);
    expect(w.name).toBe('Acme');
    expect(existsSync(ws.folderOf(w.id))).toBe(true);
    expect(ws.rename(w.id, 'Beta').name).toBe('Beta');
    expect(code(() => ws.get(randomUUID()))).toBe('workspace-not-found');
  });

  it('listFor: a member sees only their workspaces, a server admin sees all', async () => {
    const a = await user('a@x.test');
    const root = await user('root@x.test', true);
    const w1 = ws.create('One', a.id);
    const w2 = ws.create('Two', a.id);
    ws.setMember(w1.id, a.id, 'member', { isServerAdmin: true });
    expect(ws.listFor(a).map((w) => [w.id, w.role])).toEqual([[w1.id, 'member']]);
    expect(ws.listFor(root).map((w) => [w.id, w.role])).toEqual([[w1.id, 'server-admin'], [w2.id, 'server-admin']]);
    expect(ws.members(w1.id).map((m) => m.email)).toEqual(['a@x.test']);
  });

  it('roleOf returns null for strangers', async () => {
    const a = await user('a@x.test');
    const s = await user('s@x.test');
    const w = ws.create('One', a.id);
    expect(ws.roleOf(s, w.id)).toBeNull();
  });

  it('the last workspace admin cannot be removed or demoted by a workspace admin', async () => {
    const a = await user('a@x.test');
    const b = await user('b@x.test');
    const w = ws.create('One', a.id);
    const as = { isServerAdmin: false };
    ws.setMember(w.id, a.id, 'admin', as);
    expect(code(() => ws.removeMember(w.id, a.id, as))).toBe('last-admin');
    expect(code(() => ws.setMember(w.id, a.id, 'member', as))).toBe('last-admin');
    ws.setMember(w.id, b.id, 'admin', as);
    ws.setMember(w.id, a.id, 'member', as);
    expect(ws.roleOf(a, w.id)).toBe('member');
  });

  it('a server admin can', async () => {
    const a = await user('a@x.test');
    const w = ws.create('One', a.id);
    ws.setMember(w.id, a.id, 'admin', { isServerAdmin: false });
    ws.removeMember(w.id, a.id, { isServerAdmin: true });
    expect(ws.members(w.id)).toEqual([]);
  });
});
