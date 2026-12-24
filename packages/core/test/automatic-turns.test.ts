// @vitest-environment node
/**
 * Service API phase 1, Task 4 (spec §5): in an automatic project nobody waits. A real launcher with the bridge on and the
 * controlled runner (no `claude`): the test calls the bridge routes with the run's token, as the MCP server would. Paid
 * providers only through a fake fetch and a MemoryVault.
 */
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_FORMATS, LONG_VIDEO_SEC, workspaceSettingsSchema, type Brief, type ServerMessage } from '@motion-studio/shared';
import type { AgentRunHooks } from '../src/agent/run-hooks.ts';
import { ApprovalBroker } from '../src/approvals/broker.ts';
import { confirmPaid, JobNeedsConfirmation, type CorePaidGate } from '../src/approvals/confirm-paid.ts';
import { AUTOMATIC_PROMPT_LINE, AUTOMATIC_QUESTION_ANSWER, automaticProjectOf } from '../src/automatic-project.ts';
import { AgentBridge } from '../src/bridge/bridge.ts';
import { registerBridgeRoutes } from '../src/bridge/bridge-routes.ts';
import { providerTools } from '../src/bridge/provider-tools.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { CreativeTurnService, type CreativeRef, type TurnSettled } from '../src/creatives/creative-turns.ts';
import { Git } from '../src/git.ts';
import type { JobGate } from '../src/jobs/job-gate.ts';
import { JobQueue } from '../src/jobs/job-queue.ts';
import { ProjectQuarantinedError, type IntegrityStore } from '../src/project-integrity.ts';
import { NoMediaTools } from '../src/media/media-tools.ts';
import { PlatformAgentRuns } from '../src/platform/agent-runs.ts';
import { ServerJobGate } from '../src/platform/server-job-gate.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { ClaudeAccounts } from '../src/platform/claude-accounts.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { MemoryVault } from '../src/secrets/vault.ts';
import { jobCostUsd } from '../src/usage/job-cost.ts';
import { UsageLedger } from '../src/usage/usage-ledger.ts';
import { WorkspaceStore } from '../src/workspace-store.ts';
import { ControlledRunner, type ControlledRun } from './helpers/controlled-runner.ts';
import { testConfigDir } from './helpers/core-app.ts';
import { testLauncher } from './helpers/launcher.ts';
import { analysisApp, analysisHelpers, type AnalysisApp } from './helpers/analysis-app.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const brief: Brief = { goal: 'Lancio app', message: '', formats: ['instagram-post-1x1'], durationSec: 6, assets: [], notes: '' };

let base: string | undefined;
let ref: CreativeRef;
let queue: JobQueue;
let service: CreativeTurnService;
let runner: ControlledRunner;
let approvals: ApprovalBroker;
let bridgeApp: FastifyInstance;
let ledger: UsageLedger;
let sent: string[];
let settled: Map<string, TurnSettled>;
let platform: PlatformDb | null = null;

const fakeFetch = (async (url: string) => {
  sent.push(url);
  return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('png').toString('base64') }] }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as unknown as typeof fetch;

