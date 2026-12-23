import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPlatformApp } from '../src/platform/app.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { AuditLog, retentionDays } from '../src/platform/audit.ts';
import { isTotpRequired } from '../src/platform/guards.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import type { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Git } from '../src/git.ts';
import { DbBackups } from '../src/platform/storage/db-backups.ts';
import { StorageService } from '../src/platform/storage/storage-service.ts';
import { MemoryObjectStore } from './helpers/memory-object-store.ts';

const PW = 'correct horse battery';

let dir: string;
let key: Buffer;
let app: FastifyInstance;
let p: PlatformDb;
let acc: Accounts;
let wss: Workspaces;
let audit: AuditLog;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ms-platform-admin-'));
  key = randomBytes(32);
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true });
  p = openPlatformDb(dir);
  acc = new Accounts(p, key);
  wss = new Workspaces(p, dir);
  audit = new AuditLog(p);
});
afterEach(async () => {
  await app.close();
  p.close();
});

let n = 0;
async function makeUser(isAdmin = false) {
  const email = `u${++n}@x.test`;
  const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
  return (await acc.acceptInvite(token, { name: `User ${n}`, password: PW })).user;
}

async function as(email: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: `10.0.0.${n + 1}` });
  const cookie = String(res.headers['set-cookie']).split(';')[0]!;
  return (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, payload: payload as object, headers: { cookie } });
}

async function setup() {
  const admin = await makeUser(true);
  const wsA = wss.create('A', admin.id);
  const wsB = wss.create('B', admin.id);
  const wa = await makeUser(); wss.setMember(wsA.id, wa.id, 'admin', { isServerAdmin: true });
  const member = await makeUser(); wss.setMember(wsA.id, member.id, 'member', { isServerAdmin: true });
  const viewer = await makeUser(); wss.setMember(wsA.id, viewer.id, 'viewer', { isServerAdmin: true });
  return { admin, wsA, wsB, wa, member, viewer };
}

