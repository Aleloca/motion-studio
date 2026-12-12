/**
 * Server phase 4, Task 9 (spec §10 "Permessi e conferme", §11; ruling T8-E): behind the platform, an agent's approval is
 * answered only by the person who started the job or by a workspace admin (or a server admin); the same people, and only
 * they, may stop, cancel, redirect or write to a running job. Single-user (no `trustedFront`): unchanged.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlatformActor } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { AppConfigStore } from '../src/app-config.ts';
import { ApprovalBroker } from '../src/approvals/broker.ts';
import type { CreativeTurnService } from '../src/creatives/creative-turns.ts';
import { Git } from '../src/git.ts';
import { t } from '../src/i18n.ts';
import type { JobQueue } from '../src/jobs/job-queue.ts';
import { buildServer } from '../src/server/app.ts';
import { testDownloads } from './helpers/downloads.ts';

const ANN: PlatformActor = { userId: 'u-ann', label: 'ann@example.com', role: 'member' };
const BOB: PlatformActor = { userId: 'u-bob', label: 'bob@example.com', role: 'member' };
const ADA: PlatformActor = { userId: 'u-ada', label: 'ada@example.com', role: 'admin' };
const SAM: PlatformActor = { userId: 'u-sam', label: 'sam@example.com', role: 'server-admin' };
const ACTORS: Record<string, PlatformActor> = { ann: ANN, bob: BOB, ada: ADA, sam: SAM };

let base: string;
let app: FastifyInstance;
let broker: ApprovalBroker;
let queue: JobQueue;

async function boot(front: boolean) {
  base = await mkdtemp(join(tmpdir(), 'ms-appr-owner-'));
  broker = new ApprovalBroker({ broadcast: () => {} });
  let turns: CreativeTurnService | null = null;
  app = await buildServer({ downloads: testDownloads(),
    uiToken: null, sandbox: async () => ({ available: false, reason: 'test' }), appConfig: new AppConfigStore(join(base, 'c')), git: new Git(),
    doctor: async () => [], runner: new ClaudeCodeRunner(['true']), approvals: broker,
    onSubtitles: (_s, t) => { turns = t; },
    ...(front ? { trustedFront: { publicApiBase: '/api', actor: (req) => ACTORS[String(req.headers['x-test-user'])] ?? null, authorize: () => undefined } } : {}),
  });
  queue = (turns! as unknown as { deps: { queue: JobQueue } }).deps.queue;
}

/** A job Ann started that runs until it is stopped. */
function annsJob(kind: 'creative' | 'console' = 'creative'): string {
  const job = queue.runAs(ANN, () => queue.enqueue({
    key: `k-${Math.random()}`, kind, label: 'turn',
    run: (signal) => new Promise<'cancelled'>((resolve) => signal.addEventListener('abort', () => resolve('cancelled'))),
  }));
  return job.id;
}
const ask = (jobId: string) => {
  void broker.request({ jobId, projectSlug: 'acme', projectDir: join(base, 'ws', 'acme'), creativeSlug: 'promo', kind: 'tool', toolName: 'Bash', input: { command: 'ls' } });
  return broker.pending().find((r) => r.jobId === jobId)!.id;
};
const as = (user: string, method: 'POST', url: string, payload: unknown) => app.inject({ method, url, payload: payload as object, headers: { 'x-test-user': user } });

afterEach(async () => { await app?.close(); });

