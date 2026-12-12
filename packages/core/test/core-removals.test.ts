/**
 * Server phase 6, Task 9: what the core lost with the desktop app — the keychain, the bundled Whisper, the Electron render
 * engine, the `off` sandbox mode, the Doctor's shell-PATH and updates rows — and the approval broker's folder, which is the
 * one the core is given (no default config folder any more).
 */
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest, JobSummary, SecretStatus, ServerMessage } from '@motion-studio/shared';
import type { AgentRunner } from '../src/agent/runner.ts';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { AppConfigStore } from '../src/app-config.ts';
import { ApprovalBroker } from '../src/approvals/broker.ts';
import { isAllowedRule, PermissionsStore } from '../src/approvals/permissions-store.ts';
import { AgentBridge } from '../src/bridge/bridge.ts';
import { t } from '../src/i18n.ts';
import { runDoctor } from '../src/doctor.ts';
import type { CommandExec } from '../src/exec.ts';
import { Git } from '../src/git.ts';
import { MemoryVault } from '../src/secrets/vault.ts';
import { buildTestCore } from './helpers/core-app.ts';
import { testDownloads } from './helpers/downloads.ts';
import { testLauncher } from './helpers/launcher.ts';

let app: FastifyInstance | null = null;
afterEach(async () => { await app?.close(); app = null; });

async function core(o: { vault?: MemoryVault } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'ms-removals-'));
  const ws = join(base, 'ws');
  app = await buildTestCore({
    workspace: ws, downloads: testDownloads(join(base, 'downloads')), sandbox: async () => ({ available: true, reason: 'ok' }),
    appConfig: new AppConfigStore(join(base, 'config')), configDir: join(base, 'config'), git: new Git(), doctor: async () => [],
    runner: new ClaudeCodeRunner(['true']), ...(o.vault ? { vault: o.vault } : {}),
  });
  return { app, ws };
}

describe('the off sandbox mode is gone', () => {
  it('a stored sandboxMode off is read as auto and PUT with off is 400', async () => {
    const { app, ws } = await core();
    await mkdir(join(ws, '.studio'), { recursive: true });
    await writeFile(join(ws, '.studio', 'settings.json'), JSON.stringify({ schemaVersion: 1, sandboxMode: 'off', theme: 'dark' }));
    expect((await app.inject({ url: '/api/workspace' })).json()).toMatchObject({ settings: { sandboxMode: 'auto', theme: 'dark' } });
    const put = await app.inject({ method: 'PUT', url: '/api/settings', payload: { sandboxMode: 'off' } });
    expect(put.statusCode).toBe(400);
    expect((await app.inject({ url: '/api/workspace' })).json()).toMatchObject({ settings: { sandboxMode: 'auto' } });
    // Any other change still saves, and the stored off is written back as auto.
    const ok = await app.inject({ method: 'PUT', url: '/api/settings', payload: { maxConcurrentJobs: 3 } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ sandboxMode: 'auto', maxConcurrentJobs: 3 });
  });
});

describe('the Doctor', () => {
  it('the doctor has no shell-path or updates check', async () => {
    const exec: CommandExec = async (cmd, args) => (cmd === 'claude' && args[0] === 'auth'
      ? { code: 0, stdout: JSON.stringify({ loggedIn: true }), stderr: '', notFound: false }
      : { code: 0, stdout: `${cmd} version 1.2.3`, stderr: '', notFound: false });
    const checks = await runDoctor({ exec, claudeCommand: ['claude'], nodeVersion: 'v24.0.0', platform: 'darwin', sandbox: async () => ({ available: true, reason: 'ok' }) });
    const ids: string[] = checks.map((c) => c.id);
    expect(ids).not.toContain('shell-path');
    expect(ids).not.toContain('updates');
    // The option itself is gone.
    // @ts-expect-error shellPath was removed with the desktop app's login-shell PATH
    await runDoctor({ exec, claudeCommand: ['claude'], shellPath: { source: 'fallback' } });
  });
});

