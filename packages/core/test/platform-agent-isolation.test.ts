// @vitest-environment node
/**
 * Server phase 4, Task 6: every agent run on the server is isolated from the server's data (spec §10). The sandbox (Bash)
 * and the permission rules (Read, Grep, Glob) deny everything in `DATA_DIR` but the run's project and the workspace's
 * codebases; without the sandbox the run is refused; the agent's environment holds no server secret.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@motion-studio/shared';
import type { AgentRunHooks, RunLease } from '../src/agent/run-hooks.ts';
import type { AgentRunner, AgentRunResult, AgentTurnRequest } from '../src/agent/runner.ts';
import type { SandboxSupport } from '../src/agent/sandbox.ts';
import { AppConfigStore } from '../src/app-config.ts';
import { Git } from '../src/git.ts';
import { t } from '../src/i18n.ts';
import { serverDenyPaths } from '../src/platform/agent-isolation.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { WorkspaceHost, type WorkspaceBaseDeps } from '../src/platform/workspace-host.ts';
import { buildServer } from '../src/server/app.ts';
import { testLauncher } from './helpers/launcher.ts';

const WS = '0b6f1c1e-6f0a-4a43-9d1a-3f6a7d9b2c11';
const OTHER_WS = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const AVAILABLE: SandboxSupport = { available: true, reason: 'ok' };
const MISSING: SandboxSupport = { available: false, reason: 'bubblewrap missing' };

let dir: string;
let dataDir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-isolation-'));
  dataDir = join(dir, 'data');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** The layout of `DATA_DIR`, with a project `acme` (the run's) and `other` in workspace WS. */
function layout() {
  const ws = join(dataDir, 'workspaces', WS);
  for (const d of ['storage/basis', 'integrity', 'claude-accounts/acc-1', 'whisper', 'chromium', 'tmp',
    `workspaces/${OTHER_WS}/projects/x`, `workspaces/${WS}/.config/run`, `workspaces/${WS}/codebases/site`,
    `workspaces/${WS}/projects/acme/creatives`, `workspaces/${WS}/projects/other`]) mkdirSync(join(dataDir, d), { recursive: true });
  for (const f of ['platform.sqlite', 'platform.sqlite-wal', 'platform.sqlite-shm']) writeFileSync(join(dataDir, f), 'db');
  writeFileSync(join(ws, 'projects', 'stray.txt'), 'x');
  // A link is listed as an entry (a file), never followed.
  symlinkSync(join(dataDir, 'storage'), join(ws, 'linked'));
  return { ws, project: join(ws, 'projects', 'acme') };
}

class FakeRunner implements AgentRunner {
  readonly calls: AgentTurnRequest[] = [];
  start(req: AgentTurnRequest, onEvent: (e: AgentEvent) => void) {
    this.calls.push(req);
    return {
      done: Promise.resolve().then((): AgentRunResult => {
        onEvent({ kind: 'session', sessionId: 's-1' });
        onEvent({ kind: 'result', ok: true, sessionId: 's-1', text: 'done' });
        return { status: 'succeeded', sessionId: 's-1' };
      }),
      cancel() {},
    };
  }
}

