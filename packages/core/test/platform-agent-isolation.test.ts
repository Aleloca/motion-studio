// @vitest-environment node
/**
 * Server phase 4, Task 6: every agent run on the server is isolated from the server's data (spec §10). The sandbox (Bash)
 * and the permission rules (Read, Grep, Glob) deny everything in `DATA_DIR` but the run's project and the workspace's
 * codebases; without the sandbox the run is refused; the agent's environment holds no server secret.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@motion-studio/shared';
import type { AgentRunHooks, RunLease } from '../src/agent/run-hooks.ts';
import type { AgentRunner, AgentRunResult, AgentTurnRequest } from '../src/agent/runner.ts';
import { detectSandbox, type SandboxSupport } from '../src/agent/sandbox.ts';
import { AppConfigStore } from '../src/app-config.ts';
import { AgentBridge, type BridgeContext } from '../src/bridge/bridge.ts';
import type { CommandExec } from '../src/exec.ts';
import { Git } from '../src/git.ts';
import { t } from '../src/i18n.ts';
import { runTmpParentFor, serverDenyPaths } from '../src/platform/agent-isolation.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { WorkspaceHost, type WorkspaceBaseDeps } from '../src/platform/workspace-host.ts';
import { snapshotProtected } from '../src/project-integrity.ts';
import type { ServerDeps } from '../src/server/app.ts';
import { buildTestCore } from './helpers/core-app.ts';
import { testLauncher } from './helpers/launcher.ts';
import { testDownloads } from './helpers/downloads.ts';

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
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  // Phase 8a: the workspaces' fixed short temp parents in /tmp (each run's own folder in them is removed by the run).
  for (const ws of [WS, OTHER_WS]) rmSync(runTmpParentFor(ws), { recursive: true, force: true });
});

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
      if (p.endsWith('/projects/acme/.studio/drafts')) continue; // the people's drafts (below)
      expect(p.endsWith(`/projects/acme`) || p.includes('/projects/acme/'), p).toBe(false);
      expect(p.includes('/codebases'), p).toBe(false);
      // Only the entries on the chain's folders: nothing inside a denied folder is walked.
      expect(p.includes('/storage/'), p).toBe(false);
    }
    expect(all).not.toContain(join(dataDir, 'workspaces'));
    expect(all).not.toContain(ws);
    expect(all).not.toContain(join(ws, 'projects'));
  });

  it('remote MCP: the run\'s own project\'s drafts folder is denied (every member\'s drafts are theirs alone), in both spellings, even before it exists', async () => {
    const { project } = layout();
    const { dirs } = await serverDenyPaths(dataDir, WS, 'acme');
    expect(dirs).toContain(join(project, '.studio', 'drafts'));
    expect(dirs).toContain(join(realpathSync(project), '.studio', 'drafts'));
    // Only the drafts: the rest of the project's .studio stays readable (its schema, its context).
    expect(dirs).not.toContain(join(project, '.studio'));
  });

  it('I3: the drafts folder is made as a real folder before the run (a sandbox may skip a missing deny path); a link there fails closed', async () => {
    const { project } = layout();
    expect(existsSync(join(project, '.studio', 'drafts'))).toBe(false);
    const { dirs } = await serverDenyPaths(dataDir, WS, 'acme');
    expect(lstatSync(join(project, '.studio', 'drafts')).isDirectory()).toBe(true);
    expect(dirs).toContain(join(project, '.studio', 'drafts'));
    // A link in its place is never followed: the run does not start.
    rmSync(join(project, '.studio', 'drafts'), { recursive: true });
    mkdirSync(join(dir, 'elsewhere'));
    symlinkSync(join(dir, 'elsewhere'), join(project, '.studio', 'drafts'));
    await expect(serverDenyPaths(dataDir, WS, 'acme')).rejects.toThrow();
    expect(readdirSync(join(dir, 'elsewhere'))).toEqual([]);
  });

  it('phase 8a: names the workspace\'s short temp parent and denies the other workspaces\' (created 0700 so the deny covers them)', async () => {
    layout();
    const { dirs, runTmpParent } = await serverDenyPaths(dataDir, WS, 'acme');
    expect(runTmpParent).toBe(runTmpParentFor(WS));
    expect(runTmpParent).toMatch(/^\/tmp\/ms-[0-9a-f]{16}$/);
    expect(dirs).toContain(runTmpParentFor(OTHER_WS));
    expect(dirs).not.toContain(runTmpParentFor(WS));
    expect(statSync(runTmpParentFor(OTHER_WS)).mode & 0o777).toBe(0o700);
    // A run's full socket path stays well under 108 bytes: <parent>/r-<12 hex>/claude-http-<16 hex>.sock.
    expect(`${runTmpParent}/r-${'0'.repeat(12)}/claude-http-${'0'.repeat(16)}.sock`.length).toBeLessThan(80);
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

  it('phase 8a (Review Focus 3): on Linux, bubblewrap installed but unable to create its namespaces (a container without the security options) refuses the run with isolation-unavailable, and no claude starts', async () => {
    const { project } = layout();
    const runner = new FakeRunner();
    // bwrap and socat answer their version; the namespace probe fails the way bwrap does in a default Docker container.
    const exec: CommandExec = async (cmd, args) => (cmd === 'bwrap' && !args.includes('--version')
      ? { code: 1, stdout: '', stderr: 'bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces.\n', notFound: false }
      : { code: 0, stdout: '', stderr: '', notFound: false });
    const sandbox = await detectSandbox({ platform: 'linux', exec });
    expect(sandbox.available).toBe(false);
    await expect(isolatedLauncher(runner, sandbox).start(startInput(project)))
      .rejects.toMatchObject({ status: 409, apiCode: 'isolation-unavailable', message: t().jobs.isolationUnavailable });
    expect(runner.calls).toHaveLength(0);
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

  it('the agent\'s env never holds SECRET_KEY, S3_* or another account\'s token; TMPDIR is short, under the workspace\'s /tmp/ms-<hex> and CLAUDE_CODE_TMPDIR is inside the project\'s .cache', async () => {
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
      // Final review A-C1: the run's own folder for Claude Code's temp root; removed once the run is over.
      expect(env.CLAUDE_CODE_TMPDIR).toMatch(new RegExp(`^${join(project, '.cache', 'tmp').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/run-[0-9a-f]{16}$`));
      expect(existsSync(env.CLAUDE_CODE_TMPDIR!)).toBe(false);
      // Phase 8a (finding 1): Claude Code puts its Unix sockets in TMPDIR, so it is short (a socket path holds 108 bytes).
      expect(env.TMPDIR!.startsWith(`${runTmpParentFor(WS)}/r-`)).toBe(true);
      expect(env.TMPDIR).toMatch(/^\/tmp\/ms-[0-9a-f]{16}\/r-[0-9a-f]{12}$/);
      expect(existsSync(env.TMPDIR!)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('final review: per-run temp root, /proc, the server user\'s Claude files, checks after a wait', () => {
  it('A-C1: a server run gets CLAUDE_CODE_TMPDIR in its own folder inside the project and (phase 8a) TMPDIR in its own folder under the workspace\'s /tmp/ms-<hex>, both removed after the run', async () => {
    const { project } = layout();
    const seen: Array<{ tmp: string; existed: boolean; mode: number }> = [];
    const shortSeen: Array<{ tmp: string; existed: boolean; mode: number }> = [];
    const runner: AgentRunner = {
      start(req, onEvent) {
        const tmp = req.env!.CLAUDE_CODE_TMPDIR!;
        seen.push({ tmp, existed: existsSync(tmp), mode: statSync(tmp).mode & 0o777 });
        const short = req.env!.TMPDIR!;
        shortSeen.push({ tmp: short, existed: existsSync(short), mode: statSync(short).mode & 0o777 });
        return new FakeRunner().start(req, onEvent);
      },
    };
    const launcher = isolatedLauncher(runner, AVAILABLE);
    await (await launcher.start(startInput(project))).done;
    await (await launcher.start({ ...startInput(project), jobId: 'j2' })).done;
    expect(seen).toHaveLength(2);
    for (const r of seen) {
      expect(r.tmp.startsWith(join(project, '.cache', 'tmp', 'run-')), r.tmp).toBe(true);
      expect(r.existed).toBe(true);
      expect(r.mode).toBe(0o700);
      expect(existsSync(r.tmp), 'removed after the run').toBe(false);
    }
    // Two runs, two folders: no run's Bash shares another's temp root.
    expect(seen[0]!.tmp).not.toBe(seen[1]!.tmp);
    // Phase 8a: the short TMPDIR of `claude` (its Unix sockets), private, per run, removed after it.
    expect(shortSeen).toHaveLength(2);
    for (const r of shortSeen) {
      expect(r.tmp).toMatch(/^\/tmp\/ms-[0-9a-f]{16}\/r-[0-9a-f]{12}$/);
      expect(r.existed).toBe(true);
      expect(r.mode).toBe(0o700);
      expect(existsSync(r.tmp), 'removed after the run').toBe(false);
    }
    expect(shortSeen[0]!.tmp).not.toBe(shortSeen[1]!.tmp);
  });

  it('phase 8a: workspace A\'s run has its TMPDIR under A\'s parent (0700) and B\'s parent in its deny list', async () => {
    const { project } = layout();
    const runner = new FakeRunner();
    let seen: { tmp: string; parentMode: number } | null = null;
    const spy: AgentRunner = { start(req, onEvent) { seen = { tmp: req.env!.TMPDIR!, parentMode: statSync(runTmpParentFor(WS)).mode & 0o777 }; return runner.start(req, onEvent); } };
    await (await isolatedLauncher(spy, AVAILABLE).start(startInput(project))).done;
    expect(seen!.tmp.startsWith(`${runTmpParentFor(WS)}/r-`)).toBe(true);
    expect(seen!.parentMode).toBe(0o700);
    const denyRead = (runner.calls[0]!.settings as { sandbox: { filesystem: { denyRead: string[] } } }).sandbox.filesystem.denyRead;
    expect(denyRead).toContain(runTmpParentFor(OTHER_WS));
    expect(denyRead.some((d) => d === runTmpParentFor(WS) || seen!.tmp.startsWith(`${d}/`) || d === seen!.tmp)).toBe(false);
  });

  it('A-C1: a `.cache/tmp` the agent made a link refuses the run (nothing outside the project is used or removed)', async () => {
    const { project } = layout();
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    mkdirSync(join(project, '.cache'));
    symlinkSync(outside, join(project, '.cache', 'tmp'));
    const runner = new FakeRunner();
    await expect(isolatedLauncher(runner, AVAILABLE).start(startInput(project))).rejects.toThrow(t().jobs.runTmpUnsafe({ path: join(project, '.cache', 'tmp') }));
    expect(runner.calls).toHaveLength(0);
    expect(readdirSync(outside)).toEqual([]);
  });

  it('A-I2/A-I4: the policy denies the server user\'s ~/.claude and ~/.claude.json, and /proc to the file tools; never Claude Code\'s /tmp/claude-<uid> (decision 2127)', async () => {
    const { project } = layout();
    const home = join(dir, 'home');
    mkdirSync(home);
    const runner = new FakeRunner();
    await (await isolatedLauncher(runner, AVAILABLE, { home }).start(startInput(project))).done;
    const req = runner.calls[0]!;
    const denyRead = (req.settings as { sandbox: { filesystem: { denyRead: string[] } } }).sandbox.filesystem.denyRead;
    const uid = process.getuid!();
    for (const d of [join(home, '.claude'), join(home, '.claude.json')]) expect(denyRead, d).toContain(d);
    // Measured live: the sandboxed Bash always works in /tmp/claude-<uid>; denying it breaks the agent's own temp files.
    for (const d of [`/tmp/claude-${uid}`, `/private/tmp/claude-${uid}`]) {
      expect(denyRead, d).not.toContain(d);
      expect((req.disallowedTools ?? []).filter((r) => r.includes(`/tmp/claude-${uid}`)), d).toEqual([]);
    }
    expect(req.disallowedTools).toContain(`Read(/${join(home, '.claude')}/**)`);
    expect(req.disallowedTools).toContain(`Read(/${join(home, '.claude.json')})`);
    for (const tool of ['Read', 'Grep', 'Glob']) expect(req.disallowedTools).toContain(`${tool}(//proc/**)`);
    // `/proc` is for the file tools only: the sandbox has its own, and hiding it would break Bash.
    expect(denyRead).not.toContain('/proc');
  });

  it('A-I2: the bridge context carries the run\'s denied roots (with /proc) and leaves the Read auto-approval on Claude Code\'s real temp root', async () => {
    const { project } = layout();
    const contexts: BridgeContext[] = [];
    const bridge = new AgentBridge();
    bridge.setOrigin('http://127.0.0.1:1');
    const register = bridge.register.bind(bridge);
    bridge.register = (ctx) => { contexts.push(ctx); return register(ctx); };
    const runner = new FakeRunner();
    const run = await isolatedLauncher(runner, AVAILABLE, { bridge, mcpCommand: ['node', 'mcp.mjs'] }).start(startInput(project));
    // No per-run root: the bridge routes' default (claude-tmp.ts) applies, as before A-C1 (decision 2127).
    expect(contexts[0]!.claudeTmpRoot).toBeUndefined();
    const roots = contexts[0]!.deniedRoots!();
    expect(roots).toContain('/proc');
    expect(roots).toContain(join(dataDir, 'platform.sqlite'));
    expect(roots).toContain(join(dataDir, 'workspaces', OTHER_WS));
    await run.done;
  });

  it('A-M5: after a wait in begin the project is checked again and the server\'s data listed again for the process', async () => {
    const { ws, project } = layout();
    let release!: () => void;
    const waited = new Promise<void>((r) => { release = r; });
    const lease: RunLease = {
      accountId: 'a', accountLabel: 'A', env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN_A }, observe() {}, exhausted: () => false,
      next: () => Promise.reject(new Error('no next')), end() {},
    };
    const slow: AgentRunHooks = { begin: async () => { await waited; return lease; }, agentRunning: () => false };
    const runner = new FakeRunner();
    const started = isolatedLauncher(runner, AVAILABLE, { runHooks: slow }).start(startInput(project));
    await new Promise((r) => setTimeout(r, 20));
    // A project made while the run waited for its account: denied to this run's process.
    mkdirSync(join(ws, 'projects', 'newer'));
    release();
    await (await started).done;
    const denyRead = (runner.calls[0]!.settings as { sandbox: { filesystem: { denyRead: string[] } } }).sandbox.filesystem.denyRead;
    expect(denyRead).toContain(join(ws, 'projects', 'newer'));
    expect(runner.calls[0]!.disallowedTools).toContain(`Read(/${join(ws, 'projects', 'newer')}/**)`);
  });

  it('A-M5: a project quarantined while the run waited for its account gets no process', async () => {
    const { project } = layout();
    let release!: () => void;
    const waited = new Promise<void>((r) => { release = r; });
    const ended: AgentRunResult[] = [];
    const lease: RunLease = {
      accountId: 'a', accountLabel: 'A', env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN_A }, observe() {}, exhausted: () => false,
      next: () => Promise.reject(new Error('no next')), end(r) { ended.push(r); },
    };
    const slow: AgentRunHooks = { begin: async () => { await waited; return lease; }, agentRunning: () => false };
    const runner = new FakeRunner();
    const launcher = isolatedLauncher(runner, AVAILABLE, { runHooks: slow });
    const started = launcher.start(startInput(project));
    await new Promise((r) => setTimeout(r, 20));
    const before = await snapshotProtected(project);
    writeFileSync(join(project, '.mcp.json'), '{"mcpServers":{}}');
    await launcher.integrity.quarantine(project, 'tampered', ['.mcp.json'], before);
    release();
    await expect(started).rejects.toThrow();
    expect(runner.calls).toHaveLength(0);
    expect(ended).toEqual([expect.objectContaining({ status: 'failed' })]);
  });
});

describe('phase 8a: what the Linux sandbox leaves in .git', () => {
  /** A minimal repository layout: the files the integrity snapshot reads. */
  function gitLayout(project: string) {
    mkdirSync(join(project, '.git', 'refs', 'heads'), { recursive: true });
    writeFileSync(join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(project, '.git', 'config'), '[core]\n\tbare = false\n');
  }
  /** A runner that, while it runs, does what `write` says in the project (as bubblewrap's mount points would). */
  const writingRunner = (write: () => void): FakeRunner => {
    const r = new FakeRunner();
    const start = r.start.bind(r);
    r.start = (req, onEvent) => { write(); return start(req, onEvent); };
    return r;
  };

  it('new empty files and folders in .git (bubblewrap mount points) are removed after the run: no quarantine', async () => {
    const { project } = layout();
    gitLayout(project);
    const git = join(project, '.git');
    const runner = writingRunner(() => {
      writeFileSync(join(git, 'config.worktree'), '');
      writeFileSync(join(git, 'commondir'), '');
      for (const d of ['worktrees', 'lfs/objects', 'NOTES_MERGE_WORKTREE']) mkdirSync(join(git, d), { recursive: true });
    });
    const launcher = isolatedLauncher(runner, AVAILABLE);
    const result = await (await launcher.start(startInput(project))).done;
    expect(result.status).toBe('succeeded');
    for (const n of ['config.worktree', 'commondir', 'worktrees', 'lfs', 'NOTES_MERGE_WORKTREE']) expect(existsSync(join(git, n)), n).toBe(false);
    expect((await launcher.integrity.status(project)).quarantined).toBe(false);
    expect(existsSync(join(git, 'HEAD'))).toBe(true);
  });

  /** A video analysis's frames folder, and its launch input: the run's working folder is the frames' (decision 1541). */
  function frames(project: string, sha = 'a'.repeat(64)) {
    const folder = join(project, '.studio', 'cache', 'analysis', sha);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'f-00000000.jpg'), 'jpg');
    const input = {
      ...startInput(project), kind: 'video-analysis' as const, readDirs: [folder],
      videoAnalysisScope: { root: project, projectSlug: 'demo', projectDir: project, file: 'assets/clip.mp4', sha256: sha, pass: 'whole' as const, from: 0, to: 1, frames: ['f-00000000.jpg'], write: () => {} },
    };
    return { folder, input };
  }
  /** What bubblewrap left in the frames folder on the server (Claude Code 2.1.341, 2026-12-17). */
  const mountPoints = (folder: string) => {
    for (const n of ['.npmrc', '.env', '.env.local', 'package.json', '.gitmodules', 'bunfig.toml']) writeFileSync(join(folder, n), '');
    for (const d of ['.claude/commands', '.claude/agents', 'node_modules/.bin']) mkdirSync(join(folder, d), { recursive: true });
  };

  it('a video analysis: the mount points left in its frames folder are removed after the run, no quarantine', async () => {
    const { project } = layout();
    gitLayout(project);
    const { folder, input } = frames(project);
    const launcher = isolatedLauncher(writingRunner(() => mountPoints(folder)), AVAILABLE);
    expect((await (await launcher.start(input)).done).status).toBe('succeeded');
    expect(readdirSync(folder)).toEqual(['f-00000000.jpg']);
    expect((await launcher.integrity.status(project)).quarantined).toBe(false);
  });

  it('a run in the project: the mount points left at its root are removed; an empty file the app writes in a creative, and one there before, stay', async () => {
    const { project } = layout();
    gitLayout(project);
    writeFileSync(join(project, '.yarnrc'), '');
    const launcher = isolatedLauncher(writingRunner(() => {
      mountPoints(project);
      // Seen live (2026-12-18): a lock file name is the sandbox's too, outside .git.
      for (const n of ['yarn.lock', 'package-lock.json']) writeFileSync(join(project, n), '');
      mkdirSync(join(project, 'creatives', 'c1', 'work'), { recursive: true });
      writeFileSync(join(project, 'creatives', 'c1', 'work', '.gitkeep'), '');
    }), AVAILABLE);
    expect((await (await launcher.start(startInput(project))).done).status).toBe('succeeded');
    for (const n of ['.npmrc', '.env', '.env.local', 'package.json', '.gitmodules', 'bunfig.toml', 'yarn.lock', 'package-lock.json', '.claude/commands', '.claude/agents', 'node_modules']) expect(existsSync(join(project, n)), n).toBe(false);
    expect(existsSync(join(project, 'creatives', 'c1', 'work', '.gitkeep'))).toBe(true);
    expect(existsSync(join(project, '.yarnrc'))).toBe(true);
    expect((await launcher.integrity.status(project)).quarantined).toBe(false);
  });

  it('a video analysis: agent configuration with content in the frames folder still quarantines', async () => {
    const { project } = layout();
    gitLayout(project);
    const { folder, input } = frames(project);
    const launcher = isolatedLauncher(writingRunner(() => { mountPoints(folder); writeFileSync(join(folder, '.claude', 'settings.json'), '{"hooks":{}}'); }), AVAILABLE);
    await expect((await launcher.start(input)).done).rejects.toThrow('.claude');
    expect((await launcher.integrity.status(project)).quarantined).toBe(true);
    expect(existsSync(join(folder, '.claude', 'settings.json'))).toBe(true);
  });

  it('another run that starts or ends while a video is analysed neither renames nor reports its mount points', async () => {
    const { project } = layout();
    gitLayout(project);
    const { folder } = frames(project);
    mountPoints(folder);
    const other = isolatedLauncher(writingRunner(() => mountPoints(frames(project, 'b'.repeat(64)).folder)), AVAILABLE);
    expect((await (await other.start(startInput(project))).done).status).toBe('succeeded');
    expect(existsSync(join(folder, '.claude', 'commands'))).toBe(true);
    expect((await other.integrity.status(project)).quarantined).toBe(false);
  });

  it('a new non-empty file in .git still quarantines the project (and is left in place)', async () => {
    const { project } = layout();
    gitLayout(project);
    const git = join(project, '.git');
    const runner = writingRunner(() => { writeFileSync(join(git, 'commondir'), '/elsewhere\n'); writeFileSync(join(git, 'config.worktree'), ''); });
    const launcher = isolatedLauncher(runner, AVAILABLE);
    await expect((await launcher.start(startInput(project))).done).rejects.toThrow('.git/commondir');
    expect(readFileSync(join(git, 'commondir'), 'utf8')).toBe('/elsewhere\n');
    expect((await launcher.integrity.status(project)).quarantined).toBe(true);
  });

  it('a new .git/commondir holding only "." (what `claude` writes at start on Linux) is removed; any other content still quarantines', async () => {
    const { project } = layout();
    gitLayout(project);
    const git = join(project, '.git');
    const launcher = isolatedLauncher(writingRunner(() => { writeFileSync(join(git, 'commondir'), '.'); }), AVAILABLE);
    expect((await (await launcher.start(startInput(project))).done).status).toBe('succeeded');
    expect(existsSync(join(git, 'commondir'))).toBe(false);
    const other = isolatedLauncher(writingRunner(() => { writeFileSync(join(git, 'commondir'), '..'); }), AVAILABLE);
    await expect((await other.start({ ...startInput(project), jobId: 'j2' })).done).rejects.toThrow('.git/commondir');
    expect(readFileSync(join(git, 'commondir'), 'utf8')).toBe('..');
  });

  it('a link in place of .git/commondir is never read nor removed: it reaches the tripwire', async () => {
    const { project } = layout();
    gitLayout(project);
    const git = join(project, '.git');
    const target = join(dir, 'dot');
    writeFileSync(target, '.');
    const launcher = isolatedLauncher(writingRunner(() => { symlinkSync(target, join(git, 'commondir')); }), AVAILABLE);
    await expect((await launcher.start(startInput(project))).done).rejects.toThrow('.git/commondir');
    expect(lstatSync(join(git, 'commondir')).isSymbolicLink()).toBe(true);
  });

  it('an empty file or folder that was in .git before the run is left alone', async () => {
    const { project } = layout();
    gitLayout(project);
    const git = join(project, '.git');
    writeFileSync(join(git, 'description'), '');
    mkdirSync(join(git, 'branches'));
    const runner = writingRunner(() => { mkdirSync(join(git, 'branches', 'new-empty')); });
    const launcher = isolatedLauncher(runner, AVAILABLE);
    expect((await (await launcher.start(startInput(project))).done).status).toBe('succeeded');
    expect(existsSync(join(git, 'description'))).toBe(true);
    expect(existsSync(join(git, 'branches'))).toBe(true);
    expect(existsSync(join(git, 'branches', 'new-empty'))).toBe(false);
  });
});