describe('platform admin routes', () => {
  it('a member gets 403 on /api/admin/*', async () => {
    const { member } = await setup();
    const call = await as(member.email);
    for (const url of ['/api/admin/users', '/api/admin/workspaces', '/api/admin/settings', '/api/admin/audit', '/api/admin/audit.csv']) {
      const res = await call('GET', url);
      expect(res.statusCode, url).toBe(403);
      expect(res.json().code).toBe('not-admin');
    }
  });

  it('a server admin lists users, invites with a link, updates users and resets TOTP', async () => {
    const { admin, member, wsA } = await setup();
    const call = await as(admin.email);
    expect((await call('GET', '/api/admin/users')).json()).toHaveLength(4);

    const inv = await call('POST', '/api/admin/invites', { email: 'new@x.test', workspaceId: wsA.id, role: 'viewer' });
    expect(inv.statusCode).toBe(200);
    const link = inv.json().link as string;
    expect(link).toMatch(/^http:\/\/[^/]+\/invite\/[A-Za-z0-9_-]{43}$/);
    expect(acc.inviteInfo(link.split('/invite/')[1]!)?.email).toBe('new@x.test');
    expect((await call('POST', '/api/admin/invites', { email: 'nope' })).json().code).toBe('invalid-request');

    expect((await call('PUT', `/api/admin/users/${member.id}`, { disabled: true })).statusCode).toBe(200);
    expect(acc.listUsers().find((u) => u.id === member.id)?.disabled).toBe(true);
    await call('PUT', `/api/admin/users/${member.id}`, { isAdmin: true, disabled: false });
    expect(acc.listUsers().find((u) => u.id === member.id)).toMatchObject({ isAdmin: true, disabled: false });

    const self = await call('PUT', `/api/admin/users/${admin.id}`, { isAdmin: false });
    expect(self.statusCode).toBe(403);
    expect(self.json().code).toBe('self-change');
    expect((await call('PUT', `/api/admin/users/${admin.id}`, { disabled: true })).statusCode).toBe(403);
    expect((await call('PUT', `/api/admin/users/${randomUUID()}`, { disabled: true })).json().code).toBe('user-not-found');

    expect((await call('POST', `/api/admin/users/${member.id}/reset-totp`)).statusCode).toBe(200);
    const actions = audit.query({ limit: 50 }).entries.map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['admin.invite_created', 'admin.user_updated', 'admin.totp_reset']));
  });

  it('a server admin creates and renames workspaces', async () => {
    const { admin } = await setup();
    const call = await as(admin.email);
    const created = await call('POST', '/api/admin/workspaces', { name: ' Studio ' });
    expect(created.statusCode).toBe(200);
    const ws = created.json();
    expect(ws.name).toBe('Studio');
    expect((await call('PUT', `/api/admin/workspaces/${ws.id}`, { name: 'Renamed' })).json().name).toBe('Renamed');
    expect((await call('GET', '/api/admin/workspaces')).json().map((w: { name: string }) => w.name)).toContain('Renamed');
    expect((await call('PUT', `/api/admin/workspaces/${randomUUID()}`, { name: 'x' })).statusCode).toBe(404);
    expect(audit.query({ action: 'workspace.created' }).entries).toHaveLength(1);
    expect(audit.query({ action: 'workspace.renamed' }).entries).toHaveLength(1);
  });

  it('settings: read, write, and retention below 30 days is refused', async () => {
    const { admin } = await setup();
    const call = await as(admin.email);
    expect((await call('GET', '/api/admin/settings')).json()).toEqual({ requireTotp: false, auditRetentionDays: 365 });
    const low = await call('PUT', '/api/admin/settings', { requireTotp: false, auditRetentionDays: 29 });
    expect(low.statusCode).toBe(400);
    expect(retentionDays(p)).toBe(365);
    expect((await call('PUT', '/api/admin/settings', { requireTotp: false, auditRetentionDays: 90 })).statusCode).toBe(200);
    expect(retentionDays(p)).toBe(90);
    expect(isTotpRequired(p)).toBe(false);
    expect(audit.query({ action: 'admin.settings_changed' }).entries).toHaveLength(1);
  });

  it('a workspace admin manages members of their workspace only (other workspace -> 404)', async () => {
    const { wa, member, wsA, wsB } = await setup();
    const call = await as(wa.email);
    const list = await call('GET', `/api/w/${wsA.id}/members`);
    expect(list.statusCode).toBe(200);
    expect(list.json()).toHaveLength(3); // wa, member, viewer
    expect((await call('PUT', `/api/w/${wsA.id}/members/${member.id}`, { role: 'viewer' })).statusCode).toBe(200);
    expect(wss.roleOf(member, wsA.id)).toBe('viewer');
    expect((await call('DELETE', `/api/w/${wsA.id}/members/${member.id}`)).statusCode).toBe(200);
    expect(wss.roleOf(member, wsA.id)).toBeNull();

    for (const [m, url] of [['GET', `/api/w/${wsB.id}/members`], ['PUT', `/api/w/${wsB.id}/members/${member.id}`], ['DELETE', `/api/w/${wsB.id}/members/${member.id}`], ['GET', `/api/w/${wsB.id}/audit`]] as const) {
      const res = await call(m, url, m === 'PUT' ? { role: 'admin' } : undefined);
      expect(res.statusCode, `${m} ${url}`).toBe(404);
    }
    expect(audit.query({ action: 'workspace.member_set' }).entries).toHaveLength(1);
    expect(audit.query({ action: 'workspace.member_removed' }).entries[0]?.workspaceId).toBe(wsA.id);
  });

  it('a workspace admin cannot pull a non-member in by PUT (404, no membership); a server admin can', async () => {
    const { wa, admin, wsA } = await setup();
    const stranger = await makeUser();
    const call = await as(wa.email);
    const res = await call('PUT', `/api/w/${wsA.id}/members/${stranger.id}`, { role: 'admin' });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('not-found');
    expect((await call('PUT', `/api/w/${wsA.id}/members/${randomUUID()}`, { role: 'admin' })).json().code).toBe('not-found');
    expect(wss.roleOf(stranger, wsA.id)).toBeNull();
    const acall = await as(admin.email);
    expect((await acall('PUT', `/api/w/${wsA.id}/members/${stranger.id}`, { role: 'viewer' })).statusCode).toBe(200);
    expect(wss.roleOf(stranger, wsA.id)).toBe('viewer');
  });

  it('no audit entry carries the invite token or link', async () => {
    const { wa, admin, wsA } = await setup();
    const t1 = (await (await as(wa.email))('POST', `/api/w/${wsA.id}/invites`, { email: 'g1@x.test', role: 'member' })).json().link as string;
    const t2 = (await (await as(admin.email))('POST', '/api/admin/invites', { email: 'g2@x.test' })).json().link as string;
    const dump = JSON.stringify(audit.query({ limit: 500 }).entries);
    for (const link of [t1, t2]) {
      expect(dump).not.toContain(link);
      expect(dump).not.toContain(link.split('/invite/')[1]!);
    }
  });

  it('a workspace admin invites into their workspace and gets a link', async () => {
    const { wa, wsA } = await setup();
    const call = await as(wa.email);
    const res = await call('POST', `/api/w/${wsA.id}/invites`, { email: 'Guest@x.test', role: 'member' });
    expect(res.statusCode).toBe(200);
    const token = (res.json().link as string).split('/invite/')[1]!;
    expect(acc.inviteInfo(token)).toEqual({ email: 'guest@x.test', workspaceId: wsA.id });
    expect((await call('POST', `/api/w/${wsA.id}/invites`, { email: 'bad', role: 'member' })).statusCode).toBe(400);
  });

  it('a workspace admin cannot remove the last admin (409 last-admin)', async () => {
    const { wa, wsA } = await setup();
    const call = await as(wa.email);
    const res = await call('DELETE', `/api/w/${wsA.id}/members/${wa.id}`);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('last-admin');
    expect((await call('PUT', `/api/w/${wsA.id}/members/${wa.id}`, { role: 'member' })).json().code).toBe('last-admin');
  });

  it('a viewer or member gets 403 on members', async () => {
    const { viewer, member, wsA } = await setup();
    for (const u of [viewer, member]) {
      const call = await as(u.email);
      for (const [m, url] of [['GET', `/api/w/${wsA.id}/members`], ['POST', `/api/w/${wsA.id}/invites`], ['GET', `/api/w/${wsA.id}/audit`]] as const) {
        const res = await call(m, url, m === 'POST' ? { email: 'a@x.test', role: 'member' } : undefined);
        expect(res.statusCode, `${u.email} ${m} ${url}`).toBe(403);
        expect(res.json().code).toBe('role');
      }
    }
  });

  it('a server admin manages any workspace', async () => {
    const { admin, wsB, member } = await setup();
    const call = await as(admin.email);
    expect((await call('PUT', `/api/w/${wsB.id}/members/${member.id}`, { role: 'admin' })).statusCode).toBe(200);
    expect((await call('GET', `/api/w/${wsB.id}/members`)).json()).toHaveLength(1);
    expect((await call('GET', `/api/w/${randomUUID()}/members`)).statusCode).toBe(404);
  });

  it('workspace audit shows only that workspace; server audit shows everything', async () => {
    const { admin, wa, wsA, wsB } = await setup();
    const mk = (workspaceId: string | null, action: string) =>
      audit.append({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, workspaceId, action });
    mk(wsA.id, 'x.a'); mk(wsB.id, 'x.b'); mk(null, 'x.server');

    const wcall = await as(wa.email);
    const w = (await wcall('GET', `/api/w/${wsA.id}/audit?workspaceId=${wsB.id}`)).json();
    expect((await wcall('GET', `/api/w/${wsA.id}/audit?workspaceId=none`)).statusCode).toBe(200); // ignored, not validated
    expect(w.entries.length).toBeGreaterThan(0);
    expect(w.entries.every((e: { workspaceId: string }) => e.workspaceId === wsA.id)).toBe(true);
    expect(w.entries.map((e: { action: string }) => e.action)).toContain('x.a');

    const acall = await as(admin.email);
    const all = (await acall('GET', '/api/admin/audit?limit=500')).json().entries.map((e: { action: string }) => e.action);
    expect(all).toEqual(expect.arrayContaining(['x.a', 'x.b', 'x.server']));
    const filtered = (await acall('GET', `/api/admin/audit?action=x.b`)).json().entries;
    expect(filtered).toHaveLength(1);
    expect((await acall('GET', '/api/admin/audit?limit=0')).statusCode).toBe(400);
  });

  it('audit.csv answers text/csv with a Content-Disposition filename and records audit.exported', async () => {
    const { admin, wa, wsA } = await setup();
    const acall = await as(admin.email);
    const res = await acall('GET', '/api/admin/audit.csv');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(String(res.headers['content-disposition'])).toMatch(/attachment; filename="[^"]+\.csv"/);
    expect(res.body.startsWith('at,actor,workspace,action')).toBe(true);
    expect(audit.query({ action: 'audit.exported' }).entries).toHaveLength(1);

    const wcall = await as(wa.email);
    const wres = await wcall('GET', `/api/w/${wsA.id}/audit.csv`);
    expect(wres.statusCode).toBe(200);
    expect(wres.headers['content-type']).toMatch(/^text\/csv/);
    expect(audit.query({ action: 'audit.exported', workspaceId: wsA.id }).entries).toHaveLength(1);
  });

  it('removing someone who is not a member answers 404: no audit entry, no socket hook', async () => {
    const closed: Array<[string, string | undefined]> = [];
    const released: Array<[string, string | undefined]> = [];
    const fakeHost = {
      closeSocketsOf: (u: string, w?: string) => { closed.push([u, w]); }, close: async () => {},
      locks: { releaseAllOf: (u: string, w?: string) => { released.push([u, w]); } },
      onServiceJobSettled: () => () => {},
    };
    const other = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: fakeHost as unknown as WorkspaceHost });
    try {
      const { admin, wa, wsA, member } = await setup();
      const stranger = await makeUser();
      for (const email of [wa.email, admin.email]) {
        const login = await other.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW } });
        const cookie = String(login.headers['set-cookie']).split(';')[0]!;
        for (const userId of [stranger.id, randomUUID()]) {
          const res = await other.inject({ method: 'DELETE', url: `/api/w/${wsA.id}/members/${userId}`, headers: { cookie } });
          expect(res.statusCode, email).toBe(404);
          expect(res.json().code).toBe('not-found');
        }
      }
      expect(audit.query({ action: 'workspace.member_removed' }).entries).toEqual([]);
      expect(closed).toEqual([]);
      // A real member: removed, audited, and their sockets of that workspace closed.
      const login = await other.inject({ method: 'POST', url: '/api/auth/login', payload: { email: wa.email, password: PW } });
      const cookie = String(login.headers['set-cookie']).split(';')[0]!;
      expect((await other.inject({ method: 'DELETE', url: `/api/w/${wsA.id}/members/${member.id}`, headers: { cookie } })).statusCode).toBe(200);
      expect(audit.query({ action: 'workspace.member_removed' }).entries).toHaveLength(1);
      expect(closed).toEqual([[member.id, wsA.id]]);
      // Task 8: and their locks of that workspace released.
      expect(released).toEqual([[member.id, wsA.id]]);
    } finally {
      await other.close();
    }
  });

  it('PUT /api/admin/users/:id applies disabled and isAdmin in one transaction', async () => {
    const { admin, member } = await setup();
    const logged: unknown[] = [];
    const quiet = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, logError: (e) => logged.push(e) });
    const login = await quiet.inject({ method: 'POST', url: '/api/auth/login', payload: { email: admin.email, password: PW } });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const call = (method: 'PUT', url: string, payload: object) => quiet.inject({ method, url, payload, headers: { cookie } });
    // The second write fails: the first is rolled back with it (the user stays enabled, their sessions alive).
    const memberCall = await as(member.email);
    p.db.exec(`CREATE TRIGGER no_admin BEFORE UPDATE OF is_admin ON users BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    const res = await call('PUT', `/api/admin/users/${member.id}`, { disabled: true, isAdmin: true });
    expect(res.statusCode).toBe(500);
    expect(acc.listUsers().find((u) => u.id === member.id)).toMatchObject({ disabled: false, isAdmin: false });
    expect((await memberCall('GET', '/api/auth/me')).statusCode).toBe(200);
    expect(audit.query({ action: 'admin.user_updated' }).entries).toEqual([]);
    p.db.exec('DROP TRIGGER no_admin');
    const ok = await call('PUT', `/api/admin/users/${member.id}`, { disabled: true, isAdmin: true });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ disabled: true, isAdmin: true });
    expect((await memberCall('GET', '/api/auth/me')).statusCode).toBe(401);
    expect(logged).toHaveLength(1);
    await quiet.close();
  });

  it('workspace audit routes answer 404 for an unknown workspace, a server admin included', async () => {
    const { admin } = await setup();
    const call = await as(admin.email);
    for (const url of [`/api/w/${randomUUID()}/audit`, `/api/w/${randomUUID()}/audit.csv`]) {
      const res = await call('GET', url);
      expect(res.statusCode, url).toBe(404);
      expect(res.json().code, url).toBe('not-found');
    }
    expect(audit.query({ action: 'audit.exported' }).entries).toEqual([]);
  });

  it('the server audit filter: workspaceId must be a UUID, or "none" for the server-wide entries only', async () => {
    const { admin, wsA, wsB } = await setup();
    const mk = (workspaceId: string | null, action: string) =>
      audit.append({ actorType: 'user', actorId: admin.id, actorLabel: admin.email, workspaceId, action });
    mk(wsA.id, 'x.a'); mk(wsB.id, 'x.b'); mk(null, 'x.server');
    const call = await as(admin.email);
    for (const bad of ['nope', `${wsA.id}x`, '']) {
      const res = await call('GET', `/api/admin/audit?workspaceId=${encodeURIComponent(bad)}`);
      expect(res.statusCode, bad).toBe(400);
      expect(res.json().code).toBe('invalid-request');
      expect((await call('GET', `/api/admin/audit.csv?workspaceId=${encodeURIComponent(bad)}`)).statusCode, bad).toBe(400);
    }
    const one = (await call('GET', `/api/admin/audit?workspaceId=${wsB.id}`)).json().entries;
    expect(one.map((e: { action: string }) => e.action)).toEqual(['x.b']);
    const none = (await call('GET', '/api/admin/audit?workspaceId=none&limit=500')).json().entries as Array<{ action: string; workspaceId: string | null }>;
    expect(none.map((e) => e.action)).toContain('x.server');
    expect(none.every((e) => e.workspaceId === null)).toBe(true);
    // The CSV of the server-wide entries is recorded as a server-wide export.
    expect((await call('GET', '/api/admin/audit.csv?workspaceId=none')).statusCode).toBe(200);
    expect(audit.query({ action: 'audit.exported' }).entries[0]!.workspaceId).toBeNull();
  });

  it('audit CSV: at most 10,000 rows; a cut export says truncated in its audit entry and an X-Truncated header', async () => {
    const { admin, wsA } = await setup();
    const call = await as(admin.email);
    const insert = p.db.prepare(`INSERT INTO audit_log (at, actor_type, actor_id, actor_label, workspace_id, action) VALUES (?, 'user', ?, ?, ?, 'x.bulk')`);
    const fill = (n: number, workspaceId: string | null) => {
      p.db.exec('BEGIN');
      for (let i = 0; i < n; i++) insert.run(1_800_000_000_000 + i, admin.id, admin.email, workspaceId);
      p.db.exec('COMMIT');
    };
    // Exactly the cap: not truncated.
    fill(10_000, wsA.id);
    const exact = await call('GET', '/api/admin/audit.csv?action=x.bulk');
    expect(exact.statusCode).toBe(200);
    expect(exact.body.trimEnd().split('\r\n')).toHaveLength(10_001); // header + rows
    expect(exact.headers['x-truncated']).toBeUndefined();
    expect(audit.query({ action: 'audit.exported' }).entries[0]!.details).toEqual({ rows: 10_000 });
    // One more: cut at the cap, and said so.
    fill(1, wsA.id);
    const cut = await call('GET', '/api/admin/audit.csv?action=x.bulk');
    expect(cut.body.trimEnd().split('\r\n')).toHaveLength(10_001);
    expect(cut.headers['x-truncated']).toBe('1');
    expect(audit.query({ action: 'audit.exported' }).entries[0]!.details).toEqual({ rows: 10_000, truncated: true });
    // The workspace export has the same cap.
    const wcut = await call('GET', `/api/w/${wsA.id}/audit.csv?action=x.bulk`);
    expect(wcut.headers['x-truncated']).toBe('1');
    expect(wcut.body.trimEnd().split('\r\n')).toHaveLength(10_001);
  });

  it('an admin invite with a role but no workspace is refused 400', async () => {
    const { admin } = await setup();
    const call = await as(admin.email);
    const res = await call('POST', '/api/admin/invites', { email: 'role-only@x.test', role: 'viewer' });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('invalid-request');
    expect(audit.query({ action: 'admin.invite_created' }).entries).toEqual([]);
    expect(p.db.prepare(`SELECT COUNT(*) AS n FROM invites WHERE email = 'role-only@x.test'`).get()).toEqual({ n: 0 });
  });

  it('signed-out requests are refused', async () => {
    const { wsA } = await setup();
    expect((await app.inject({ method: 'GET', url: '/api/admin/users' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/api/w/${wsA.id}/members` })).statusCode).toBe(401);
  });
});