const TOKEN_A = 'sk-ant-oat01-AAAAleased_0123456789abcdef';
const TOKEN_OTHER = 'sk-ant-oat01-ZZZZother_0123456789abcdef';
function hooks(configDir: string): AgentRunHooks {
  const lease: RunLease = {
    accountId: 'a', accountLabel: 'A',
    env: { CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_OAUTH_TOKEN: TOKEN_A, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' },
    observe() {}, exhausted: () => false, next: () => Promise.reject(new Error('no next')), end() {},
  };
  return { begin: async () => lease, agentRunning: () => false };
}

function isolatedLauncher(runner: AgentRunner, sandbox: SandboxSupport, extra: Partial<Parameters<typeof testLauncher>[1]> = {}) {
  return testLauncher(runner, {
    sandbox: async () => sandbox, requireSandbox: true,
    isolation: (projectDir) => serverDenyPaths(dataDir, WS, projectDir.split('/').pop()!),
    ...extra,
  });
}

const startInput = (projectDir: string, over: { sandboxed?: boolean } = {}) => ({
  kind: 'creative' as const, jobId: 'j1', projectSlug: 'acme', projectDir, creativeSlug: null, codebases: [],
  request: { prompt: 'make it' }, onEvent: () => {}, ...over,
});

describe('serverDenyPaths', () => {
  it('serverDenyPaths lists platform.sqlite, storage, integrity, claude-accounts, tmp, other workspaces, the workspace .config and other projects, never the run\'s project nor the workspace codebases', async () => {
    const { ws } = layout();
    const { dirs, files } = await serverDenyPaths(dataDir, WS, 'acme');
    const real = realpathSync(dataDir);
    for (const base of new Set([dataDir, real])) {
      for (const d of ['storage', 'integrity', 'claude-accounts', 'whisper', 'chromium', 'tmp', `workspaces/${OTHER_WS}`, `workspaces/${WS}/.config`, `workspaces/${WS}/projects/other`]) {
        expect(dirs, d).toContain(join(base, d));
      }
      for (const f of ['platform.sqlite', 'platform.sqlite-wal', 'platform.sqlite-shm', `workspaces/${WS}/projects/stray.txt`, `workspaces/${WS}/linked`]) {
        expect(files, f).toContain(join(base, f));
      }
    }
    const all = [...dirs, ...files];
    for (const p of all) {
      expect(p.endsWith(`/projects/acme`) || p.includes('/projects/acme/'), p).toBe(false);
      expect(p.includes('/codebases'), p).toBe(false);
      // Only the entries on the chain's folders: nothing inside a denied folder is walked.
      expect(p.includes('/storage/'), p).toBe(false);
    }
    expect(all).not.toContain(join(dataDir, 'workspaces'));
    expect(all).not.toContain(ws);
    expect(all).not.toContain(join(ws, 'projects'));
  });

  it('fails closed when the run\'s project is not a folder on the chain', async () => {
    layout();
    await expect(serverDenyPaths(dataDir, WS, 'missing')).rejects.toThrow();
  });
});

describe('launcher with requireSandbox', () => {
  it('with requireSandbox and no sandbox the launcher refuses with t().jobs.isolationUnavailable (409 isolation-unavailable), also when the caller passes sandboxed: false', async () => {
    const { project } = layout();
    const runner = new FakeRunner();
    await expect(isolatedLauncher(runner, MISSING).start(startInput(project)))
      .rejects.toMatchObject({ status: 409, apiCode: 'isolation-unavailable', message: t().jobs.isolationUnavailable });
    await expect(isolatedLauncher(runner, AVAILABLE).start(startInput(project, { sandboxed: false })))
      .rejects.toMatchObject({ status: 409, apiCode: 'isolation-unavailable' });
    expect(runner.calls).toHaveLength(0);
  });

  it('fix round 1: a stored sandboxMode off with requireSandbox counts as auto: the run starts sandboxed', async () => {
    const { project } = layout();
    const runner = new FakeRunner();
    const launcher = isolatedLauncher(runner, AVAILABLE, { settings: { sandboxMode: 'off' } });
    expect(await launcher.sandboxed()).toBe(true);
    const events: AgentEvent[] = [];
    await (await launcher.start({ ...startInput(project), onEvent: (e) => events.push(e) })).done;
    expect(runner.calls).toHaveLength(1);
    expect((runner.calls[0]!.settings as { sandbox: { enabled: boolean } }).sandbox.enabled).toBe(true);
    expect(events.find((e) => e.kind === 'session')).toMatchObject({ sandboxed: true });
    // Without the sandbox on the machine the same workspace is still refused.
    await expect(isolatedLauncher(runner, MISSING, { settings: { sandboxMode: 'off' } }).start(startInput(project)))
      .rejects.toMatchObject({ status: 409, apiCode: 'isolation-unavailable' });
  });

  it('the run\'s policy denies the server\'s data to Bash and to Read', async () => {
    const { project } = layout();
    const runner = new FakeRunner();
    await (await isolatedLauncher(runner, AVAILABLE).start(startInput(project))).done;
    const req = runner.calls[0]!;
    const denyRead = (req.settings as { sandbox: { filesystem: { denyRead: string[] } } }).sandbox.filesystem.denyRead;
    expect(denyRead).toContain(join(dataDir, 'platform.sqlite'));
    expect(denyRead).toContain(join(dataDir, 'claude-accounts'));
    expect(denyRead).toContain(join(dataDir, 'workspaces', OTHER_WS));
    expect(req.disallowedTools).toContain(`Read(/${join(dataDir, 'platform.sqlite')})`);
    expect(req.disallowedTools).toContain(`Read(/${join(dataDir, 'workspaces', WS, 'projects', 'other')}/**)`);
  });

  it('the agent\'s env never holds SECRET_KEY, S3_* or another account\'s token, and TMPDIR points inside the project\'s .cache', async () => {
    const { project } = layout();
    const planted: Record<string, string> = {
      SECRET_KEY: 'k'.repeat(64), S3_SECRET_KEY: 's3-secret', S3_ACCESS_KEY: 's3-access', S3_WHATEVER: 'x', PLATFORM_ORIGIN: 'https://x',
      CLAUDE_CODE_OAUTH_TOKEN: TOKEN_OTHER, ANTHROPIC_API_KEY: 'sk-ant-api-server', ANTHROPIC_AUTH_TOKEN: 'bearer-server',
      ANTHROPIC_BASE_URL: 'https://proxy.example', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1',
      AWS_ACCESS_KEY_ID: 'AKIA', AWS_SECRET_ACCESS_KEY: 'aws-secret', AWS_PROFILE: 'prod', GOOGLE_APPLICATION_CREDENTIALS: '/srv/gcp.json',
      TMPDIR: join(dataDir, 'tmp'),
    };
    for (const [k, v] of Object.entries(planted)) vi.stubEnv(k, v);
    try {
      const runner = new FakeRunner();
      const accountDir = join(dataDir, 'claude-accounts', 'acc-1');
      await (await isolatedLauncher(runner, AVAILABLE, { runHooks: hooks(accountDir) }).start(startInput(project))).done;
      const req = runner.calls[0]!;
      // What ClaudeCodeRunner hands the `claude` process (and, through it, every tool the agent runs).
      const env: Record<string, string | undefined> = { ...process.env, ...req.env };
      for (const k of req.unsetEnv ?? []) delete env[k];
      for (const k of ['SECRET_KEY', 'S3_SECRET_KEY', 'S3_ACCESS_KEY', 'PLATFORM_ORIGIN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
        'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_PROFILE',
        'GOOGLE_APPLICATION_CREDENTIALS']) expect(env[k], k).toBeUndefined();
      expect(Object.keys(env).filter((k) => k.startsWith('S3_') || k.startsWith('AWS_'))).toEqual([]);
      expect(JSON.stringify(env)).not.toContain(TOKEN_OTHER);
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN_A);
      expect(env.TMPDIR).toBe(join(project, '.cache', 'tmp'));
      expect(existsSync(join(project, '.cache', 'tmp'))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('settings route with requireSandbox', () => {
  let app: FastifyInstance | null = null;
  afterEach(async () => { await app?.close(); app = null; });

  it('PUT /api/settings with sandboxMode off answers 400 when requireSandbox', async () => {
    const config = join(dir, 'config');
    const actor = () => ({ userId: 'u1', label: 'Boss', role: 'server-admin' as const });
    app = await buildServer({
      uiToken: null, sandbox: async () => AVAILABLE, appConfig: new AppConfigStore(config), configDir: config,
      git: new Git(), doctor: async () => [], runner: new FakeRunner(), mcpCommand: null, chromeInstaller: null,
      render: {} as never, requireSandbox: true,
      trustedFront: { publicApiBase: `/api/w/${WS}`, actor, authorize: () => undefined },
    });
    expect((await app.inject({ method: 'PUT', url: '/api/workspace', payload: { path: join(dir, 'ws') } })).statusCode).toBe(200);
    const res = await app.inject({ method: 'PUT', url: '/api/settings', payload: { sandboxMode: 'off' } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'sandbox-required' });
    expect((await app.inject({ url: '/api/workspace' })).json()).toMatchObject({ settings: { sandboxMode: 'auto' } });
    // Any other change still saves.
    expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: { sandboxMode: 'auto', maxConcurrentJobs: 3 } })).statusCode).toBe(200);
  });
});

describe('GET /api/admin/agents', () => {
  let app: FastifyInstance | null = null;
  let store: PlatformDb | null = null;
  afterEach(async () => { await app?.close(); app = null; store = null; });

  async function boot(sandbox: SandboxSupport) {
    mkdirSync(dataDir, { recursive: true });
    const key = randomBytes(32);
    store = openPlatformDb(dataDir);
    const host = new WorkspaceHost({
      dataDir, store, secretKey: key,
      baseDeps: { sandbox: async () => sandbox, claudeVersion: async () => '2.1.301' } as unknown as WorkspaceBaseDeps,
    });
    app = await buildPlatformApp({ dataDir, secretKey: key, insecureCookies: true, store, workspaceHost: host });
    const acc = new Accounts(store, key);
    const login = async (isAdmin: boolean, email: string) => {
      const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
      await acc.acceptInvite(token, { name: email, password: 'correct horse battery' });
      const res = await app!.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'correct horse battery' } });
      return String(res.headers['set-cookie']).split(';')[0]!;
    };
    return { admin: await login(true, 'boss@x.test'), user: await login(false, 'ann@x.test') };
  }

  it('the admin server status reports isolation available or the reason', async () => {
    const { admin, user } = await boot(AVAILABLE);
    const ok = await app!.inject({ url: '/api/admin/agents', headers: { cookie: admin } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ claudeVersion: '2.1.301', isolation: { available: true, reason: 'ok' } });
    expect((await app!.inject({ url: '/api/admin/agents', headers: { cookie: user } })).statusCode).toBe(403);
    await app!.close();
    const { admin: admin2 } = await (async () => { rmSync(dataDir, { recursive: true, force: true }); return boot(MISSING); })();
    expect((await app!.inject({ url: '/api/admin/agents', headers: { cookie: admin2 } })).json())
      .toEqual({ claudeVersion: '2.1.301', isolation: { available: false, reason: 'bubblewrap missing' } });
  });
});