describe('WorkspaceHost wiring (final review A-M11)', () => {
  it('each workspace core gets requireSandbox: true and an isolation that denies the other workspaces and refuses a project not of its own', async () => {
    const { project } = layout();
    // The layout's platform.sqlite is a stand-in file: the host's own database lives beside it.
    const store = openPlatformDb(join(dir, 'db'));
    const seen: ServerDeps[] = [];
    const build = async (deps: ServerDeps) => {
      seen.push(deps);
      deps.onRoute?.({ method: 'GET', url: '/api/x' });
      return Fastify();
    };
    const baseDeps = { git: new Git(), runner: new FakeRunner(), doctor: async () => [], sandbox: async () => AVAILABLE, chromeInstaller: null, uiOrigins: () => [] };
    const host = new WorkspaceHost({ dataDir, store, secretKey: randomBytes(32), baseDeps: baseDeps as unknown as WorkspaceBaseDeps, build: build as never });
    try {
      await host.get(WS);
      const deps = seen[0]!;
      // Server phase 6: requireSandbox is true by default (a test-only seam, core-removals.test.ts checks the default); the
      // host never passes it, so production keeps that default.
      expect('requireSandbox' in deps).toBe(false);
      // R10 (decision 2157 point 3): no "Always" rule may cover or contain the server's data folder.
      expect(deps.rulesProtectedDir).toBe(dataDir);
      const deny = await deps.isolation!(project);
      expect(deny.dirs).toContain(join(dataDir, 'workspaces', OTHER_WS));
      expect(deny.dirs).toContain(join(dataDir, 'claude-accounts'));
      expect(deny.files).toContain(join(dataDir, 'platform.sqlite'));
      // The project itself stays the run's; only its people's drafts are hidden.
      expect([...deny.dirs, ...deny.files].some((p) => p === project || (p.startsWith(`${project}/`) && p !== join(project, '.studio', 'drafts')))).toBe(false);
      expect(deny.dirs).toContain(join(project, '.studio', 'drafts'));
      // Another workspace's project, or a folder outside the projects folder: refused, never listed.
      const foreign = join(dataDir, 'workspaces', OTHER_WS, 'projects', 'x');
      await expect(deps.isolation!(foreign)).rejects.toThrow(t().jobs.isolationWrongProject({ path: foreign }));
      await expect(deps.isolation!(join(dataDir, 'tmp'))).rejects.toThrow(t().jobs.isolationWrongProject({ path: join(dataDir, 'tmp') }));
    } finally {
      await host.close();
      store.close();
    }
  });
});

