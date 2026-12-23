// @vitest-environment node
/**
 * Service API phase 1, Task 5: `maxUsd` on `POST …/creatives` (with `generate`) and `POST …/turns` caps an automatic job's
 * paid services only when a service client sends it; anyone else's is ignored. The controlled runner (no `claude`), the
 * `studio` bridge called as the MCP server would, a fake image provider.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlatformActor } from '@motion-studio/shared';
import { AppConfigStore } from '../src/app-config.ts';
import { ApprovalBroker } from '../src/approvals/broker.ts';
import { AgentBridge } from '../src/bridge/bridge.ts';
import { Git } from '../src/git.ts';
import { MemoryVault } from '../src/secrets/vault.ts';
import { buildTestCore, testConfigDir } from './helpers/core-app.ts';
import { ControlledRunner, type ControlledRun } from './helpers/controlled-runner.ts';
import { testDownloads } from './helpers/downloads.ts';

vi.setConfig({ testTimeout: 30_000 });

const P = '/api/projects/acme/creatives';
const brief = { goal: 'Lancio app', message: '', formats: ['instagram-post-1x1'], durationSec: 6, assets: [], notes: '' };
const SERVICE: PlatformActor = { userId: 'client:c1', label: 'Trion', role: 'member', via: 'service', tokenName: 'Trion' };
const PERSON: PlatformActor = { userId: 'u1', label: 'Mia', role: 'member' };

let base: string | undefined;
let app: FastifyInstance;
let runner: ControlledRunner;
let actor: PlatformActor;
let providerCalls: string[];

async function setup() {
  base = await mkdtemp(join(tmpdir(), 'ms-max-usd-'));
  runner = new ControlledRunner();
  providerCalls = [];
  const bridge = new AgentBridge();
  bridge.setOrigin('http://127.0.0.1:9');
  app = await buildTestCore({
    requireSandbox: false, workspace: join(base, 'ws'), downloads: testDownloads(join(base, 'downloads')),
    sandbox: async () => ({ available: false, reason: 'test' }),
    appConfig: new AppConfigStore(join(base, 'config')), configDir: join(base, 'config'), git: new Git(), runner,
    doctor: async () => [], claudeVersion: async () => '2.1.0', bridge, approvals: new ApprovalBroker({ configDir: testConfigDir(), broadcast: () => {} }),
    mcpCommand: [process.execPath, join(base, 'never-started-mcp.mjs')], vault: new MemoryVault({ OPENAI_API_KEY: 'sk-test' }),
    trustedFront: { publicApiBase: '/api', actor: () => actor, authorize: () => undefined },
    // Every project of this core is a service client's (automatic).
    automaticClientOf: () => 'c1',
    providerHttp: {
      fetch: (async (url: string) => {
        providerCalls.push(String(url));
        return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('png').toString('base64') }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch,
      lookup: async () => [{ address: '93.184.216.34', family: 4 as const }],
    },
  });
  actor = SERVICE;
  expect((await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } })).statusCode).toBeLessThan(300);
}
afterEach(async () => {
  if (!base) return;
  for (const r of runner.runs) r.end();
  await app.close();
  await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  base = undefined;
});

const bridgeCall = async (run: ControlledRun, tool: string, args: Record<string, unknown>) => {
  const config = JSON.parse(await readFile(run.req.mcpConfigPath!, 'utf8')) as { mcpServers: { studio: { env: Record<string, string> } } };
  const token = (await readFile(config.mcpServers.studio.env.MOTION_STUDIO_BRIDGE_TOKEN_FILE!, 'utf8')).trim();
  return app.inject({ method: 'POST', url: `/api/bridge/${tool}`, headers: { 'x-motion-studio-bridge': token }, payload: args });
};
/** gpt-image-2 high quality at 1024×1024: about $0.21, over a 0.10 cap. */
const paidCall = (run: ControlledRun) => bridgeCall(run, 'generate_image', { prompt: 'Banner blu', width: 1024, height: 1024, quality: 'high' });
const outcomeOf = async (slug: string, jobId: string) => {
  let body: { outcome: { outcome: string; estimatedUsd?: number } | null } = { outcome: null };
  await vi.waitFor(async () => {
    body = (await app.inject(`${P}/${slug}/jobs/${jobId}`)).json();
    expect(body.outcome).not.toBeNull();
  }, { timeout: 15_000, interval: 50 });
  return body.outcome!;
};

describe('maxUsd (service clients only)', () => {
  it('a service client\'s maxUsd on POST creatives stops the job before a paid call over it', async () => {
    await setup();
    const made = (await app.inject({ method: 'POST', url: P, payload: { title: 'Lancio', brief, generate: true, maxUsd: 0.10 } })).json() as { slug: string; job: { id: string } };
    const run = await runner.next(0);
    expect((await paidCall(run)).statusCode).toBe(409);
    const o = await outcomeOf(made.slug, made.job.id);
    expect(o.outcome).toBe('needs_confirmation');
    expect(o.estimatedUsd).toBeCloseTo(0.21, 2);
    expect(providerCalls).toEqual([]);
  });

  it('a person\'s maxUsd is ignored, on POST creatives and on POST turns', async () => {
    await setup();
    actor = PERSON;
    const made = (await app.inject({ method: 'POST', url: P, payload: { title: 'Lancio', brief, generate: true, maxUsd: 0.10 } })).json() as { slug: string; job: { id: string } };
    const run = await runner.next(0);
    expect((await paidCall(run)).statusCode).toBe(200);
    expect(providerCalls).toHaveLength(1);
    // Cancelled: the turn ends without repair runs (none of this test's business).
    await app.inject({ method: 'POST', url: `/api/jobs/${made.job.id}/cancel` });
    expect((await outcomeOf(made.slug, made.job.id)).outcome).toBe('cancelled');
    const turn = (await app.inject({ method: 'POST', url: `${P}/${made.slug}/turns`, payload: { text: 'Più blu', maxUsd: 0.10 } })).json() as { id: string };
    const run1 = await runner.next(1);
    expect((await paidCall(run1)).statusCode).toBe(200);
    expect(providerCalls).toHaveLength(2);
    await app.inject({ method: 'POST', url: `/api/jobs/${turn.id}/cancel` });
    expect((await outcomeOf(made.slug, turn.id)).outcome).toBe('cancelled');
    // And a service client's on POST turns is a cap.
    actor = SERVICE;
    const capped = (await app.inject({ method: 'POST', url: `${P}/${made.slug}/turns`, payload: { text: 'Ancora', maxUsd: 0.10 } })).json() as { id: string };
    expect((await paidCall(await runner.next(2))).statusCode).toBe(409);
    expect((await outcomeOf(made.slug, capped.id)).outcome).toBe('needs_confirmation');
    expect(providerCalls).toHaveLength(2);
  });
});
