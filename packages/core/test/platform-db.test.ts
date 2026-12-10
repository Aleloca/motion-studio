import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { SCHEMA_VERSION, openPlatformDb } from '../src/platform/db.ts';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'ms-platform-')); });

const V1_TABLES = [
  'audit_log', 'invites', 'login_attempts', 'server_settings', 'sessions',
  'users', 'workspace_members', 'workspaces',
];

function addUser(db: import('node:sqlite').DatabaseSync, id: string): void {
  db.prepare(
    `INSERT INTO users (id, email, name, password_hash, is_admin, disabled, created_at)
     VALUES (?, ?, 'N', 'h', 0, 0, 1)`,
  ).run(id, `${id}@x.test`);
}

describe('platform db', () => {
  it('creates every v1 table', () => {
    const p = openPlatformDb(dir);
    const names = (p.db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as { name: string }[])
      .map((r) => r.name);
    for (const t of [...V1_TABLES, 'schema_version']) expect(names).toContain(t);
    p.close();
  });

  it('migrating twice is a no-op', () => {
    openPlatformDb(dir).close();
    const p = openPlatformDb(dir);
    const rows = p.db.prepare('SELECT version FROM schema_version').all() as { version: number }[];
    expect(rows.map((r) => r.version)).toEqual(Array.from({ length: SCHEMA_VERSION }, (_, i) => i + 1));
    p.close();
  });

  it('deleting a user cascades to sessions and memberships', () => {
    const p = openPlatformDb(dir);
    addUser(p.db, 'u1');
    p.db.prepare(`INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('w1','W',1,'u1')`).run();
    p.db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role, added_at) VALUES ('w1','u1','admin',1)`).run();
    p.db.prepare(
      `INSERT INTO sessions (id_hash, user_id, created_at, expires_at, last_seen_at, totp_verified) VALUES ('s','u1',1,2,1,0)`,
    ).run();
    addUser(p.db, 'u2');
    p.db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role, added_at) VALUES ('w1','u2','member',1)`).run();
    p.db.prepare(`DELETE FROM users WHERE id='u1'`).run();
    expect(p.db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 });
    expect(p.db.prepare('SELECT user_id FROM workspace_members').all()).toEqual([{ user_id: 'u2' }]);
    p.close();
  });

  it('role outside admin/member/viewer is refused', () => {
    const p = openPlatformDb(dir);
    addUser(p.db, 'u1');
    p.db.prepare(`INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('w1','W',1,'u1')`).run();
    expect(() =>
      p.db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role, added_at) VALUES ('w1','u1','owner',1)`).run(),
    ).toThrow();
    p.close();
  });
});