describe('approvals on the platform (final review A-I2)', () => {
  let app: FastifyInstance | null = null;
  afterEach(async () => { await app?.close(); app = null; });

  it('a Read of /proc/self/environ is refused outright on the platform, with no card', async () => {
    const config = join(dir, 'config');
    const bridge = new AgentBridge();
    app = await buildTestCore({ downloads: testDownloads(),
      sandbox: async () => AVAILABLE, appConfig: new AppConfigStore(config), configDir: config,
      git: new Git(), doctor: async () => [], runner: new FakeRunner(), mcpCommand: null, chromeInstaller: null,
      render: {} as never, requireSandbox: true, bridge,
    });
    const token = bridge.register({
      jobId: 'j1', kind: 'console', projectSlug: 'acme', projectDir: join(dir, 'ws', 'acme'), creativeSlug: null,
      sandboxed: true, autoApproveAtStart: false, emit: () => {}, signal: new AbortController().signal,
    });
    // Refused at once (a card would leave the request pending): the same answer as the config folder's.
    for (const file_path of ['/proc/self/environ', '/proc/1/environ', '/proc/self/root/etc/passwd']) {
      const res = await app.inject({ method: 'POST', url: '/api/bridge/approve', payload: { tool_name: 'Read', input: { file_path } }, headers: { 'x-motion-studio-bridge': token } });
      expect(res.json(), file_path).toEqual({ behavior: 'deny', message: t().approvals.protectedPath });
    }
    const glob = await app.inject({ method: 'POST', url: '/api/bridge/approve', payload: { tool_name: 'Grep', input: { pattern: 'KEY', path: '/proc' } }, headers: { 'x-motion-studio-bridge': token } });
    expect(glob.json()).toEqual({ behavior: 'deny', message: t().approvals.protectedPath });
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