describe('the approval broker', () => {
  it("the approval broker's rules folder is under the configDir given", async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'ms-broker-config-'));
    const elsewhere = await mkdtemp(join(tmpdir(), 'ms-broker-elsewhere-'));
    const cards: ApprovalRequest[] = [];
    const broker = new ApprovalBroker({ broadcast: (m: ServerMessage) => { if (m.type === 'approval') cards.push(m.approval); }, configDir });
    const ask = (file: string) => {
      void broker.request({ jobId: 'j', projectSlug: 'p', projectDir: join(elsewhere, 'ws', 'p'), creativeSlug: null, kind: 'tool', toolName: 'Write', input: { file_path: file } });
      return cards.at(-1)!;
    };
    // A file in the config folder given: no "Always" rule may cover it.
    expect(ask(join(configDir, 'secrets', 'x.json')).alwaysRule).toBeNull();
    // A file elsewhere: an ordinary folder rule.
    expect(ask(join(elsewhere, 'out', 'x.txt')).alwaysRule).toMatch(/^Edit\(\/\/.+\/out\/\*\*\)$/);
    // Without a folder given (a provider rule check names none), no folder rule is allowed at all: fail closed.
    expect(isAllowedRule(`Edit(/${join(elsewhere, 'out')}/**)`)).toBe(false);
    expect(isAllowedRule(`Edit(/${join(elsewhere, 'out')}/**)`, { configDir })).toBe(true);
    expect(isAllowedRule('provider:openai-images')).toBe(true);
  });
});

describe('secrets', () => {
  it('SecretStatus never says keychain', async () => {
    // Type level: the source is the environment or the workspace's own vault.
    // @ts-expect-error the keychain source is gone
    const keychain: SecretStatus['source'] = 'keychain';
    void keychain;
    const sources: SecretStatus['source'][] = ['env', 'workspace', null];
    expect(sources).toHaveLength(3);
    const { app } = await core({ vault: new MemoryVault({ UNSPLASH_ACCESS_KEY: 'env-key-0123456789' }) });
    expect((await app.inject({ method: 'PUT', url: '/api/secrets/openai', payload: { value: 'sk-secret-123', check: false } })).statusCode).toBe(200);
    const list = (await app.inject('/api/secrets')).json() as SecretStatus[];
    expect(list.find((s) => s.provider === 'openai')).toMatchObject({ configured: true, source: 'workspace' });
    expect(list.find((s) => s.provider === 'unsplash')).toMatchObject({ configured: true, source: 'env' });
    expect(new Set(list.map((s) => s.source))).toEqual(new Set(['env', 'workspace', null]));
  });
});

