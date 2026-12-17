/**
 * Server phase 7, Task 6: a paid generation asked from a person's Claude Code. The plugin first asks for the estimate
 * (`estimate: true`: the checks, the key and the budget gate, no job), then sends `confirmedUsd`: when the estimate is within
 * it, the job runs without the approval card (the budget gate still runs) and the usage line says `confirmedBy: 'plugin'`.
 * The registered file is committed, so a plugin pull sees it. Fake provider fetch only.
 */
import { execFileSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformActor, UsageRecord } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { AppConfigStore } from '../src/app-config.ts';
import { ApprovalBroker } from '../src/approvals/broker.ts';
import { Git } from '../src/git.ts';
import { LibraryStore } from '../src/library/library-store.ts';
import { NoMediaTools, type MediaTools } from '../src/media/media-tools.ts';
import { KeyCheckCache } from '../src/providers/key-check.ts';
import { MemoryVault } from '../src/secrets/vault.ts';
import type { ServerDeps } from '../src/server/app.ts';
import { buildTestCore, TEST_ACTOR, testConfigDir } from './helpers/core-app.ts';
import { testDownloads } from './helpers/downloads.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PNG = Buffer.from('iVBORw0KGgo=', 'base64');
const PLUGIN: PlatformActor = { userId: 'u-ada', label: 'ada@x.test', role: 'member', via: 'plugin', tokenName: 'Laptop' };
const P = '/api/projects/acme';
const IMAGE = { kind: 'image', provider: 'openai', prompt: 'A blue banner', options: { width: 1024, height: 1024 } } as const;

let app: FastifyInstance;
let base: string;
let broker: ApprovalBroker;
let calls: string[];
let records: UsageRecord[];
let gateOk: boolean;
let gateWarn: string | undefined;
const git = new Git();
const media: MediaTools = { ...NoMediaTools, available: true, probe: async () => ({ width: 8, height: 8, durationSec: null }) as never };
const fakeFetch = (async (url: string) => {
  calls.push(url);
  if (url.startsWith('https://api.openai.com/v1/images')) return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }), { status: 200 });
  return new Response('no', { status: 404 });
}) as unknown as typeof fetch;

/** A core whose requests act for `actor`; approvals are asked (`confirmPaidProviders`), the budget gate answers `gateOk`. */
async function boot(actor: PlatformActor) {
  const vault = new MemoryVault();
  await vault.set('openai', 'sk-test-openai-0123456789');
  const paidGate: ServerDeps['paidGate'] = () => (gateOk ? { ok: true, ...(gateWarn ? { warn: gateWarn } : {}) } : { ok: false, code: 'budget-exceeded', message: 'Over budget' });
  app = await buildTestCore({ requireSandbox: false, workspace: join(base, 'ws'), downloads: testDownloads(join(base, 'downloads')),
    sandbox: async () => ({ available: false, reason: 'test' }), appConfig: new AppConfigStore(join(base, 'config')), git, doctor: async () => [],
    runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), vault, approvals: broker, keyChecks: new KeyCheckCache(), media,
    generateHttp: { fetch: fakeFetch }, paidGate, usageSink: ({ record }) => { records.push(record); },
    trustedFront: { publicApiBase: '/api', actor: () => actor, authorize: () => undefined },
  });
  await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
  await app.inject({ method: 'PUT', url: '/api/settings', payload: { confirmPaidProviders: true } });
}
const post = (payload: unknown) => app.inject({ method: 'POST', url: `${P}/generate`, payload: payload as never });
const settle = async (jobId: string) => {
  await vi.waitFor(async () => { const j = (await app.inject('/api/jobs')).json().find((x: { id: string }) => x.id === jobId); expect(['succeeded', 'failed', 'cancelled']).toContain(j.state); }, { timeout: 10_000 });
  return (await app.inject('/api/jobs')).json().find((x: { id: string }) => x.id === jobId);
};
const projectDir = () => join(base, 'ws', 'acme');
const jobs = async () => (await app.inject('/api/jobs')).json() as unknown[];

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'ms-gen-plugin-'));
  broker = new ApprovalBroker({ configDir: testConfigDir(), broadcast: () => {} });
  calls = [];
  records = [];
  gateOk = true;
  gateWarn = undefined;
});
afterEach(async () => { await app.close(); vi.restoreAllMocks(); });

