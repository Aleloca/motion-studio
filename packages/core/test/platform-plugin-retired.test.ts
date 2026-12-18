// @vitest-environment node
/**
 * Remote MCP, Task 8 (spec §5.10): at 0.3.0 the local plugin's server side is gone. Every `ms_` plugin token is revoked by
 * the migration and a Bearer `ms_` answers 401 `plugin-retired` (add the connector instead); `/git` and the project sync
 * route answer 404; the plugin ships no MCP server, and its skill and commands name only the remote tools.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git } from '../src/git.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, SCHEMA_VERSION, type PlatformDb } from '../src/platform/db.ts';
import { mcpToolNames } from '../src/platform/mcp/endpoint.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const PW = 'correct horse battery';

let dir: string;
let p: PlatformDb;
let app: FastifyInstance | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-plugin-retired-'));
  p = openPlatformDb(dir);
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  try { p.close(); } catch { /* the app closed it */ }
  rmSync(dir, { recursive: true, force: true });
});

async function build(withHost: boolean) {
  const key = randomBytes(32);
  const host = withHost ? new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key,
    baseDeps: {
      git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
      sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
    },
  }) : undefined;
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, store: p, insecureCookies: true, ...(host ? { workspaceHost: host } : {}), logError: () => {}, log: () => {} });
  return { key, app };
}