/** The turn service of one project (made automatic by its own mark with `marked`), its bridge and its paid tools. */
async function setup(o: { marked?: boolean; paidGate?: CorePaidGate; runHooks?: AgentRunHooks; ceilingMs?: number; integrity?: IntegrityStore; jobGate?: JobGate } = {}) {
  base = await mkdtemp(join(tmpdir(), 'ms-automatic-turns-'));
  const git = new Git();
  const ws = await WorkspaceStore.open(join(base, 'ws'), git);
  const { slug } = await ws.createProject({ name: 'Acme', ...(o.marked ? { automatic: { clientId: 'client-1' } } : {}) });
  const projectDir = ws.projectDir(slug);
  const store = new CreativeStore(projectDir);
  const created = await store.create({ title: 'Lancio', brief });
  ref = { root: ws.root, projectSlug: slug, projectDir, creativeSlug: created.slug };
  const broadcast = (_m: ServerMessage) => {};
  approvals = new ApprovalBroker({ configDir: testConfigDir(), broadcast });
  const bridge = new AgentBridge();
  bridge.setOrigin('http://127.0.0.1:9');
  runner = new ControlledRunner();
  queue = new JobQueue({ concurrency: 2, ...(o.jobGate ? { gate: o.jobGate } : {}) });
  ledger = new UsageLedger();
  sent = [];
  settled = new Map();
  const automaticProject = automaticProjectOf(() => null);
  service = new CreativeTurnService({
    agentContract: 'media', queue, git, media: NoMediaTools, vault: new MemoryVault(),
    launcher: testLauncher(runner, {
      bridge, approvals, mcpCommand: [process.execPath, join(base, 'unused-mcp.mjs')], claudeVersion: async () => '2.1.301',
      ...(o.runHooks ? { runHooks: o.runHooks } : {}), ...(o.integrity ? { integrity: o.integrity } : {}),
    }),
    presets: async () => DEFAULT_FORMATS, model: async () => null, broadcast,
    automaticProject, ...(o.ceilingMs !== undefined ? { automaticCeilingMs: o.ceilingMs } : {}),
  });
  service.onTurnSettled(async (_ref, jobId, outcome) => { settled.set(jobId, outcome); });
  bridgeApp = Fastify();
  registerBridgeRoutes(bridgeApp, {
    bridge, approvals, automaticProject,
    inJob: (jobId, fn) => queue.inJob(jobId, fn),
    endAutomaticJob: (jobId, err) => service.endAutomatic(jobId, err),
    // Read on every permission prompt: nothing is auto-approved here (no sandbox).
    settings: async () => ({ autoApproveSandboxed: true }),
    extraTools: providerTools({
      vault: new MemoryVault({ OPENAI_API_KEY: 'sk-test' }), approvals, media: NoMediaTools, fetch: fakeFetch, ledger,
      lookup: async () => [{ address: '93.184.216.34', family: 4 as const }], broadcast,
      settings: async () => workspaceSettingsSchema.parse({ schemaVersion: 1, confirmPaidProviders: true }),
      automaticProject, jobSpentUsd: async (c) => (await jobCostUsd(ledger, c.projectDir, c.jobId, (id) => queue.childrenOf(id), { paidOnly: true })).costUsd,
      ...(o.paidGate ? { paidGate: o.paidGate } : {}),
    }),
  });
}

afterEach(async () => {
  if (base) {
    for (const r of runner.runs) r.end();
    await queue.whenIdle();
    await bridgeApp.close();
  }
  platform?.close();
  platform = null;
  if (base) await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  base = undefined;
});

const tokenOf = async (run: ControlledRun) => {
  const config = JSON.parse(await readFile(run.req.mcpConfigPath!, 'utf8'));
  return readFile(config.mcpServers.studio.env.MOTION_STUDIO_BRIDGE_TOKEN_FILE, 'utf8');
};
const callTool = async (run: ControlledRun, tool: string, payload: Record<string, unknown>) =>
  bridgeApp.inject({ method: 'POST', url: `/api/bridge/${tool}`, headers: { 'x-motion-studio-bridge': await tokenOf(run) }, payload });
const settledOf = async (jobId: string) => { await vi.waitFor(() => expect(settled.has(jobId)).toBe(true), { timeout: 20_000 }); return settled.get(jobId)!; };
const stateOf = (id: string) => queue.list().find((j) => j.id === id)?.state;
const question = { questions: [{ question: 'Which colour?', header: 'Colour', options: [{ label: 'Blue' }, { label: 'Red' }] }] };

