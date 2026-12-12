// @vitest-environment node
/** Server phase 2, Task 1: the workspace vault (provider keys sealed in the platform database; spec §16). */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git } from '../src/git.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { WorkspaceVault } from '../src/platform/workspace-vault.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const KEY = 'sk-test-0123456789';

let dir: string;
let key: Buffer;
let p: PlatformDb;
let app: FastifyInstance | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-platform-vault-'));
  key = randomBytes(32);
  p = openPlatformDb(dir);
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  p.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function twoWorkspaces() {
  const wss = new Workspaces(p, dir);
  const acc = new Accounts(p, key);
  const { token } = acc.createInvite({ email: 'root@x.test', isAdmin: true, createdBy: null });
  return acc.acceptInvite(token, { name: 'Root', password: PW }).then((r) => ({ a: wss.create('A', r.user.id), b: wss.create('B', r.user.id), acc, wss }));
}

describe('WorkspaceVault', () => {
  it('round-trips a key, stored sealed', async () => {
    const { a } = await twoWorkspaces();
    const events: unknown[] = [];
    const vault = new WorkspaceVault(p, key, a.id, { onChange: (e) => events.push(e) });
    await vault.set('openai', `  ${KEY} `);
    expect(await vault.get('openai')).toBe(KEY);
    const raw = p.db.prepare('SELECT value_enc FROM workspace_secrets WHERE workspace_id = ?').get(a.id) as { value_enc: string };
    expect(raw.value_enc).not.toContain(KEY);
    await vault.delete('openai');
    expect(await vault.get('openai')).toBeNull();
    expect(events).toEqual([{ provider: 'openai', action: 'set' }, { provider: 'openai', action: 'removed' }]);
  });

  it('rejects an invalid key', async () => {
    const { a } = await twoWorkspaces();
    await expect(new WorkspaceVault(p, key, a.id).set('openai', '   ')).rejects.toMatchObject({ status: 400 });
  });

  it('status reports source workspace, and who set the key (their name, not their id) and when', async () => {
    const { a, acc } = await twoWorkspaces();
    const root = acc.listUsers().find((u) => u.email === 'root@x.test')!;
    const vault = new WorkspaceVault(p, key, a.id, { setBy: () => root.id, now: () => 1_765_000_000_000 });
    await vault.set('pexels', KEY);
    const st = await vault.status();
    expect(st.find((s) => s.provider === 'pexels')).toEqual({ provider: 'pexels', configured: true, source: 'workspace', setBy: 'Root', setAt: 1_765_000_000_000 });
    // Nobody known (set outside a request, or the user is gone): no name, the date stays.
    await new WorkspaceVault(p, key, a.id, { now: () => 5 }).set('unsplash', KEY);
    expect((await vault.status()).find((s) => s.provider === 'unsplash')).toEqual({ provider: 'unsplash', configured: true, source: 'workspace', setBy: null, setAt: 5 });
    expect(st.find((s) => s.provider === 'openai')).toEqual({ provider: 'openai', configured: false, source: null });
  });

  it('ignores OPENAI_API_KEY in process.env', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-from-env-0000');
    const { a } = await twoWorkspaces();
    const vault = new WorkspaceVault(p, key, a.id);
    expect(await vault.get('openai')).toBeNull();
    expect((await vault.status()).every((s) => !s.configured)).toBe(true);
  });

  it('workspaces do not see each other\'s keys', async () => {
    const { a, b } = await twoWorkspaces();
    await new WorkspaceVault(p, key, a.id).set('openai', KEY);
    expect(await new WorkspaceVault(p, key, b.id).get('openai')).toBeNull();
  });
});

describe('through the platform', () => {
  it('a workspace admin saves a key (audited without the value); a member gets 403', async () => {
    const { a, acc, wss } = await twoWorkspaces();
    const mk = async (email: string) => {
      const { token } = acc.createInvite({ email, isAdmin: false, createdBy: null });
      return (await acc.acceptInvite(token, { name: email, password: PW })).user;
    };
    const admin = await mk('wa@x.test'); wss.setMember(a.id, admin.id, 'admin', { isServerAdmin: true });
    const member = await mk('wm@x.test'); wss.setMember(a.id, member.id, 'member', { isServerAdmin: true });
    const host = new WorkspaceHost({
      dataDir: dir, store: p, secretKey: key,
      baseDeps: { git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [], sandbox: async () => ({ available: false, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [] },
    });
    app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: () => {} });
    const login = async (email: string, ip: string) => String((await app!.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: ip })).headers['set-cookie']).split(';')[0]!;
    const url = `/api/w/${a.id}/secrets/openai`;

    const mc = await login('wm@x.test', '10.2.0.1');
    const denied = await app.inject({ method: 'PUT', url, payload: { value: KEY, check: false }, headers: { cookie: mc } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe('role');

    const ac = await login('wa@x.test', '10.2.0.2');
    const ok = await app.inject({ method: 'PUT', url, payload: { value: KEY, check: false }, headers: { cookie: ac } });
    expect(ok.statusCode).toBe(200);
    // Every member reads who saved it (the admin's name, not their id) and when; never the value.
    const listed = await app.inject({ method: 'GET', url: `/api/w/${a.id}/secrets`, headers: { cookie: mc } });
    expect(listed.json().find((s: { provider: string }) => s.provider === 'openai')).toMatchObject({ configured: true, source: 'workspace', setBy: 'wa@x.test', setAt: expect.any(Number) });
    expect(listed.body).not.toContain(KEY);
    expect(listed.body).not.toContain(admin.id);
    expect((await app.inject({ method: 'DELETE', url, headers: { cookie: ac } })).statusCode).toBe(200);

    const entries = new AuditLog(p).query({ workspaceId: a.id }).entries.filter((e) => e.action.startsWith('secrets.'));
    expect(entries.map((e) => [e.action, e.target, e.actorId, e.actorLabel])).toEqual(expect.arrayContaining([
      ['secrets.set', 'openai', admin.id, expect.any(String)], ['secrets.removed', 'openai', admin.id, expect.any(String)],
    ]));
    expect(JSON.stringify(entries)).not.toContain(KEY);
    await host.close();
  });
});