describe('approvals behind the platform', () => {
  beforeEach(() => boot(true));

  it('an approval is answered by the person who started the job or a workspace admin; another member gets 403 approval-not-yours', async () => {
    const job = annsJob();
    const id = ask(job);
    const refused = await as('bob', 'POST', `/api/approvals/${id}`, { decision: 'once' });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toEqual({ code: 'approval-not-yours', error: t().platform.approvalNotYours });
    expect(broker.pending().map((r) => r.id)).toContain(id); // still waiting
    expect((await as('ann', 'POST', `/api/approvals/${id}`, { decision: 'once' })).statusCode).toBe(200);

    const second = ask(job);
    expect((await as('ada', 'POST', `/api/approvals/${second}`, { decision: 'deny' })).statusCode).toBe(200);
    const third = ask(job);
    expect((await as('sam', 'POST', `/api/approvals/${third}`, { decision: 'deny' })).statusCode).toBe(200);
  });

  it('the answer to a question follows the same rule', async () => {
    const job = annsJob();
    void broker.request({ jobId: job, projectSlug: 'acme', projectDir: join(base, 'ws', 'acme'), creativeSlug: 'promo', kind: 'question', toolName: 'AskUserQuestion', input: {},
      questions: [{ question: 'Which?', header: 'Pick', multiSelect: false, options: [{ label: 'A', description: '' }, { label: 'B', description: '' }] }] } as never);
    const id = broker.pending().find((r) => r.jobId === job)!.id;
    const refused = await as('bob', 'POST', `/api/approvals/${id}/answer`, { answers: [{ selected: [0] }] });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().code).toBe('approval-not-yours');
    expect(broker.pending().map((r) => r.id)).toContain(id);
  });

  it('an approval of a job the queue does not know is left to admins', async () => {
    const id = ask('ghost-job');
    expect((await as('ann', 'POST', `/api/approvals/${id}`, { decision: 'once' })).statusCode).toBe(403);
    expect((await as('ada', 'POST', `/api/approvals/${id}`, { decision: 'once' })).statusCode).toBe(200);
  });

  it('an unknown approval is still 404', async () => {
    expect((await as('bob', 'POST', '/api/approvals/nope', { decision: 'once' })).statusCode).toBe(404);
  });
});

describe('acting on a running job behind the platform (ruling T8-E)', () => {
  beforeEach(() => boot(true));

  it.each([
    ['stop', (id: string) => `/api/jobs/${id}/stop`, {}],
    ['cancel', (id: string) => `/api/jobs/${id}/cancel`, {}],
  ] as const)('%s: another member gets 403 job-not-yours; the starter may', async (_name, url, body) => {
    const job = annsJob();
    const refused = await as('bob', 'POST', url(job), body);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toEqual({ code: 'job-not-yours', error: t().platform.jobNotYours });
    expect(queue.list().find((j) => j.id === job)!.state).toBe('running');
    expect((await as('ann', 'POST', url(job), body)).statusCode).toBe(200);
  });

  it.each(['ada', 'sam'])('stop: %s (an admin) may stop someone else\'s job', async (who) => {
    const job = annsJob();
    expect((await as(who, 'POST', `/api/jobs/${job}/stop`, {})).statusCode).toBe(200);
  });

  it('redirect: another member gets 403 job-not-yours before anything is checked', async () => {
    const job = annsJob();
    const refused = await as('bob', 'POST', `/api/jobs/${job}/redirect`, { clientId: 'c1', text: 'go left' });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().code).toBe('job-not-yours');
    // The starter passes the rule (the turn itself is a fake: whatever it answers, it is not the 403).
    expect((await as('ann', 'POST', `/api/jobs/${job}/redirect`, { clientId: 'c1', text: 'go left' })).json().code).not.toBe('job-not-yours');
  });

  it('console messages: another member gets 403 job-not-yours', async () => {
    const job = annsJob('console');
    const refused = await as('bob', 'POST', `/api/console/${job}/messages`, { clientId: 'c1', text: 'hello' });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().code).toBe('job-not-yours');
    expect((await as('ada', 'POST', `/api/console/${job}/messages`, { clientId: 'c1', text: 'hello' })).json().code).not.toBe('job-not-yours');
  });

  it('a job\'s summary names who started it by user id only (never the label)', async () => {
    const job = annsJob();
    const summary = queue.list().find((j) => j.id === job)!;
    expect(summary.startedBy).toBe('u-ann');
    expect(JSON.stringify(summary)).not.toContain('ann@example.com');
  });

  it('an unknown job is still 404', async () => {
    expect((await as('bob', 'POST', '/api/jobs/nope/stop', {})).statusCode).toBe(404);
  });
});

describe('single-user (no trusted front): unchanged', () => {
  beforeEach(() => boot(false));

  it('anyone answers and stops', async () => {
    const job = annsJob();
    expect(queue.list().find((j) => j.id === job)!.startedBy).toBeUndefined();
    const id = ask(job);
    expect((await app.inject({ method: 'POST', url: `/api/approvals/${id}`, payload: { decision: 'once' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/jobs/${job}/stop`, payload: {} })).statusCode).toBe(200);
  });
});
