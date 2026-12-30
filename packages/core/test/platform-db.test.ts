import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

  it('M5: the service objects are looked up by their internal id through an index', () => {
    const p = openPlatformDb(dir);
    const plan = (sql: string) => (p.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join(' ');
    expect(plan(`SELECT * FROM service_objects WHERE kind = 'project' AND workspace_id = 'w' AND project_slug = 's' AND internal_id = 's' AND purged_at IS NULL`))
      .toContain('service_objects_internal');
    expect(plan(`SELECT * FROM service_objects WHERE kind = 'job' AND workspace_id = 'w' AND internal_id = 'j' AND purged_at IS NULL`)).toMatch(/USING INDEX service_objects_/);
    p.close();
  });

  it('v18/v19: gemini and anthropic are accepted as providers of keys and usage, bogus is not', () => {
    const p = openPlatformDb(dir);
    expect(SCHEMA_VERSION).toBe(19);
    addUser(p.db, 'u');
    p.db.prepare(`INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w', 'W', 'u', 1)`).run();
    for (const prov of ['gemini', 'anthropic']) {
      p.db.prepare(`INSERT INTO workspace_secrets (workspace_id, provider, value_enc, set_at) VALUES ('w', ?, 'x', 1)`).run(prov);
      p.db.prepare(`INSERT INTO workspace_usage (workspace_id, month, provider, cost_usd, kind, at) VALUES ('w', '2026-12', ?, 1, 'llm', 1)`).run(prov);
    }
    expect(() => p.db.prepare(`INSERT INTO workspace_secrets (workspace_id, provider, value_enc, set_at) VALUES ('w', 'bogus', 'x', 1)`).run()).toThrow();
    expect(() => p.db.prepare(`INSERT INTO workspace_usage (workspace_id, month, provider, cost_usd, kind, at) VALUES ('w', '2026-12', 'bogus', 1, 'llm', 1)`).run()).toThrow();
    // The /llm calls: metadata rows that go with their workspace.
    p.db.prepare(`INSERT INTO svc_llm_calls (id, client_id, workspace_id, provider, model, input_tokens, cached_input_tokens, output_tokens, cost_usd, tags_json, status, duration_ms, at)
      VALUES ('l_1', 'c', 'w', 'gemini', 'gemini-3.5-flash', 1, 0, 1, 0.1, '{}', 'ok', 1, 1)`).run();
    p.db.prepare(`DELETE FROM workspaces WHERE id = 'w'`).run();
    expect(p.db.prepare('SELECT COUNT(*) AS n FROM svc_llm_calls').get()).toEqual({ n: 0 });
    p.close();
  });

  it('v19: svc_llm_calls gains web_searches, old rows read 0', () => {
    const p = openPlatformDb(dir);
    p.db.exec('DELETE FROM schema_version WHERE version = 19');
    p.db.exec('ALTER TABLE svc_llm_calls DROP COLUMN web_searches');
    addUser(p.db, 'u');
    p.db.prepare(`INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w', 'W', 'u', 1)`).run();
    p.db.prepare(`INSERT INTO svc_llm_calls (id, client_id, workspace_id, provider, model, input_tokens, cached_input_tokens, output_tokens, cost_usd, tags_json, status, duration_ms, at)
      VALUES ('l_1', 'c', 'w', 'gemini', 'gemini-3.5-flash', 1, 0, 1, 0.1, '{}', 'ok', 1, 1)`).run();
    p.close();
    const q = openPlatformDb(dir);
    const cols = q.db.prepare(`PRAGMA table_info(svc_llm_calls)`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: string }>;
    expect(cols.find((c) => c.name === 'web_searches')).toMatchObject({ type: 'INTEGER', notnull: 1, dflt_value: '0' });
    expect(q.db.prepare(`SELECT web_searches AS n FROM svc_llm_calls WHERE id = 'l_1'`).get()).toEqual({ n: 0 });
    q.close();
  });

  it('migrating twice is a no-op', () => {
    openPlatformDb(dir).close();
    const p = openPlatformDb(dir);
    const rows = p.db.prepare('SELECT version FROM schema_version').all() as { version: number }[];
    expect(rows.map((r) => r.version)).toEqual(Array.from({ length: SCHEMA_VERSION }, (_, i) => i + 1));
    p.close();
  });

  it('final review A-M8: a database from a newer server (schema_version above ours) is refused with a clear error, unchanged', () => {
    const p = openPlatformDb(dir);
    p.db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(SCHEMA_VERSION + 1);
    p.close();
    expect(() => openPlatformDb(dir)).toThrow(new RegExp(`newer Motion Studio server \\(schema version ${SCHEMA_VERSION + 1}; this server knows up to ${SCHEMA_VERSION}\\)`));
    // Nothing was migrated or removed: the newer version is still recorded.
    const raw = new DatabaseSync(join(dir, 'platform.sqlite'));
    expect((raw.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(SCHEMA_VERSION + 1);
    raw.close();
  });

  it('v13: the locks of a v12 database are kept, and a lock may now be held via mcp', () => {
    const p = openPlatformDb(dir);
    // Back to v12's table (the old CHECK), with a lock held from the plugin.
    p.db.exec(`DROP TABLE svc_llm_calls; DROP TABLE upload_links; DROP TABLE creative_locks; DELETE FROM schema_version WHERE version >= 13;
      CREATE TABLE creative_locks (workspace_id TEXT NOT NULL, project TEXT NOT NULL, scope TEXT NOT NULL, holder_id TEXT NOT NULL,
        since INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL, takeover_by TEXT, takeover_at INTEGER,
        via TEXT CHECK (via IS NULL OR via = 'plugin'), PRIMARY KEY (workspace_id, project, scope));
      INSERT INTO creative_locks VALUES ('w', 'acme', 'promo', 'u1', 1, 2, 3, NULL, NULL, 'plugin');`);
    expect(() => p.db.exec(`INSERT INTO creative_locks VALUES ('w', 'acme', 'other', 'u1', 1, 2, 3, NULL, NULL, 'mcp')`)).toThrow();
    p.close();
    const again = openPlatformDb(dir);
    // Kept by v13; v15 (0.3.0) then releases the lock the retired plugin held.
    expect(again.db.prepare('SELECT scope, via, last_active_at FROM creative_locks').all()).toEqual([]);
    again.db.exec(`INSERT INTO creative_locks VALUES ('w', 'acme', 'other', 'u1', 1, 2, 3, NULL, NULL, 'mcp')`);
    expect(() => again.db.exec(`INSERT INTO creative_locks VALUES ('w', 'acme', 'third', 'u1', 1, 2, 3, NULL, NULL, 'x')`)).toThrow();
    again.close();
  });

  it('v16: keys, usage and budgets of a v15 database are kept, and Higgsfield is accepted', () => {
    const p = openPlatformDb(dir);
    addUser(p.db, 'u1');
    p.db.prepare(`INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('w1','W',1,'u1')`).run();
    // Back to v15's tables (the old CHECKs, no higgsfield_usd), with a key, a budget and two usage rows.
    p.db.exec(`DROP TABLE svc_llm_calls; DROP TABLE workspace_secrets; DROP TABLE workspace_budgets; DROP TABLE workspace_usage; DELETE FROM schema_version WHERE version >= 16;
      CREATE TABLE workspace_secrets (workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        provider TEXT NOT NULL CHECK (provider IN ('openai','elevenlabs','pexels','unsplash')), value_enc TEXT NOT NULL, set_by TEXT,
        set_at INTEGER NOT NULL, PRIMARY KEY (workspace_id, provider));
      CREATE TABLE workspace_budgets (workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE, total_usd REAL, openai_usd REAL,
        elevenlabs_usd REAL, updated_by TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE workspace_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        month TEXT NOT NULL, provider TEXT NOT NULL CHECK (provider IN ('openai','elevenlabs','claude')), cost_usd REAL NOT NULL, kind TEXT NOT NULL,
        project TEXT, job_id TEXT, actor_id TEXT, at INTEGER NOT NULL);
      CREATE INDEX workspace_usage_workspace_month ON workspace_usage (workspace_id, month);
      INSERT INTO workspace_secrets VALUES ('w1', 'openai', 'sealed', 'u1', 5);
      INSERT INTO workspace_budgets VALUES ('w1', 20, 5, 10, 'u1', 6);
      INSERT INTO workspace_usage (workspace_id, month, provider, cost_usd, kind, project, job_id, actor_id, at) VALUES
        ('w1', '2026-12', 'openai', 0.5, 'images', 'acme', 'j1', 'u1', 7), ('w1', '2026-12', 'claude', 1.25, 'creative', NULL, NULL, 'u1', 8);`);
    p.close();
    const again = openPlatformDb(dir);
    expect(again.db.prepare('SELECT workspace_id, provider, value_enc, set_by, set_at FROM workspace_secrets').all())
      .toEqual([{ workspace_id: 'w1', provider: 'openai', value_enc: 'sealed', set_by: 'u1', set_at: 5 }]);
    expect(again.db.prepare('SELECT * FROM workspace_budgets').all())
      .toEqual([{ workspace_id: 'w1', total_usd: 20, openai_usd: 5, elevenlabs_usd: 10, higgsfield_usd: null, updated_by: 'u1', updated_at: 6 }]);
    expect(again.db.prepare('SELECT id, workspace_id, month, provider, cost_usd, kind, project, job_id, actor_id, at FROM workspace_usage ORDER BY id').all()).toEqual([
      { id: 1, workspace_id: 'w1', month: '2026-12', provider: 'openai', cost_usd: 0.5, kind: 'images', project: 'acme', job_id: 'j1', actor_id: 'u1', at: 7 },
      { id: 2, workspace_id: 'w1', month: '2026-12', provider: 'claude', cost_usd: 1.25, kind: 'creative', project: null, job_id: null, actor_id: 'u1', at: 8 },
    ]);
    again.db.exec(`INSERT INTO workspace_secrets VALUES ('w1', 'higgsfield', 'sealed2', 'u1', 9);
      INSERT INTO workspace_usage (workspace_id, month, provider, cost_usd, kind, at) VALUES ('w1', '2026-12', 'higgsfield', 0.2, 'video', 10);`);
    expect(() => again.db.exec(`INSERT INTO workspace_secrets VALUES ('w1', 'nope', 'x', NULL, 1)`)).toThrow();
    again.close();
  });

  it('v14: upload links keep only the token hash, and go with their connection', () => {
    const p = openPlatformDb(dir);
    addUser(p.db, 'u1');
    p.db.prepare(`INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('w1','W',1,'u1')`).run();
    p.db.prepare(`INSERT INTO mcp_connections (id, user_id, client_id, client_name, created_at) VALUES ('c1','u1','x','Claude',1)`).run();
    p.db.prepare(`INSERT INTO upload_links (token_hash, user_id, connection_id, workspace_id, project, scope, expires_at, created_at) VALUES ('h','u1','c1','w1','acme','library',2,1)`).run();
    expect(p.db.prepare('SELECT files_json FROM upload_links').get()).toEqual({ files_json: '[]' });
    expect(() => p.db.prepare(`INSERT INTO upload_links (token_hash, user_id, connection_id, workspace_id, project, scope, expires_at, created_at) VALUES ('h2','u1','c1','w1','acme','brand',2,1)`).run()).toThrow();
    p.db.prepare(`DELETE FROM mcp_connections WHERE id = 'c1'`).run();
    expect(p.db.prepare('SELECT COUNT(*) AS n FROM upload_links').get()).toEqual({ n: 0 });
    p.close();
  });

  it('v17: the service tables exist and a v16 database upgrades with its rows kept', () => {
    const p = openPlatformDb(dir);
    addUser(p.db, 'u1');
    p.db.prepare(`INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('w1','W',1,'u1')`).run();
    p.db.exec(`DROP TABLE svc_llm_calls; DROP TABLE svc_outbox; DROP TABLE svc_idempotency; DROP TABLE service_objects; DROP TABLE service_clients; DELETE FROM schema_version WHERE version >= 17;`);
    p.close();
    const again = openPlatformDb(dir);
    const names = (again.db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as { name: string }[]).map((r) => r.name);
    for (const t of ['service_clients', 'service_objects', 'svc_idempotency', 'svc_outbox']) expect(names).toContain(t);
    expect(again.db.prepare('SELECT id, name FROM workspaces').all()).toEqual([{ id: 'w1', name: 'W' }]);
    expect(again.db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
    again.db.prepare(`INSERT INTO service_clients (id, workspace_id, name, key_prefix, key_hash, created_by, created_at) VALUES ('c1','w1','Trion','mss_abcdefgh','h','u1',1)`).run();
    expect(() => again.db.prepare(`INSERT INTO service_objects (public_id, client_id, kind, external_ref, workspace_id, internal_id, created_at) VALUES ('p','c1','video','x','w1','i',1)`).run()).toThrow();
    // A job's webhook marks and the outbox's last failure reason (Task 7).
    again.db.prepare(`INSERT INTO service_objects (public_id, client_id, kind, external_ref, workspace_id, internal_id, created_at, event_at, settled_seen_at) VALUES ('j','c1','job',NULL,'w1','i',1,NULL,2)`).run();
    again.db.prepare(`INSERT INTO svc_outbox (event_id, client_id, type, body, created_at, next_at, last_error) VALUES ('e','c1','job.done','{}',1,1,'http-500')`).run();
    again.db.prepare(`DELETE FROM workspaces WHERE id = 'w1'`).run();
    expect(again.db.prepare('SELECT COUNT(*) AS n FROM service_clients').get()).toEqual({ n: 0 });
    expect(again.db.prepare('SELECT COUNT(*) AS n FROM svc_outbox').get()).toEqual({ n: 0 });
    again.close();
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