describe('automatic turns (spec §5)', () => {
  it('an automatic turn raises no approval card', async () => {
    await setup({ marked: true });
    const job = await service.start(ref);
    const run = await runner.next();
    expect(run.req.prompt).toContain(AUTOMATIC_PROMPT_LINE);
    // The question is answered at once, with no card.
    const asked = await callTool(run, 'approve', { tool_name: 'AskUserQuestion', input: question });
    expect(asked.json()).toEqual({ behavior: 'deny', message: AUTOMATIC_QUESTION_ANSWER });
    // A tool outside the sandbox's auto-approval is refused, with no card.
    const tool = await callTool(run, 'approve', { tool_name: 'WebFetch', input: { url: 'https://example.com', prompt: 'read it' } });
    expect(tool.json()).toEqual({ behavior: 'deny', message: 'Nobody can approve tools in an automatic project.' });
    // A paid call runs without a card.
    const paid = await callTool(run, 'generate_image', { prompt: 'Banner blu', width: 1024, height: 1024, quality: 'low' });
    expect(paid.statusCode, paid.body).toBe(200);
    expect(sent).toHaveLength(1);
    expect(approvals.pending()).toEqual([]);
    run.finish();
    expect((await settledOf(job.id)).outcome).toBe('done');
    expect(stateOf(job.id)).toBe('succeeded');
  });

  it('a person\'s project still asks (no automatic answer)', async () => {
    await setup();
    await service.start(ref);
    const run = await runner.next();
    expect(run.req.prompt).not.toContain(AUTOMATIC_PROMPT_LINE);
    const asked = callTool(run, 'approve', { tool_name: 'AskUserQuestion', input: question });
    await vi.waitFor(() => expect(approvals.pending()).toHaveLength(1));
    run.finish();
    await asked;
  });

  it('maxUsd stops the job before a paid call that would exceed it', async () => {
    await setup();
    const job = await service.start(ref, undefined, { automatic: true, maxUsd: 0.10 });
    const run = await runner.next();
    // gpt-image-2 high quality at 1024×1024: about $0.21.
    const paid = await callTool(run, 'generate_image', { prompt: 'Banner blu', width: 1024, height: 1024, quality: 'high' });
    expect(paid.statusCode).toBe(409);
    const outcome = await settledOf(job.id);
    expect(outcome.outcome).toBe('needs_confirmation');
    expect(outcome.estimatedUsd).toBeCloseTo(0.21, 2);
    expect(sent).toEqual([]);
    expect(approvals.pending()).toEqual([]);
    expect(stateOf(job.id)).toBe('failed');
  });

  it('a paid call within maxUsd runs, counting what the job already spent on paid services (not its Claude runs)', async () => {
    await setup();
    const job = await service.start(ref, undefined, { automatic: true, maxUsd: 0.10 });
    const run = await runner.next();
    const line = { at: new Date().toISOString(), jobId: job.id, creativeSlug: ref.creativeSlug, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, models: [], durationMs: null, outcome: 'ok' as const, sessionId: null, cumulativeCostUsd: null, cumulativeModels: [] };
    // The agent's own Claude estimate is not capped (spec §5: shown, not gated).
    await ledger.append(ref.projectDir, { ...line, kind: 'creative', version: 1, attempt: 1, costUsd: 5 });
    // $0.09 already spent on paid services: a low image (~$0.006) still fits, a medium one (~$0.053) no longer does.
    await ledger.append(ref.projectDir, { ...line, kind: 'paid', version: null, attempt: null, costUsd: 0.09, paid: { provider: 'elevenlabs', service: 'music', model: 'music_v1', units: { amount: 36, unit: 'seconds' } } });
    expect((await callTool(run, 'generate_image', { prompt: 'a', width: 1024, height: 1024, quality: 'low' })).statusCode).toBe(200);
    expect((await callTool(run, 'generate_image', { prompt: 'b', width: 1024, height: 1024, quality: 'medium' })).statusCode).toBe(409);
    expect(sent).toHaveLength(1);
    expect((await settledOf(job.id)).outcome).toBe('needs_confirmation');
  });

  it('two paid calls checked at once never both pass a cap only one fits in', async () => {
    const approvalsOnly = new ApprovalBroker({ configDir: testConfigDir(), broadcast: () => {} });
    const deps = {
      approvals: approvalsOnly, settings: async () => workspaceSettingsSchema.parse({ schemaVersion: 1 }),
      // A slow ledger read: both checks are in flight together.
      jobSpentUsd: async () => { await new Promise((r) => setTimeout(r, 50)); return 0; },
    };
    const c = { jobId: 'job-race', projectSlug: 'acme', projectDir: '/nowhere', creativeSlug: null, signal: new AbortController().signal, automatic: { maxUsd: 0.10 } };
    const cost = { provider: 'openai' as const, estimatedUsd: 0.06 };
    const results = await Promise.allSettled([confirmPaid(deps, c, 'provider:openai-images', 't', 'd', undefined, cost), confirmPaid(deps, c, 'provider:openai-images', 't', 'd', undefined, cost)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!;
    expect(refused.reason).toBeInstanceOf(JobNeedsConfirmation);
    // Once the call that passed is over, its reservation is given back: the next one fits again.
    (results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<() => void>).value();
    const again = await confirmPaid(deps, c, 'provider:openai-images', 't', 'd', undefined, cost);
    again();
    expect(approvalsOnly.pending()).toEqual([]);
  });

  it('a call whose ledger read is stale still counts a call that finished meanwhile', async () => {
    let ledgerUsd = 0;
    let release!: () => void;
    const slow = new Promise<void>((r) => { release = r; });
    let reads = 0;
    const deps = {
      approvals: new ApprovalBroker({ configDir: testConfigDir(), broadcast: () => {} }), settings: async () => workspaceSettingsSchema.parse({ schemaVersion: 1 }),
      // The first read answers at once; the second reads the ledger as it was when it started, and answers late.
      jobSpentUsd: async () => { const seen = ledgerUsd; if (++reads > 1) await slow; return seen; },
    };
    const c = { jobId: 'job-stale', projectSlug: 'acme', projectDir: '/nowhere', creativeSlug: null, signal: new AbortController().signal, automatic: { maxUsd: 0.10 } };
    const cost = { provider: 'openai' as const, estimatedUsd: 0.06 };
    const first = await confirmPaid(deps, c, 'provider:openai-images', 't', 'd', undefined, cost);
    const second = confirmPaid(deps, c, 'provider:openai-images', 't', 'd', undefined, cost);
    // The first call is paid (its line written) and over, while the second still reads the old ledger.
    ledgerUsd = 0.06;
    first();
    release();
    await expect(second).rejects.toBeInstanceOf(JobNeedsConfirmation);
  });

  it('without maxUsd the workspace budget still refuses', async () => {
    await setup({ marked: true, paidGate: () => ({ ok: false, code: 'budget-exceeded', message: 'The workspace budget is spent.' }) });
    const job = await service.start(ref);
    const run = await runner.next();
    const paid = await callTool(run, 'generate_image', { prompt: 'Banner blu', width: 1024, height: 1024, quality: 'low' });
    expect(paid.statusCode).toBe(409);
    expect(await settledOf(job.id)).toMatchObject({ outcome: 'failed', errorCode: 'budget-exceeded' });
    expect(stateOf(job.id)).toBe('failed');
    expect(sent).toEqual([]);
  });

  it('the 45-minute ceiling fails a turn with timeout', async () => {
    await setup({ marked: true, ceilingMs: 300 });
    const job = await service.start(ref);
    const run = await runner.next();
    const outcome = await settledOf(job.id);
    expect(outcome).toMatchObject({ outcome: 'failed', errorCode: 'timeout' });
    expect(run.cancelled).toBe(true);
    expect(stateOf(job.id)).toBe('failed');
  });

  it('an integrity quarantine fails the turn with project-quarantined', async () => {
    const integrity = { activate() { return this; }, assertUsable: async () => { throw new ProjectQuarantinedError('quarantined', []); } } as unknown as IntegrityStore;
    await setup({ marked: true, integrity });
    const job = await service.start(ref);
    expect(await settledOf(job.id)).toMatchObject({ outcome: 'failed', errorCode: 'project-quarantined' });
  });

  describe('Claude accounts', () => {
    let gate: ServerJobGate | null = null;
    afterEach(() => { gate?.close(); gate = null; });
    /** `limitedForMs`: one account, limited that long (null: not limited); absent: no account. */
    const accountsSetup = async (limitedForMs?: number | null) => {
      const dir = await mkdtemp(join(tmpdir(), 'ms-automatic-accounts-'));
      platform = openPlatformDb(dir);
      const audit = new AuditLog(platform);
      const accounts = new ClaudeAccounts(platform, randomBytes(32), dir, { verify: async () => ({ ok: true }), audit });
      const runs = new PlatformAgentRuns({ store: platform, accounts, audit });
      const ws = new Workspaces(platform, dir).create('One', 'u-admin').id;
      if (limitedForMs !== undefined) {
        const a = await accounts.add('A', 'oauth-token', 'sk-ant-oat01-AAAAsecret_0123456789abcdef', { userId: 'u-admin', label: 'boss@x.test' });
        accounts.assign(ws, [a.id], { userId: 'u-admin', label: 'boss@x.test' });
        if (limitedForMs !== null) accounts.markLimited(a.id, Date.now() + limitedForMs);
      }
      gate = new ServerJobGate({ store: platform, accounts });
      return { runs, ws, gate };
    };

    it('no Claude account fails at once', async () => {
      const { runs, ws } = await accountsSetup();
      await setup({ marked: true, runHooks: runs.forWorkspace(ws) });
      const job = await service.start(ref);
      expect(await settledOf(job.id)).toMatchObject({ outcome: 'failed', errorCode: 'no-claude-account' });
      expect(runner.runs).toHaveLength(0);
    });

    it('a limited account far from reset fails with retryAfter', async () => {
      const { runs, ws } = await accountsSetup(2 * 3_600_000);
      await setup({ marked: true, runHooks: runs.forWorkspace(ws) });
      const job = await service.start(ref);
      const outcome = await settledOf(job.id);
      expect(outcome).toMatchObject({ outcome: 'failed', errorCode: 'claude-unavailable' });
      const at = Date.parse(outcome.retryAfter!);
      expect(at).toBeGreaterThan(Date.now() + 3_600_000);
      expect(new Date(at).toISOString()).toBe(outcome.retryAfter);
      expect(runner.runs).toHaveLength(0);
    });

    it('with the server\'s queue gate: a limited account far from reset fails at once with retryAfter, never started', async () => {
      const { runs, ws, gate: g } = await accountsSetup(2 * 3_600_000);
      await setup({ marked: true, runHooks: runs.forWorkspace(ws), jobGate: g.forWorkspace(ws) });
      const job = await service.start(ref);
      const outcome = await settledOf(job.id);
      expect(outcome).toMatchObject({ outcome: 'failed', errorCode: 'claude-unavailable' });
      expect(Date.parse(outcome.retryAfter!)).toBeGreaterThan(Date.now() + 3_600_000);
      expect(stateOf(job.id)).toBe('failed');
      expect(queue.list().find((j) => j.id === job.id)!.startedAt).toBeUndefined();
      expect(runner.runs).toHaveLength(0);
      // The creative is back to how it was, and the chat says why.
      const store = new CreativeStore(ref.projectDir);
      expect((await store.get(ref.creativeSlug)).status).toBe('draft');
      expect((await store.readConversation(ref.creativeSlug)).some((e) => e.type === 'system' && e.level === 'error')).toBe(true);
    });

    it('with the server\'s queue gate: a job the gate keeps queued fails timeout at its deadline, never started', async () => {
      const { runs, ws, gate: g } = await accountsSetup(null);
      // The workspace's one agent place is taken by another job: the automatic turn waits in the queue.
      g.setWorkspaceLimits(ws, { agent: 1, render: null });
      const other = g.forWorkspace(ws).admit({ id: 'other-job', kind: 'creative' });
      expect(other.ok).toBe(true);
      await setup({ marked: true, runHooks: runs.forWorkspace(ws), jobGate: g.forWorkspace(ws), ceilingMs: 400 });
      const job = await service.start(ref);
      await vi.waitFor(() => expect(queue.list().find((j) => j.id === job.id)!.waitReason).toBe('workspace-queue'));
      expect(await settledOf(job.id)).toMatchObject({ outcome: 'failed', errorCode: 'timeout' });
      expect(stateOf(job.id)).toBe('failed');
      expect(queue.list().find((j) => j.id === job.id)!.startedAt).toBeUndefined();
      expect(runner.runs).toHaveLength(0);
      if (other.ok) other.release();
    });

    it('a limited account whose reset is within the ceiling is waited for', async () => {
      const { runs, ws } = await accountsSetup(10 * 60_000);
      const waiting: number[] = [];
      const stop = new AbortController();
      const begun = runs.forWorkspace(ws).begin({
        jobId: 'j1', kind: 'creative', projectSlug: 'acme', projectDir: '/x/acme', creativeSlug: 'promo', actor: null,
        signal: stop.signal, onWaiting: (until) => waiting.push(until), deadlineAt: Date.now() + 45 * 60_000,
      });
      await vi.waitFor(() => expect(waiting).toHaveLength(1));
      stop.abort();
      await expect(begun).rejects.toBeTruthy();
    });
  });
});

describe('video analyses of an automatic project (spec §5)', () => {
  let t: AnalysisApp | null = null;
  afterEach(async () => {
    if (!t) return;
    for (const r of t.runner.runs) r.end();
    await t.app.close();
    await rm(t.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    t = null;
  });

  it('never hold: no length to confirm, no transcription choice', async () => {
    // A long video with sound, and a saved method that asks: a person's project would hold it twice.
    t = await analysisApp({
      media: (real) => ({ ...real, available: true, probe: async () => ({ width: 640, height: 360, durationSec: LONG_VIDEO_SEC + 60, fps: 25, audio: true }) }),
      ffExec: async () => ({ code: 0, stdout: '', stderr: '', notFound: false }), transcription: { method: 'ask' },
    });
    const file = join(t.projectDir, 'project.json');
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), automatic: { clientId: 'client-1' } }));
    const h = analysisHelpers(t);
    const asset = await h.put('clip.mp4', 'fake video');
    await t.analyses.ensure(t.ref, [asset], { from: 'library' });
    const [job] = await h.analysisJobs();
    expect(job!.waitReason).toBeUndefined();
    await vi.waitFor(async () => expect((await h.analysisJobs())[0]!.state).not.toBe('queued'));
  });
});
