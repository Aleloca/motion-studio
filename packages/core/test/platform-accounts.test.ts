import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Accounts, AccountError } from '../src/platform/accounts.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { totpCode } from '../src/platform/crypto.ts';

const DAY = 86_400_000;
const META = { ip: '127.0.0.1', userAgent: 'vitest', totpVerified: false };
const PW = 'correct horse battery';

let p: PlatformDb;
let clock: number;
let acc: Accounts;
const key = randomBytes(32);

beforeEach(async () => {
  p = openPlatformDb(await mkdtemp(join(tmpdir(), 'ms-accounts-')));
  clock = 1_800_000_000_000;
  acc = new Accounts(p, key, () => clock);
});
afterEach(() => p.close());

async function makeUser(email = 'a@x.test', isAdmin = false) {
  const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
  return (await acc.acceptInvite(token, { name: 'Ann', password: PW })).user;
}

async function codeOf(msg: Promise<unknown> | (() => unknown)): Promise<string | undefined> {
  try { await (typeof msg === 'function' ? msg() : msg); } catch (e) { return (e as AccountError).accountCode; }
  return undefined;
}

describe('accounts', () => {
  it('invite then accept creates the user and the membership', async () => {
    const admin = await makeUser('admin@x.test', true);
    const wid = randomUUID();
    p.db.prepare('INSERT INTO workspaces (id, name, created_at, created_by) VALUES (?, ?, ?, ?)').run(wid, 'W', clock, admin.id);
    const { token } = acc.createInvite({ email: 'b@x.test', workspaceId: wid, role: 'member', createdBy: admin.id });
    const { user: u, created } = await acc.acceptInvite(token, { name: 'Bob', password: PW });
    expect(created).toBe(true);
    expect(u).toMatchObject({ email: 'b@x.test', name: 'Bob', isAdmin: false, disabled: false, totpEnabled: false });
    const m = p.db.prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?').get(wid, u.id) as { role: string };
    expect(m.role).toBe('member');
    expect((await acc.checkPassword('B@x.test', PW)).id).toBe(u.id);
  });

  it('an existing email only gains the membership', async () => {
    const u = await makeUser();
    const wid = randomUUID();
    p.db.prepare('INSERT INTO workspaces (id, name, created_at, created_by) VALUES (?, ?, ?, ?)').run(wid, 'W', clock, u.id);
    const { token } = acc.createInvite({ email: 'a@x.test', workspaceId: wid, role: 'viewer', createdBy: u.id });
    const again = await acc.acceptInvite(token, { name: 'Other', password: 'whatever-long-pw' });
    expect(again.user.id).toBe(u.id);
    expect(again.created).toBe(false);
    expect(acc.listUsers()).toHaveLength(1);
    expect(p.db.prepare('SELECT role FROM workspace_members WHERE user_id = ?').get(u.id)).toMatchObject({ role: 'viewer' });
  });

  it('an invite never downgrades an existing membership: the sole workspace admin stays admin (the last-admin rule holds)', async () => {
    const u = await makeUser();
    const wid = randomUUID();
    p.db.prepare('INSERT INTO workspaces (id, name, created_at, created_by) VALUES (?, ?, ?, ?)').run(wid, 'W', clock, u.id);
    p.db.prepare('INSERT INTO workspace_members (workspace_id, user_id, role, added_at) VALUES (?, ?, ?, ?)').run(wid, u.id, 'admin', clock);
    const { token } = acc.createInvite({ email: 'a@x.test', workspaceId: wid, role: 'viewer', createdBy: u.id });
    await acc.acceptInvite(token, { name: 'Ann', password: PW });
    expect(p.db.prepare('SELECT role FROM workspace_members WHERE user_id = ?').get(u.id)).toMatchObject({ role: 'admin' });
    // A higher role from an invite still applies.
    p.db.prepare('UPDATE workspace_members SET role = ? WHERE user_id = ?').run('viewer', u.id);
    const up = acc.createInvite({ email: 'a@x.test', workspaceId: wid, role: 'member', createdBy: u.id });
    await acc.acceptInvite(up.token, { name: 'Ann', password: PW });
    expect(p.db.prepare('SELECT role FROM workspace_members WHERE user_id = ?').get(u.id)).toMatchObject({ role: 'member' });
  });

  it('an invite needs a plausible email', () => {
    for (const email of ['totp:abc', 'no-at', 'a@', '@b', 'a@b@c', 'a b@c']) {
      expect(() => acc.createInvite({ email, createdBy: null }), email).toThrow(expect.objectContaining({ accountCode: 'email-invalid' }));
    }
  });

  it('password failures and TOTP failures are separate namespaces', async () => {
    const u = await makeUser();
    const { secret } = acc.beginTotp(u.id);
    acc.confirmTotp(u.id, totpCode(secret, Math.floor(clock / 1000 / 30)));
    clock += 30_000;
    // Five password failures recorded under the user's id as an "email" do not lock the user's TOTP.
    for (let i = 0; i < 5; i++) expect(await codeOf(acc.checkPassword(u.id, 'wrong-password'))).toBe('bad-credentials');
    expect(acc.verifyUserTotp(u.id, totpCode(secret, Math.floor(clock / 1000 / 30)))).toBe(true);
    const kinds = p.db.prepare('SELECT DISTINCT kind FROM login_attempts').all() as Array<{ kind: string }>;
    expect(kinds.map((k) => k.kind)).toEqual(['password']);
  });

  it('an invite works once', async () => {
    const { token } = acc.createInvite({ email: 'a@x.test', createdBy: null });
    await acc.acceptInvite(token, { name: 'A', password: PW });
    expect(await codeOf(acc.acceptInvite(token, { name: 'A', password: PW }))).toBe('invite-invalid');
  });

  it('an expired invite is refused', async () => {
    const { token } = acc.createInvite({ email: 'a@x.test', createdBy: null, ttlDays: 7 });
    clock += 7 * DAY + 1;
    expect(await codeOf(acc.acceptInvite(token, { name: 'A', password: PW }))).toBe('invite-invalid');
  });

  it('a weak password is refused and the invite stays usable', async () => {
    const { token } = acc.createInvite({ email: 'a@x.test', createdBy: null });
    expect(await codeOf(acc.acceptInvite(token, { name: 'A', password: 'short' }))).toBe('password-weak');
    expect((await acc.acceptInvite(token, { name: 'A', password: PW })).user.email).toBe('a@x.test');
  });

  it('bootstrapAdmin only while no admin exists', async () => {
    const b = acc.bootstrapAdmin('root@x.test');
    expect(b).not.toBeNull();
    const { user: u } = await acc.acceptInvite(b!.token, { name: 'Root', password: PW });
    expect(u.isAdmin).toBe(true);
    expect(acc.bootstrapAdmin('other@x.test')).toBeNull();
  });

  it('bootstrapAdmin mints one invite while it is pending, and always checks the email', async () => {
    expect(() => acc.bootstrapAdmin('not-an-email')).toThrow(AccountError);
    expect(acc.bootstrapAdmin('root@x.test')).not.toBeNull();
    expect(acc.bootstrapAdmin('root@x.test')).toBeNull();
    // Another ADMIN_EMAIL gets its own invite.
    const b = acc.bootstrapAdmin('boss@x.test');
    expect(b).not.toBeNull();
    await acc.acceptInvite(b!.token, { name: 'Boss', password: PW });
    expect(() => acc.bootstrapAdmin('still bad')).toThrow(AccountError);
  });

  it('wrong password and unknown email give the same error', async () => {
    await makeUser();
    const a = await acc.checkPassword('a@x.test', 'nope-nope-nope').catch((e: AccountError) => e);
    const b = await acc.checkPassword('ghost@x.test', 'nope-nope-nope').catch((e: AccountError) => e);
    expect(a).toBeInstanceOf(AccountError);
    expect((a as AccountError).accountCode).toBe('bad-credentials');
    expect((b as AccountError).accountCode).toBe('bad-credentials');
    expect((a as AccountError).message).toBe((b as AccountError).message);
    expect((a as AccountError).status).toBe(401);
  });

  it('sixth attempt within 15 min is locked, and allowed again after 15 min', async () => {
    await makeUser();
    for (let i = 0; i < 5; i++) expect(await codeOf(acc.checkPassword('a@x.test', 'bad-bad-bad-bad'))).toBe('bad-credentials');
    expect(await codeOf(acc.checkPassword('a@x.test', PW))).toBe('locked');
    clock += 15 * 60_000 + 1;
    expect((await acc.checkPassword('a@x.test', PW)).email).toBe('a@x.test');
    // success cleared the failures
    for (let i = 0; i < 4; i++) await codeOf(acc.checkPassword('a@x.test', 'bad-bad-bad-bad'));
    expect((await acc.checkPassword('a@x.test', PW)).email).toBe('a@x.test');
  });

  it('a disabled user cannot log in', async () => {
    const u = await makeUser();
    acc.setDisabled(u.id, true);
    expect(await codeOf(acc.checkPassword('a@x.test', PW))).toBe('disabled');
  });

  it('session slides and expires after 30 days', async () => {
    const u = await makeUser();
    const id = acc.createSession(u.id, META);
    expect(acc.session(id)?.userId).toBe(u.id);
    const first = acc.session(id)!.expiresAt;
    clock += 30 * 60_000;
    expect(acc.session(id)!.expiresAt).toBe(first); // not older than 1 h: untouched
    clock += 2 * 3_600_000;
    const slid = acc.session(id)!.expiresAt;
    expect(slid).toBeGreaterThan(first);
    expect(slid).toBe(clock + 30 * DAY);
    clock += 30 * DAY + 1;
    expect(acc.session(id)).toBeNull();
    expect(acc.session('unknown')).toBeNull();
  });

  it('stores only the hash of the session id', async () => {
    const u = await makeUser();
    const id = acc.createSession(u.id, META);
    const rows = p.db.prepare('SELECT id_hash FROM sessions').all() as { id_hash: string }[];
    expect(rows[0]!.id_hash).not.toBe(id);
    expect(rows).toHaveLength(1);
  });

  it('disabling a user kills its sessions', async () => {
    const u = await makeUser();
    const id = acc.createSession(u.id, META);
    acc.setDisabled(u.id, true);
    expect(acc.session(id)).toBeNull();
  });

  it('endSession and endAllSessions', async () => {
    const u = await makeUser();
    const a = acc.createSession(u.id, META);
    const b = acc.createSession(u.id, META);
    acc.endSession(a);
    expect(acc.session(a)).toBeNull();
    expect(acc.session(b)).not.toBeNull();
    acc.endAllSessions(u.id);
    expect(acc.session(b)).toBeNull();
  });

  it('changing the password ends the other sessions only', async () => {
    const u = await makeUser();
    const mine = acc.createSession(u.id, META);
    const other = acc.createSession(u.id, META);
    await acc.setPassword(u.id, PW, 'a brand new password', mine);
    expect(acc.session(other)).toBeNull();
    expect(acc.session(mine)).not.toBeNull();
    expect(await codeOf(acc.setPassword(u.id, 'wrong-current-pw', 'another long password', mine))).toBe('bad-credentials');
    expect(await codeOf(acc.setPassword(u.id, 'a brand new password', 'short', mine))).toBe('password-weak');
    expect((await acc.checkPassword('a@x.test', 'a brand new password')).id).toBe(u.id);
  });

  it('TOTP enrol: begin → confirm with the current code → verifyUserTotp refuses the same code twice', async () => {
    const u = await makeUser();
    const { secret, uri } = acc.beginTotp(u.id);
    expect(uri).toContain(secret);
    expect(acc.listUsers()[0]!.totpEnabled).toBe(false);
    const step = Math.floor(clock / 1000 / 30);
    expect(() => acc.confirmTotp(u.id, '000000' === totpCode(secret, step) ? '111111' : '000000')).toThrow(AccountError);
    acc.confirmTotp(u.id, totpCode(secret, step));
    expect(acc.listUsers()[0]!.totpEnabled).toBe(true);
    // the confirming code is spent
    expect(acc.verifyUserTotp(u.id, totpCode(secret, step))).toBe(false);
    clock += 30_000;
    const next = totpCode(secret, step + 1);
    expect(acc.verifyUserTotp(u.id, next)).toBe(true);
    expect(acc.verifyUserTotp(u.id, next)).toBe(false);
  });

  it('TOTP failures lock the second factor: the fifth within 15 minutes answers locked, for 15 minutes', async () => {
    const u = await makeUser();
    const { secret } = acc.beginTotp(u.id);
    const step = () => Math.floor(clock / 1000 / 30);
    acc.confirmTotp(u.id, totpCode(secret, step()));
    clock += 30_000;
    const wrong = () => (totpCode(secret, step()) === '000000' ? '111111' : '000000');
    for (let i = 0; i < 4; i++) expect(await codeOf(() => acc.checkTotp(u.id, wrong()))).toBe('bad-totp');
    expect(await codeOf(() => acc.checkTotp(u.id, wrong()))).toBe('locked');
    // The right code is refused too while locked, from any path that checks a code.
    expect(await codeOf(() => acc.checkTotp(u.id, totpCode(secret, step())))).toBe('locked');
    expect(await codeOf(acc.disableTotp(u.id, PW, totpCode(secret, step())))).toBe('locked');
    clock += 15 * 60_000 + 1;
    expect(acc.verifyUserTotp(u.id, totpCode(secret, step()))).toBe(true);
  });

  it('markTotpVerified flags the session', async () => {
    const u = await makeUser();
    const id = acc.createSession(u.id, META);
    expect(acc.session(id)!.totpVerified).toBe(false);
    acc.markTotpVerified(id);
    expect(acc.session(id)!.totpVerified).toBe(true);
  });

  it('disableTotp needs password and a valid code', async () => {
    const u = await makeUser();
    const { secret } = acc.beginTotp(u.id);
    const step = Math.floor(clock / 1000 / 30);
    acc.confirmTotp(u.id, totpCode(secret, step));
    clock += 30_000;
    const good = totpCode(secret, step + 1);
    expect(await codeOf(acc.disableTotp(u.id, 'wrong-password-x', good))).toBe('bad-credentials');
    expect(await codeOf(acc.disableTotp(u.id, PW, '123456'))).toBe('bad-totp');
    expect(acc.listUsers()[0]!.totpEnabled).toBe(true);
    await acc.disableTotp(u.id, PW, good);
    expect(acc.listUsers()[0]!.totpEnabled).toBe(false);
  });

  it('resetTotp clears the second factor', async () => {
    const u = await makeUser();
    const { secret } = acc.beginTotp(u.id);
    acc.confirmTotp(u.id, totpCode(secret, Math.floor(clock / 1000 / 30)));
    acc.resetTotp(u.id);
    expect(acc.listUsers()[0]!.totpEnabled).toBe(false);
  });

  it('parallel wrong passwords cannot get past the lockout', async () => {
    await makeUser();
    const codes = await Promise.all(Array.from({ length: 10 }, () => codeOf(acc.checkPassword('a@x.test', 'bad-bad-bad-bad'))));
    expect(codes.filter((c) => c === 'bad-credentials').length).toBeLessThanOrEqual(5);
    expect(codes.filter((c) => c === 'locked').length).toBeGreaterThanOrEqual(5);
    expect(await codeOf(acc.checkPassword('a@x.test', PW))).toBe('locked');
  });

  it('the lock lasts 15 minutes from the fifth failure, even when failures were spread out', async () => {
    await makeUser();
    const t0 = clock;
    for (const min of [0, 3, 6, 9, 14]) {
      clock = t0 + min * 60_000;
      expect(await codeOf(acc.checkPassword('a@x.test', 'bad-bad-bad-bad'))).toBe('bad-credentials');
    }
    clock = t0 + 20 * 60_000;
    expect(await codeOf(acc.checkPassword('a@x.test', PW))).toBe('locked');
    clock = t0 + 29 * 60_000 + 1;
    expect((await acc.checkPassword('a@x.test', PW)).email).toBe('a@x.test');
  });

  it('failures on an unknown email lock it too', async () => {
    for (let i = 0; i < 5; i++) expect(await codeOf(acc.checkPassword('ghost@x.test', 'bad-bad-bad-bad'))).toBe('bad-credentials');
    expect(await codeOf(acc.checkPassword('ghost@x.test', 'bad-bad-bad-bad'))).toBe('locked');
  });

  it('beginTotp and confirmTotp are refused while TOTP is enabled', async () => {
    const u = await makeUser();
    const { secret } = acc.beginTotp(u.id);
    acc.confirmTotp(u.id, totpCode(secret, Math.floor(clock / 1000 / 30)));
    expect(() => acc.beginTotp(u.id)).toThrow(expect.objectContaining({ accountCode: 'totp-already-enabled', status: 409 }));
    expect(() => acc.confirmTotp(u.id, '123456')).toThrow(expect.objectContaining({ accountCode: 'totp-already-enabled' }));
    acc.resetTotp(u.id);
    expect(acc.beginTotp(u.id).secret).toBeTruthy();
  });
});
