import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface PlatformDb {
  db: DatabaseSync;
  close(): void;
}

/** Latest schema version; bump together with a new entry in MIGRATIONS. */
export const SCHEMA_VERSION = 19;

const MIGRATIONS: Record<number, string> = {
  1: `
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      totp_secret_enc TEXT,
      totp_last_step INTEGER,
      is_admin INTEGER NOT NULL DEFAULT 0,
      disabled INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE sessions (
      id_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      ip TEXT,
      user_agent TEXT,
      totp_verified INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE login_attempts (
      email TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      created_by TEXT NOT NULL
    );
    CREATE TABLE invites (
      token_hash TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0,
      workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
      role TEXT,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      accepted_at INTEGER
    );
    CREATE TABLE workspace_members (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('admin','member','viewer')),
      added_at INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, user_id)
    );
    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      actor_type TEXT NOT NULL CHECK (actor_type IN ('user','agent','plugin','client','system')),
      actor_id TEXT,
      actor_label TEXT NOT NULL,
      workspace_id TEXT,
      action TEXT NOT NULL,
      target TEXT,
      details_json TEXT,
      ip TEXT,
      client TEXT,
      cost_usd REAL
    );
    CREATE INDEX audit_log_workspace_at ON audit_log (workspace_id, at);
    CREATE INDEX audit_log_at ON audit_log (at);
    CREATE TABLE server_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );
  `,
  2: `ALTER TABLE users ADD COLUMN totp_pending_enc TEXT;`,
  // Password and TOTP failures in separate namespaces: no login "email" can count against a user's second factor.
  3: `ALTER TABLE login_attempts ADD COLUMN kind TEXT NOT NULL DEFAULT 'password' CHECK (kind IN ('password', 'totp'));
      CREATE INDEX login_attempts_kind_email_at ON login_attempts (kind, email, at);`,
  // Server phase 2: provider keys per workspace, sealed under SECRET_KEY (never returned by any API).
  4: `
    CREATE TABLE workspace_secrets (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('openai','elevenlabs','pexels','unsplash')),
      value_enc TEXT NOT NULL,
      set_by TEXT,
      set_at INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, provider)
    );
  `,
  // Server phase 2: monthly budgets per workspace (null = no cap) and the usage they are checked against (spec §2.7, §16).
  // `month` is the UTC calendar month the usage was recorded in ('YYYY-MM'); provider `claude` rows are shown, never capped.
  5: `
    CREATE TABLE workspace_budgets (
      workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
      total_usd REAL,
      openai_usd REAL,
      elevenlabs_usd REAL,
      updated_by TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE workspace_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      month TEXT NOT NULL,
      provider TEXT NOT NULL CHECK (provider IN ('openai','elevenlabs','claude')),
      cost_usd REAL NOT NULL,
      kind TEXT NOT NULL,
      project TEXT,
      job_id TEXT,
      actor_id TEXT,
      at INTEGER NOT NULL
    );
    CREATE INDEX workspace_usage_workspace_month ON workspace_usage (workspace_id, month);
  `,
  // Server phase 2: git credentials (token sealed under SECRET_KEY, never returned) and the codebases of each workspace
  // (spec §2.15, §16). A codebase's files live in `<dataDir>/workspaces/<id>/codebases/<codebase id>/`.
  6: `
    CREATE TABLE workspace_git_credentials (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      host TEXT NOT NULL,
      username TEXT NOT NULL,
      token_enc TEXT NOT NULL,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE (workspace_id, host)
    );
    CREATE TABLE workspace_codebases (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('git','zip')),
      url TEXT,
      ref TEXT,
      status TEXT NOT NULL CHECK (status IN ('ready','syncing','error')),
      error TEXT,
      size_bytes INTEGER,
      synced_at INTEGER,
      created_by TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX workspace_codebases_workspace ON workspace_codebases (workspace_id);
  `,
  // Server phase 4 (integrated Claude Code), every table of the phase in one step: the Claude accounts (token sealed under
  // SECRET_KEY, created only from the admin screen) and their order of use per workspace, the agent runs, the queue limits of
  // a workspace (server limits live in `server_settings`: `queue.server.agent|render`, `queue.workspace.agent|render`) and
  // the creative locks.
  7: `
    CREATE TABLE claude_accounts (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('oauth-token','api-key')),
      secret_enc TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','error')),
      limited_until INTEGER,
      last_error TEXT,
      last_used_at INTEGER,
      created_at INTEGER NOT NULL,
      created_by TEXT NOT NULL
    );
    CREATE TABLE workspace_claude_accounts (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      account_id TEXT NOT NULL REFERENCES claude_accounts(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, account_id)
    );
    CREATE TABLE agent_runs (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      project TEXT NOT NULL,
      creative TEXT,
      kind TEXT NOT NULL,
      started_by TEXT,
      account_id TEXT,
      session_id TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      outcome TEXT,
      cost_usd REAL,
      error TEXT
    );
    CREATE INDEX agent_runs_session ON agent_runs (session_id);
    CREATE INDEX agent_runs_workspace_started ON agent_runs (workspace_id, started_at);
    CREATE TABLE workspace_limits (
      workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
      agent INTEGER,
      render INTEGER
    );
    CREATE TABLE creative_locks (
      workspace_id TEXT NOT NULL,
      project TEXT NOT NULL,
      scope TEXT NOT NULL,
      holder_id TEXT NOT NULL,
      since INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL,
      takeover_by TEXT,
      takeover_at INTEGER,
      PRIMARY KEY (workspace_id, project, scope)
    );
  `,
  // Phase 5: client review links (spec §2.13, §8): one link per creative group, its rounds (one per publication), the
  // client's notes pinned to a moment and a point, the team's replies and who opened which round.
  8: `
    CREATE TABLE review_links (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      project TEXT NOT NULL,
      scope TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      token_sealed TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','read-only','disabled')),
      locale TEXT NOT NULL CHECK (locale IN ('it','en')),
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (workspace_id, project, scope)
    );
    CREATE TABLE review_rounds (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      link_id TEXT NOT NULL REFERENCES review_links(id) ON DELETE CASCADE,
      number INTEGER NOT NULL,
      creative TEXT NOT NULL,
      version INTEGER NOT NULL,
      files_json TEXT NOT NULL,
      changelog TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','sent','imported')),
      decision TEXT CHECK (decision IN ('approved','changes')),
      message TEXT,
      sent_by TEXT,
      sent_at INTEGER,
      imported_at INTEGER,
      published_by TEXT NOT NULL,
      published_at INTEGER NOT NULL,
      UNIQUE (link_id, number)
    );
    CREATE TABLE review_notes (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      round_id TEXT NOT NULL REFERENCES review_rounds(id) ON DELETE CASCADE,
      file TEXT NOT NULL,
      t REAL,
      x REAL,
      y REAL,
      text TEXT NOT NULL,
      author TEXT NOT NULL,
      client_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','answered')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX review_notes_round ON review_notes (round_id, created_at);
    CREATE TABLE review_replies (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      note_id TEXT NOT NULL REFERENCES review_notes(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('resolved','answered')),
      text TEXT NOT NULL,
      author_type TEXT NOT NULL CHECK (author_type IN ('user','agent')),
      author_label TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE review_views (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      round_id TEXT NOT NULL REFERENCES review_rounds(id) ON DELETE CASCADE,
      client_hash TEXT NOT NULL,
      first_at INTEGER NOT NULL,
      PRIMARY KEY (round_id, client_hash)
    );
  `,
  // Phase 7: the plugin for local Claude Code. Its API tokens (only their sha256 is kept) and the one-minute OAuth codes
  // that the consent screen hands to the plugin's loopback redirect.
  9: `
    CREATE TABLE api_tokens (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      last_used_at INTEGER, revoked_at INTEGER
    );
    CREATE INDEX api_tokens_user ON api_tokens(user_id);
    CREATE TABLE oauth_codes (
      code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), code_challenge TEXT NOT NULL,
      redirect_uri TEXT NOT NULL, client_name TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
  `,
  // Phase 7: a lock held from Claude Code says so (`via = 'plugin'`, from the holder's last take or heartbeat; NULL: the app).
  10: `ALTER TABLE creative_locks ADD COLUMN via TEXT CHECK (via IS NULL OR via = 'plugin');`,
  // The Cestino: one record per deleted project, its folder in the server trash (`folder`, the dated folder). The project's
  // rows in review_links, agent_runs and workspace_usage are re-keyed to `~trash:<id>` meanwhile (its locks are released).
  11: `
    CREATE TABLE project_trash (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, slug TEXT NOT NULL, name TEXT NOT NULL, folder TEXT NOT NULL, size_bytes INTEGER, deleted_by TEXT, deleted_at INTEGER NOT NULL);
  `,
  // Remote MCP: the OAuth clients of the connectors (registered by DCR, or a CIMD document cached for an hour), their
  // one-minute codes, the connections (one per consent) and their access and refresh tokens (only the sha256 is kept).
  12: `
    CREATE TABLE oauth_clients (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('dcr','cimd')),
      created_at INTEGER NOT NULL, fetched_at INTEGER
    );
    CREATE TABLE mcp_codes (
      code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), client_id TEXT NOT NULL, client_name TEXT NOT NULL,
      code_challenge TEXT NOT NULL, redirect_uri TEXT NOT NULL, resource TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE mcp_connections (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), client_id TEXT NOT NULL, client_name TEXT NOT NULL,
      created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER
    );
    CREATE INDEX mcp_connections_user ON mcp_connections(user_id);
    CREATE TABLE mcp_tokens (
      token_hash TEXT PRIMARY KEY, connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('access','refresh')), expires_at INTEGER NOT NULL, rotated_at INTEGER
    );
    CREATE INDEX mcp_tokens_connection ON mcp_tokens(connection_id);
  `,
  // Remote MCP: a lock held through a connector says so (`via = 'mcp'`, its own expiry). SQLite cannot change a CHECK in
  // place: the table is rebuilt with its rows.
  13: `
    CREATE TABLE creative_locks_v13 (
      workspace_id TEXT NOT NULL,
      project TEXT NOT NULL,
      scope TEXT NOT NULL,
      holder_id TEXT NOT NULL,
      since INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL,
      takeover_by TEXT,
      takeover_at INTEGER,
      via TEXT CHECK (via IS NULL OR via IN ('plugin', 'mcp')),
      PRIMARY KEY (workspace_id, project, scope)
    );
    INSERT INTO creative_locks_v13 (workspace_id, project, scope, holder_id, since, last_seen_at, last_active_at, takeover_by, takeover_at, via)
      SELECT workspace_id, project, scope, holder_id, since, last_seen_at, last_active_at, takeover_by, takeover_at, via FROM creative_locks;
    DROP TABLE creative_locks;
    ALTER TABLE creative_locks_v13 RENAME TO creative_locks;
  `,
  // Remote MCP (spec §5.7): the upload links (`/u/<token>`, 15 minutes; only the token's sha256 is kept), each for one person
  // through one connection, one project and one scope, with the files it received (`files_json`, for `upload_status`).
  14: `
    CREATE TABLE upload_links (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      project TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('library', 'reference')),
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      files_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE INDEX upload_links_expires ON upload_links(expires_at);
  `,
  // 0.3.0 (spec §5.10, the user's decision): the local plugin is retired. Every plugin token still live is revoked (the rows
  // stay, for the history), the plugin's one-minute codes go, and a lock last held from the plugin is released (nothing
  // can keep it any more). The audit rows the plugin wrote stay as they are.
  15: `
    UPDATE api_tokens SET revoked_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE revoked_at IS NULL;
    DROP TABLE IF EXISTS oauth_codes;
    DELETE FROM creative_locks WHERE via = 'plugin';
  `,
  // Higgsfield video clips: the third provider's monthly cap, and its key and usage rows (the CHECKs of the two tables
  // listed the providers, so they are rebuilt with 'higgsfield' in them).
  16: `
    CREATE TABLE workspace_budgets_v16 (
      workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
      total_usd REAL,
      openai_usd REAL,
      elevenlabs_usd REAL,
      higgsfield_usd REAL,
      updated_by TEXT,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO workspace_budgets_v16 (workspace_id, total_usd, openai_usd, elevenlabs_usd, updated_by, updated_at)
      SELECT workspace_id, total_usd, openai_usd, elevenlabs_usd, updated_by, updated_at FROM workspace_budgets;
    DROP TABLE workspace_budgets;
    ALTER TABLE workspace_budgets_v16 RENAME TO workspace_budgets;
    CREATE TABLE workspace_secrets_v16 (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('openai','elevenlabs','pexels','unsplash','higgsfield')),
      value_enc TEXT NOT NULL,
      set_by TEXT,
      set_at INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, provider)
    );
    INSERT INTO workspace_secrets_v16 (workspace_id, provider, value_enc, set_by, set_at)
      SELECT workspace_id, provider, value_enc, set_by, set_at FROM workspace_secrets;
    DROP TABLE workspace_secrets;
    ALTER TABLE workspace_secrets_v16 RENAME TO workspace_secrets;
    CREATE TABLE workspace_usage_v16 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      month TEXT NOT NULL,
      provider TEXT NOT NULL CHECK (provider IN ('openai','elevenlabs','higgsfield','claude')),
      cost_usd REAL NOT NULL,
      kind TEXT NOT NULL,
      project TEXT,
      job_id TEXT,
      actor_id TEXT,
      at INTEGER NOT NULL
    );
    INSERT INTO workspace_usage_v16 (id, workspace_id, month, provider, cost_usd, kind, project, job_id, actor_id, at)
      SELECT id, workspace_id, month, provider, cost_usd, kind, project, job_id, actor_id, at FROM workspace_usage;
    DROP TABLE workspace_usage;
    ALTER TABLE workspace_usage_v16 RENAME TO workspace_usage;
    CREATE INDEX workspace_usage_workspace_month ON workspace_usage (workspace_id, month);
  `,
  17: `
    CREATE TABLE IF NOT EXISTS service_clients (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL,
      prev_key_hash TEXT,
      prev_key_until INTEGER,
      webhook_url TEXT,
      webhook_secret_enc TEXT,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS service_clients_workspace ON service_clients (workspace_id);
    CREATE INDEX IF NOT EXISTS service_clients_key_hash ON service_clients (key_hash);
    CREATE TABLE IF NOT EXISTS service_objects (
      public_id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES service_clients(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('project','asset','creative','job')),
      external_ref TEXT,
      workspace_id TEXT NOT NULL,
      project_slug TEXT,
      internal_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      purged_at INTEGER,
      meta TEXT,
      -- A job's webhook event (spec §8): when it was written (or given up: its creative is gone), and when the platform first
      -- saw the job settled (the start of its wait for the final cost). Null: not yet.
      event_at INTEGER,
      settled_seen_at INTEGER,
      UNIQUE (client_id, kind, external_ref)
    );
    CREATE INDEX IF NOT EXISTS service_objects_client_kind ON service_objects (client_id, kind, created_at);
    CREATE INDEX IF NOT EXISTS service_objects_job_event ON service_objects (workspace_id) WHERE kind = 'job' AND event_at IS NULL AND purged_at IS NULL;
    -- Every request of a person to a project asks whether it is a client's (byInternal), every settled job whose it is.
    CREATE INDEX IF NOT EXISTS service_objects_internal ON service_objects (workspace_id, project_slug, kind, internal_id);
    CREATE INDEX IF NOT EXISTS service_objects_workspace_internal ON service_objects (workspace_id, internal_id);
    CREATE TABLE IF NOT EXISTS svc_idempotency (
      client_id TEXT NOT NULL REFERENCES service_clients(id) ON DELETE CASCADE,
      route TEXT NOT NULL,
      key TEXT NOT NULL,
      body_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','done')),
      response_status INTEGER,
      response_body TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (client_id, route, key)
    );
    CREATE TABLE IF NOT EXISTS svc_outbox (
      event_id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES service_clients(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL,
      delivered_at INTEGER,
      failed_at INTEGER,
      -- Why the last attempt failed (http-500, timeout, blocked-address, redirect, network, no-url, revoked).
      last_error TEXT
    );
    CREATE INDEX IF NOT EXISTS svc_outbox_due ON svc_outbox (next_at) WHERE delivered_at IS NULL AND failed_at IS NULL;
  `,
  // /llm (service API phase 2): Gemini and Anthropic are providers of keys and usage, so the CHECKs of the two tables that
  // listed them are rebuilt (as migration 16 did), and the `/llm` calls get their table.
  18: `
    CREATE TABLE workspace_secrets_v18 (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('openai','elevenlabs','pexels','unsplash','higgsfield','gemini','anthropic')),
      value_enc TEXT NOT NULL,
      set_by TEXT,
      set_at INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, provider)
    );
    INSERT INTO workspace_secrets_v18 (workspace_id, provider, value_enc, set_by, set_at)
      SELECT workspace_id, provider, value_enc, set_by, set_at FROM workspace_secrets;
    DROP TABLE workspace_secrets;
    ALTER TABLE workspace_secrets_v18 RENAME TO workspace_secrets;
    CREATE TABLE workspace_usage_v18 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      month TEXT NOT NULL,
      provider TEXT NOT NULL CHECK (provider IN ('openai','elevenlabs','higgsfield','gemini','anthropic','claude')),
      cost_usd REAL NOT NULL,
      kind TEXT NOT NULL,
      project TEXT,
      job_id TEXT,
      actor_id TEXT,
      at INTEGER NOT NULL
    );
    INSERT INTO workspace_usage_v18 (id, workspace_id, month, provider, cost_usd, kind, project, job_id, actor_id, at)
      SELECT id, workspace_id, month, provider, cost_usd, kind, project, job_id, actor_id, at FROM workspace_usage;
    DROP TABLE workspace_usage;
    ALTER TABLE workspace_usage_v18 RENAME TO workspace_usage;
    CREATE INDEX workspace_usage_workspace_month ON workspace_usage (workspace_id, month);
    -- One row per /llm call (design §6): metadata only, never a prompt, an attachment or an answer.
    CREATE TABLE IF NOT EXISTS svc_llm_calls (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      provider TEXT NOT NULL, model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL, cached_input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
      cost_usd REAL NOT NULL, tags_json TEXT NOT NULL, status TEXT NOT NULL,
      duration_ms INTEGER NOT NULL, at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS svc_llm_calls_client_at ON svc_llm_calls (client_id, at);
  `,
  // /llm delivery 2: the web searches a call was billed (searches are paid even when the call fails).
  // SQLite has no ADD COLUMN IF NOT EXISTS: migrate() skips the statement when a rewound test database already has it.
  19: `
    ALTER TABLE svc_llm_calls ADD COLUMN web_searches INTEGER NOT NULL DEFAULT 0;
  `,
};

function migrate(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number | null };
  const current = row.v ?? 0;
  // Final review A-M8: a database written by a newer server (a downgrade, or a backup restored from one) is never opened:
  // this version does not know its tables and could damage them.
  if (current > SCHEMA_VERSION) {
    throw new Error(`The platform database is from a newer Motion Studio server (schema version ${current}; this server knows up to ${SCHEMA_VERSION}). Start the newer server again, or restore a backup made by this version.`);
  }
  for (let v = current + 1; v <= SCHEMA_VERSION; v++) {
    const sql = MIGRATIONS[v];
    if (!sql) throw new Error(`Missing platform migration v${v}`);
    db.exec('BEGIN');
    try {
      const hasWebSearches = v === 19
        && (db.prepare('PRAGMA table_info(svc_llm_calls)').all() as Array<{ name: string }>).some((c) => c.name === 'web_searches');
      if (!hasWebSearches) db.exec(sql);
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(v);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}

export function openPlatformDb(dataDir: string): PlatformDb {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'platform.sqlite'));
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA journal_mode = WAL');
  try { migrate(db); } catch (err) { db.close(); throw err; }
  return { db, close: () => db.close() };
}