describe('the plugin tokens', () => {
  it('after the migration every ms_ token is revoked and Bearer ms_ gives 401 plugin-retired', async () => {
    // A v14 database with a live plugin token (and its codes table), as 0.2.0 left it.
    const user = p.db.prepare("INSERT INTO users (id, email, name, password_hash, is_admin, created_at) VALUES (?, 'a@x.test', 'Ada', 'x', 0, 1) RETURNING id")
      .get(randomUUID()) as { id: string };
    p.db.exec(`DELETE FROM schema_version WHERE version > 14;
      CREATE TABLE IF NOT EXISTS oauth_codes (code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), code_challenge TEXT NOT NULL,
        redirect_uri TEXT NOT NULL, client_name TEXT NOT NULL, expires_at INTEGER NOT NULL);`);
    p.db.prepare('INSERT INTO api_tokens (id, user_id, name, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('t1', user.id, 'Laptop', 'hash', 1, Date.now() + 86_400_000);
    p.close();
    p = openPlatformDb(dir);
    expect((p.db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(SCHEMA_VERSION);
    const row = p.db.prepare('SELECT revoked_at FROM api_tokens WHERE id = ?').get('t1') as { revoked_at: number | null };
    expect(row.revoked_at).toEqual(expect.any(Number));
    const tables = (p.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
    expect(tables).toContain('api_tokens');
    expect(tables).not.toContain('oauth_codes');

    const { app } = await build(false);
    const token = `ms_${randomBytes(32).toString('base64url')}`;
    for (const url of ['/api/auth/me', `/api/w/${randomUUID()}/projects`]) {
      const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
      expect(res.statusCode, url).toBe(401);
      expect(res.json()).toMatchObject({ code: 'plugin-retired' });
      expect((res.json() as { error: string }).error).toMatch(/\/mcp/);
    }
  });
});

describe('the plugin sign-in', () => {
  it('/oauth/authorize without a connector client is a 400 page; /oauth/token takes no plugin code', async () => {
    const { app } = await build(false);
    const q = `response_type=code&redirect_uri=${encodeURIComponent('http://127.0.0.1:5123/callback')}&code_challenge=${'a'.repeat(43)}&code_challenge_method=S256&state=s`;
    for (const url of [`/oauth/authorize?${q}`, `/oauth/authorize?client_id=motion-studio-mcp&${q}`]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(400);
      expect(res.headers['content-type'], url).toMatch(/text\/html/);
      expect(res.headers.location, url).toBeUndefined();
    }
    const body = { grant_type: 'authorization_code', code: 'x', code_verifier: 'v'.repeat(43), redirect_uri: 'http://127.0.0.1:5123/callback' };
    const none = await app.inject({ method: 'POST', url: '/oauth/token', payload: body });
    expect(none.statusCode).toBe(400);
    expect(none.json()).toEqual({ error: 'invalid_request' });
    const old = await app.inject({ method: 'POST', url: '/oauth/token', payload: { ...body, client_id: 'motion-studio-mcp' } });
    expect(old.json()).toEqual({ error: 'invalid_client' });
    for (const url of ['/api/auth/plugin-tokens']) expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(404);
  });
});

describe('the plugin routes', () => {
  async function member() {
    const { app } = await build(true);
    const acc = new Accounts(p, randomBytes(32));
    const { token: invite } = acc.createInvite({ email: 'm@x.test', isAdmin: false, createdBy: null });
    const user = (await acc.acceptInvite(invite, { name: 'Mia', password: PW })).user;
    const wss = new Workspaces(p, dir);
    const ws = wss.create('A', user.id);
    wss.setMember(ws.id, user.id, 'member', { isServerAdmin: true });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'm@x.test', password: PW } });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const created = await app.inject({ method: 'POST', url: `/api/w/${ws.id}/projects`, headers: { cookie }, payload: { name: 'Acme' } });
    expect(created.statusCode, created.body).toBeLessThan(300);
    return { app, ws, cookie };
  }

  it('/git/<ws>/<slug>.git/info/refs gives 404', async () => {
    const { app, ws } = await member();
    const res = await app.inject({ method: 'GET', url: `/git/${ws.id}/acme.git/info/refs?service=git-upload-pack` });
    expect(res.statusCode).toBe(404);
  });

  it('POST /api/w/<ws>/projects/<slug>/sync gives 404', async () => {
    const { app, ws, cookie } = await member();
    const sha = 'a'.repeat(40);
    const res = await app.inject({
      method: 'POST', url: `/api/w/${ws.id}/projects/acme/sync`, headers: { cookie },
      payload: { base: sha, commit: sha, ref: `refs/incoming/${randomUUID()}`, message: 'm' },
    });
    expect(res.statusCode, res.body).toBe(404);
  });

  it('the quarantine repositories of the plugin are deleted on start', async () => {
    mkdirSync(join(dir, 'plugin-git', 'w', 'acme.git'), { recursive: true });
    writeFileSync(join(dir, 'plugin-git', 'w', 'acme.git', 'HEAD'), 'ref: refs/heads/main\n');
    await build(true);
    expect(existsSync(join(dir, 'plugin-git'))).toBe(false);
  });
});

describe('the plugin since 0.3.0', () => {
  const plugin = join(REPO, 'plugin');

  it('plugin.json declares no mcpServers; the plugin, the marketplace and the desktop app share the root\'s version', () => {
    const root = (JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { version: string }).version;
    expect(root).toMatch(/^0\.3\.\d+$/);
    const manifest = JSON.parse(readFileSync(join(plugin, '.claude-plugin', 'plugin.json'), 'utf8')) as Record<string, unknown>;
    expect(manifest.version).toBe(root);
    expect(manifest).not.toHaveProperty('mcpServers');
    expect(existsSync(join(plugin, '.mcp.json'))).toBe(false);
    expect(existsSync(join(plugin, 'server'))).toBe(false);
    const market = JSON.parse(readFileSync(join(REPO, '.claude-plugin', 'marketplace.json'), 'utf8')) as { plugins: Array<{ version?: string }> };
    expect(market.plugins[0]!.version).toBe(root);
    expect((JSON.parse(readFileSync(join(REPO, 'apps/desktop/package.json'), 'utf8')) as { version: string }).version).toBe(root);
  });

  it('the skill and the commands name only the remote tools, and tell how to add the connector', () => {
    const skill = readFileSync(join(plugin, 'skills', 'motion-studio', 'SKILL.md'), 'utf8');
    expect(skill).toContain('claude mcp add --transport http motion-studio https://<your server>/mcp');
    const commands = readdirSync(join(plugin, 'commands')).sort();
    expect(commands).toEqual(['export.md', 'feedback.md', 'open.md']);
    const names = new Set(mcpToolNames());
    for (const file of [join(plugin, 'skills', 'motion-studio', 'SKILL.md'), ...commands.map((c) => join(plugin, 'commands', c))]) {
      const text = readFileSync(file, 'utf8');
      // Every `snake_case` name in backticks that is not a known argument is a tool.
      const named = [...text.matchAll(/`([a-z]+(?:_[a-z]+)+|[a-z]+)`/g)].map((m) => m[1]!)
        .filter((n) => !['confirm', 'max_usd', 'message', 'overwrite', 'take_server', 'resolved', 'answered', 'method', 'motion-studio', 'job', 'done'].includes(n) && /_/.test(n));
      for (const n of named) expect(names.has(n), `${file}: ${n}`).toBe(true);
    }
  });
});

it('the raw database at the latest schema knows no plugin codes', () => {
  p.close();
  const raw = new DatabaseSync(join(dir, 'platform.sqlite'));
  const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
  raw.close();
  p = openPlatformDb(dir);
  expect(tables).not.toContain('oauth_codes');
});