describe('generate from Claude Code', () => {
  it('estimate: true answers the estimate and the card\'s text, with no job and no provider call', async () => {
    await boot(PLUGIN);
    const r = await post({ ...IMAGE, estimate: true });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body).toMatchObject({ provider: 'openai', title: expect.any(String), detail: expect.stringContaining('A blue banner') });
    expect(body.estimatedUsd).toBeGreaterThan(0);
    expect(body).not.toHaveProperty('warn');
    expect(await jobs()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('the estimate carries the budget gate\'s warning (spec §16: from 80%)', async () => {
    await boot(PLUGIN);
    gateWarn = 'The OpenAI budget is at 85% of $10.00 this month.';
    const r = await post({ ...IMAGE, estimate: true });
    expect(r.statusCode).toBe(200);
    expect(r.json().warn).toBe(gateWarn);
    expect(await jobs()).toEqual([]);
  });

  it('confirmedUsd from a request that is not the plugin\'s: 400 invalid-request', async () => {
    await boot(TEST_ACTOR);
    const r = await post({ ...IMAGE, confirmedUsd: 5 });
    expect(r.statusCode).toBe(400);
    expect(r.json().code).toBe('invalid-request');
    expect(await jobs()).toEqual([]);
  });

  it('a malformed confirmedUsd or estimate: 400', async () => {
    await boot(PLUGIN);
    expect((await post({ ...IMAGE, confirmedUsd: -1 })).statusCode).toBe(400);
    expect((await post({ ...IMAGE, estimate: false })).statusCode).toBe(400);
  });

  it('the plugin with confirmedUsd ≥ the estimate: no approval card, the file registered and committed, the usage line says plugin', async () => {
    await boot(PLUGIN);
    const ask = vi.spyOn(broker, 'request');
    const head = await git.headOf(projectDir());
    const { estimatedUsd } = (await post({ ...IMAGE, estimate: true })).json();
    const r = await post({ ...IMAGE, confirmedUsd: estimatedUsd });
    expect(r.statusCode).toBe(202);
    expect((await settle(r.json().jobId)).state).toBe('succeeded');
    expect(ask).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    const [a] = await new LibraryStore(projectDir(), media).listAssets();
    expect(a!.file).toMatch(/^generated\/.+\.png$/);
    expect(await git.headOf(projectDir())).not.toBe(head);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: projectDir(), encoding: 'utf8' })).toBe('');
    expect(records.filter((x) => x.kind === 'paid')).toEqual([expect.objectContaining({ confirmedBy: 'plugin' })]);
  });

  it('the remote MCP with confirmedUsd ≥ the estimate: no approval card, the usage line says mcp', async () => {
    await boot({ ...PLUGIN, via: 'mcp', tokenName: 'Claude' });
    const ask = vi.spyOn(broker, 'request');
    const { estimatedUsd } = (await post({ ...IMAGE, estimate: true })).json();
    const r = await post({ ...IMAGE, confirmedUsd: estimatedUsd });
    expect(r.statusCode).toBe(202);
    expect((await settle(r.json().jobId)).state).toBe('succeeded');
    expect(ask).not.toHaveBeenCalled();
    expect(records.filter((x) => x.kind === 'paid')).toEqual([expect.objectContaining({ confirmedBy: 'mcp' })]);
  });

  it('the plugin with confirmedUsd < the estimate: the approval card is asked, as today', async () => {
    await boot(PLUGIN);
    const { estimatedUsd } = (await post({ ...IMAGE, estimate: true })).json();
    const { jobId } = (await post({ ...IMAGE, confirmedUsd: estimatedUsd / 2 })).json();
    await vi.waitFor(() => expect(broker.pending()).toHaveLength(1), { timeout: 10_000 });
    expect(calls).toEqual([]);
    await broker.decide(broker.pending()[0]!.id, 'once');
    expect((await settle(jobId)).state).toBe('succeeded');
    expect(records.filter((x) => x.kind === 'paid')[0]).not.toHaveProperty('confirmedBy');
  });

  it('over budget: estimate answers 409 budget-exceeded; a confirmed job still meets the gate', async () => {
    await boot(PLUGIN);
    gateOk = false;
    const r = await post({ ...IMAGE, estimate: true });
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('budget-exceeded');
    expect((await post({ ...IMAGE, confirmedUsd: 100 })).statusCode).toBe(409);
    expect(calls).toEqual([]);
  });
});