describe('storage status and backup (server phase 3)', () => {
  const SECRET = 'sk-test-secret-value-123';
  const ACCESS = 'AKIA-test-access-key-456';
  let bucket: MemoryObjectStore;
  let storage: StorageService | null = null;
  let withStorage: FastifyInstance | null = null;

  /** An app with a storage service over the memory bucket (the S3 settings sit in the environment, as they do on a server). */
  async function storageApp(held = false) {
    bucket = new MemoryObjectStore();
    vi.stubEnv('S3_SECRET_KEY', SECRET);
    vi.stubEnv('S3_ACCESS_KEY', ACCESS);
    storage = new StorageService({ store: bucket, dataDir: dir, git: new Git(), log: () => {}, endpoint: 'https://s3.example.test', bucket: 'ms-bucket', scanIntervalMs: 3_600_000 });
    storage.attachBackups(new DbBackups(bucket, p, key, Date.now, { logError: () => {} }));
    if (held) storage.holdUntilVerified(async () => { throw new Error('still down'); }, new Error('down'), () => {}, 600_000);
    await app.close();
    withStorage = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, storage });
    app = withStorage;
  }
  afterEach(() => { storage?.close(); storage = null; vi.unstubAllEnvs(); });

  it('GET /api/admin/storage: the status, never a key; a workspace admin (not a server admin) gets 403', async () => {
    const { admin, wa } = await setup();
    await storageApp();
    const res = await (await as(admin.email))('GET', '/api/admin/storage');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ configured: true, endpoint: 'https://s3.example.test', bucket: 'ms-bucket', held: false, failing: 0, failingUnits: [] });
    for (const needle of [SECRET, ACCESS, 'S3_SECRET_KEY', 'S3_ACCESS_KEY', 'secretKey', 'accessKey']) expect(res.body, needle).not.toContain(needle);
    const denied = await (await as(wa.email))('GET', '/api/admin/storage');
    expect(denied.statusCode).toBe(403);
    expect((await (await as(wa.email))('POST', '/api/admin/storage/backup')).statusCode).toBe(403);
  });

  it('a workspace created, a member set or removed, an invite to a workspace accepted: each asks for a database backup soon', async () => {
    const { admin, wsA, member } = await setup();
    await storageApp();
    const asked = vi.spyOn(storage!, 'scheduleBackup');
    const call = await as(admin.email);
    expect((await call('POST', '/api/admin/workspaces', { name: 'New' })).statusCode).toBe(200);
    expect(asked).toHaveBeenCalledTimes(1);
    expect((await call('PUT', `/api/w/${wsA.id}/members/${member.id}`, { role: 'viewer' })).statusCode).toBe(200);
    expect(asked).toHaveBeenCalledTimes(2);
    expect((await call('DELETE', `/api/w/${wsA.id}/members/${member.id}`)).statusCode).toBe(200);
    expect(asked).toHaveBeenCalledTimes(3);
    const { token } = acc.createInvite({ email: 'joins@x.test', isAdmin: false, createdBy: admin.id, workspaceId: wsA.id, role: 'member' });
    expect((await app.inject({ method: 'POST', url: `/api/auth/invite/${token}`, payload: { name: 'Joins', password: PW } })).statusCode).toBe(200);
    expect(asked).toHaveBeenCalledTimes(4);
    // A rename changes no membership: no backup asked for.
    await call('PUT', `/api/admin/workspaces/${wsA.id}`, { name: 'A2' });
    expect(asked).toHaveBeenCalledTimes(4);
  });

  it('storage off (no service): configured false', async () => {
    const { admin } = await setup();
    const res = await (await as(admin.email))('GET', '/api/admin/storage');
    expect(res.json()).toMatchObject({ configured: false, endpoint: null, bucket: null, failingUnits: [] });
  });

  it('failing units come with the workspace name and project slug', async () => {
    const { admin, wsA } = await setup();
    await storageApp();
    const projectDir = join(dir, 'workspaces', wsA.id, 'projects', 'acme');
    const git = new Git();
    await mkdir(projectDir, { recursive: true });
    await git.init(projectDir);
    await writeFile(join(projectDir, 'project.json'), '{}');
    await git.commitAll(projectDir, 'create');
    bucket.failWith('unreachable');
    await storage!.syncUnitNow(projectDir);
    const body = (await (await as(admin.email))('GET', '/api/admin/storage')).json() as { failingUnits: Array<{ unit: string; code: string; message: string }>; lastError: string };
    expect(body.failingUnits).toHaveLength(1);
    expect(body.failingUnits[0]).toMatchObject({ unit: 'A / acme', code: 'unreachable' });
    expect(body.lastError).toMatch(/unreachable/);
  });

  it('POST /api/admin/storage/backup: a new object under backups/db/, answered { at, size }, audited with the actor', async () => {
    const { admin } = await setup();
    await storageApp();
    const res = await (await as(admin.email))('POST', '/api/admin/storage/backup');
    expect(res.statusCode).toBe(200);
    const { at, size } = res.json() as { at: number; size: number };
    expect(at).toBeGreaterThan(0);
    expect(size).toBeGreaterThan(0);
    expect(bucket.keys().filter((k) => /^backups\/db\/\d{8}T\d{6}Z\.sqlite\.sealed$/.test(k))).toHaveLength(1);
    const row = audit.query({ limit: 50 }).entries.find((e) => e.action === 'storage.backup');
    expect(row).toMatchObject({ actorId: admin.id, actorLabel: admin.email });
    expect(JSON.stringify(row)).not.toContain(SECRET);
    const status = (await (await as(admin.email))('GET', '/api/admin/storage')).json() as { lastBackup: { at: number; size: number } };
    expect(status.lastBackup).toEqual({ at, size });
  });

  it('POST backup: storage off -> 409 storage-off; held -> 409 storage-held (nothing written)', async () => {
    const { admin } = await setup();
    const off = await (await as(admin.email))('POST', '/api/admin/storage/backup');
    expect(off.statusCode).toBe(409);
    expect(off.json().code).toBe('storage-off');
    await storageApp(true);
    const held = await (await as(admin.email))('POST', '/api/admin/storage/backup');
    expect(held.statusCode).toBe(409);
    expect(held.json().code).toBe('storage-held');
    expect(bucket.puts).toBe(0);
    expect(audit.query({ limit: 50 }).entries.some((e) => e.action === 'storage.backup')).toBe(false);
    const st = (await (await as(admin.email))('GET', '/api/admin/storage')).json() as { held: boolean; lastError: string };
    expect(st.held).toBe(true);
    expect(st.lastError).toMatch(/could not be checked/);
  });
});