describe('fix round 1: "Always" on a folder rule, and the sandbox default', () => {
  it('a Write outside the project → decide(always) saves the Edit folder rule, and the launcher then lets it through', async () => {
    const protectedDir = await mkdtemp(join(tmpdir(), 'ms-fr1-protected-'));
    const base = await mkdtemp(join(tmpdir(), 'ms-fr1-'));
    const projectDir = join(base, 'ws', 'acme');
    await mkdir(projectDir, { recursive: true });
    const cards: ApprovalRequest[] = [];
    const broker = new ApprovalBroker({ broadcast: (m: ServerMessage) => { if (m.type === 'approval') cards.push(m.approval); }, configDir: protectedDir });
    const outcome = broker.request({ jobId: 'j', projectSlug: 'acme', projectDir, creativeSlug: null, kind: 'tool', toolName: 'Write', input: { file_path: join(base, 'out', 'x.txt') } });
    const card = cards.at(-1)!;
    expect(card.alwaysRule).toMatch(/^Edit\(\/\/.+\/out\/\*\*\)$/);
    await broker.decide(card.id, 'always');
    expect((await outcome).decision).toBe('always');
    expect((await new PermissionsStore(projectDir).list()).map((r) => r.rule)).toEqual([card.alwaysRule]);
    // The next run of the project gets the rule (the launcher honours what "Always" saved, judged against the same folder).
    const seen: Parameters<AgentRunner['start']>[0][] = [];
    const runner: AgentRunner = { start: (req) => { seen.push(req); return { done: Promise.resolve({ status: 'succeeded' as const }), cancel: () => {} }; } };
    await (await testLauncher(runner, { rulesProtectedDir: protectedDir }).start({ kind: 'creative', jobId: 'j2', projectSlug: 'acme', projectDir, request: { prompt: 'x' }, onEvent: () => {} })).done;
    expect(JSON.stringify(seen[0])).toContain(JSON.stringify(card.alwaysRule).slice(1, -1));
  });

  it('a core built without requireSandbox refuses an agent run when the sandbox is unavailable (409 isolation-unavailable)', async () => {
    const base = await mkdtemp(join(tmpdir(), 'ms-fr1-default-'));
    const calls: unknown[] = [];
    const runner: AgentRunner = { start: (req) => { calls.push(req); return { done: Promise.resolve({ status: 'succeeded' as const }), cancel: () => {} }; } };
    app = await buildTestCore({
      workspace: join(base, 'ws'), downloads: testDownloads(join(base, 'downloads')), sandbox: async () => ({ available: false, reason: 'none here' }),
      appConfig: new AppConfigStore(join(base, 'config')), configDir: join(base, 'config'), git: new Git(), doctor: async () => [], runner,
    });
    await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
    const created = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', payload: { title: 'Lancio', brief: { goal: 'Lancio app', message: '', formats: ['youtube-16x9'], durationSec: 6, assets: [], notes: '' }, generate: true } });
    expect(created.statusCode, created.body).toBeLessThan(300);
    const a = app;
    await vi.waitFor(async () => {
      const jobs = (await a.inject('/api/jobs')).json() as JobSummary[];
      expect(jobs.find((j) => j.state === 'failed')?.error).toBe(t().jobs.isolationUnavailable);
    }, { timeout: 10_000 });
    expect(calls).toHaveLength(0);
  });

  it('through the core, a Write under rulesProtectedDir gets no "Always" rule; elsewhere it does', async () => {
    const base = await mkdtemp(join(tmpdir(), 'ms-fr1-route-'));
    const protectedDir = await mkdtemp(join(tmpdir(), 'ms-fr1-route-protected-'));
    const ws = join(base, 'ws');
    const bridge = new AgentBridge();
    bridge.setOrigin('http://127.0.0.1:9');
    const cards: ApprovalRequest[] = [];
    app = await buildTestCore({
      requireSandbox: false, workspace: ws, downloads: testDownloads(join(base, 'downloads')), sandbox: async () => ({ available: false, reason: 'test' }),
      appConfig: new AppConfigStore(join(base, 'config')), configDir: join(base, 'config'), git: new Git(), doctor: async () => [],
      runner: new ClaudeCodeRunner(['true']), bridge, rulesProtectedDir: protectedDir,
      onBroadcast: (m) => { if (m.type === 'approval') cards.push(m.approval); },
    });
    const projectDir = join(ws, 'acme');
    await mkdir(projectDir, { recursive: true });
    const token = bridge.register({ jobId: 'j1', kind: 'creative', projectSlug: 'acme', projectDir, creativeSlug: null, sandboxed: false, autoApproveAtStart: false, emit: () => {}, signal: new AbortController().signal });
    const ask = async (file: string) => {
      const before = cards.length;
      void app!.inject({ method: 'POST', url: '/api/bridge/approve', headers: { 'x-motion-studio-bridge': token }, payload: { tool_name: 'Write', input: { file_path: file, content: 'x' }, tool_use_id: `t${before}` } });
      await vi.waitFor(() => expect(cards.length).toBe(before + 1));
      return cards.at(-1)!;
    };
    expect((await ask(join(protectedDir, 'secrets', 'x.json'))).alwaysRule).toBeNull();
    expect((await ask(join(base, 'out', 'x.txt'))).alwaysRule).toMatch(/^Edit\(\/\/.+\/out\/\*\*\)$/);
  });
});
