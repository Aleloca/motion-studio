/**
 * Server phase 7, Task 6 (the remote MCP since 0.3.0): a paid generation asked from a person's own Claude. The tool first
 * asks for the estimate (`estimate: true`: the checks, the key and the budget gate, no job), then sends `confirmedUsd`: when
 * the estimate is within it, the job runs without the approval card (the budget gate still runs) and the usage line says
 * `confirmedBy: 'mcp'`. The registered file is committed. The retired plugin (`via: 'plugin'`) confirms nothing any more.
 * Fake provider fetch only.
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
const MCP: PlatformActor = { userId: 'u-ada', label: 'ada@x.test', role: 'member', via: 'mcp', tokenName: 'Claude' };
const P = '/api/projects/acme';
const IMAGE = { kind: 'image', provider: 'openai', prompt: 'A blue banner', options: { width: 1024, height: 1024 } } as const;
const VIDEO = { kind: 'video', provider: 'higgsfield', prompt: 'A red fox in the snow', options: { model: 'kling-4.5', mode: 'text', durationSec: 5, resolution: '480p-draft' } } as const;

let app: FastifyInstance;
let base: string;
let broker: ApprovalBroker;
let calls: string[];
let records: UsageRecord[];
let gateOk: boolean;
let gateWarn: string | undefined;
const git = new Git();
const media: MediaTools = { ...NoMediaTools, available: true, probe: async () => ({ width: 8, height: 8, durationSec: null }) as never };
const HF = 'https://api.higgsfield.ai';
const CLIP = 'https://cdn.example/clip.mp4';
/** Each Higgsfield estimate takes the next figure (the last one stays). */
let hfEstimates: number[];
const hfJson = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
const fakeFetch = (async (url: string, init?: RequestInit) => {
  calls.push(url);
  if (url.startsWith(`${HF}/estimate/`)) return hfJson({ usd: hfEstimates.length > 1 ? hfEstimates.shift() : hfEstimates[0] });
  if (url.endsWith('/status')) return hfJson({ status: 'completed', video: { url: CLIP } });
  if (url === CLIP) return new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), { status: 200 });
  if (url.startsWith(HF) && init?.method === 'DELETE') return new Response(null, { status: 204 });
  if (url.startsWith(HF)) return hfJson({ request_id: 'req-1', cancel_url: `${HF}/requests/req-1/cancel` });
  if (url.startsWith('https://api.openai.com/v1/images')) return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }), { status: 200 });
  return new Response('no', { status: 404 });
}) as unknown as typeof fetch;

/** A core whose requests act for `actor`; approvals are asked (`confirmPaidProviders`), the budget gate answers `gateOk`. */
async function boot(actor: PlatformActor) {
  const vault = new MemoryVault();
  await vault.set('openai', 'sk-test-openai-0123456789');
  await vault.set('higgsfield', 'hf-id:hf-secret-0123456789');
  const paidGate: ServerDeps['paidGate'] = () => (gateOk ? { ok: true, ...(gateWarn ? { warn: gateWarn } : {}) } : { ok: false, code: 'budget-exceeded', message: 'Over budget' });
  app = await buildTestCore({ requireSandbox: false, workspace: join(base, 'ws'), downloads: testDownloads(join(base, 'downloads')),
    sandbox: async () => ({ available: false, reason: 'test' }), appConfig: new AppConfigStore(join(base, 'config')), git, doctor: async () => [],
    runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), vault, approvals: broker, keyChecks: new KeyCheckCache(), media,
    generateHttp: { fetch: fakeFetch, lookup: async () => [{ address: '142.250.180.3', family: 4 }] }, videoRun: { pollMs: 1 }, paidGate, usageSink: ({ record }) => { records.push(record); },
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
  hfEstimates = [0.25];
});
afterEach(async () => { await app.close(); vi.restoreAllMocks(); });

describe('generate from a person\'s Claude', () => {
  it('estimate: true answers the estimate and the card\'s text, with no job and no provider call', async () => {
    await boot(MCP);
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
    await boot(MCP);
    gateWarn = 'The OpenAI budget is at 85% of $10.00 this month.';
    const r = await post({ ...IMAGE, estimate: true });
    expect(r.statusCode).toBe(200);
    expect(r.json().warn).toBe(gateWarn);
    expect(await jobs()).toEqual([]);
  });

  it('confirmedUsd from a request that is not the remote MCP\'s (the app, or the retired plugin): 400 invalid-request', async () => {
    for (const [i, actor] of [TEST_ACTOR, { ...MCP, via: 'plugin' as const, tokenName: 'Laptop' }].entries()) {
      if (i > 0) await app.close();
      await boot(actor);
      const r = await post({ ...IMAGE, confirmedUsd: 5 });
      expect(r.statusCode).toBe(400);
      expect(r.json().code).toBe('invalid-request');
      expect(await jobs()).toEqual([]);
    }
  });

  it('a malformed confirmedUsd or estimate: 400', async () => {
    await boot(MCP);
    expect((await post({ ...IMAGE, confirmedUsd: -1 })).statusCode).toBe(400);
    expect((await post({ ...IMAGE, estimate: false })).statusCode).toBe(400);
  });

  it('the remote MCP with confirmedUsd ≥ the estimate: no approval card, the file registered and committed, the usage line says mcp', async () => {
    await boot(MCP);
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
    expect(records.filter((x) => x.kind === 'paid')).toEqual([expect.objectContaining({ confirmedBy: 'mcp' })]);
  });

  it('the remote MCP with confirmedUsd < the estimate: the approval card is asked, as today', async () => {
    await boot(MCP);
    const { estimatedUsd } = (await post({ ...IMAGE, estimate: true })).json();
    const { jobId } = (await post({ ...IMAGE, confirmedUsd: estimatedUsd / 2 })).json();
    await vi.waitFor(() => expect(broker.pending()).toHaveLength(1), { timeout: 10_000 });
    expect(calls).toEqual([]);
    await broker.decide(broker.pending()[0]!.id, 'once');
    expect((await settle(jobId)).state).toBe('succeeded');
    expect(records.filter((x) => x.kind === 'paid')[0]).not.toHaveProperty('confirmedBy');
  });

  it('over budget: estimate answers 409 budget-exceeded; a confirmed job still meets the gate', async () => {
    await boot(MCP);
    gateOk = false;
    const r = await post({ ...IMAGE, estimate: true });
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('budget-exceeded');
    expect((await post({ ...IMAGE, confirmedUsd: 100 })).statusCode).toBe(409);
    expect(calls).toEqual([]);
  });

  it('video: confirmedUsd within the job estimate runs with no card; the usage line records the job estimate, confirmed by mcp', async () => {
    await boot(MCP);
    const ask = vi.spyOn(broker, 'request');
    hfEstimates = [0.25, 0.25, 0.2];
    const { estimatedUsd } = (await post({ ...VIDEO, estimate: true })).json();
    expect(estimatedUsd).toBe(0.25);
    const r = await post({ ...VIDEO, confirmedUsd: estimatedUsd });
    expect(r.statusCode).toBe(202);
    expect((await settle(r.json().jobId)).state).toBe('succeeded');
    expect(ask).not.toHaveBeenCalled();
    expect(records.filter((x) => x.kind === 'paid')).toEqual([expect.objectContaining({ confirmedBy: 'mcp', costUsd: 0.2 })]);
  });

  it('video: fails before submitting when the estimate rose above confirmedUsd', async () => {
    await boot(MCP);
    hfEstimates = [0.25, 0.4];
    const r = await post({ ...VIDEO, confirmedUsd: 0.25 });
    expect(r.statusCode).toBe(202);
    const job = await settle(r.json().jobId);
    expect(job.state).toBe('failed');
    expect(job.error).toBe('Il prezzo di Higgsfield è cambiato da quando l’hai confermato ($0.25, ora $0.40): non è stato inviato né speso nulla. Chiedi di nuovo la stima');
    expect(calls.filter((u) => u.startsWith(HF) && !u.includes('/estimate/'))).toEqual([]);
    expect(records.filter((x) => x.kind === 'paid')).toEqual([]);
  });
});
