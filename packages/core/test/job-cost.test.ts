// @vitest-environment node
/** Service API phase 1, Task 4 (spec §6): a job's cost is its own ledger lines plus its children's. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { UsageRecord } from '@motion-studio/shared';
import { JobQueue } from '../src/jobs/job-queue.ts';
import { jobCostUsd } from '../src/usage/job-cost.ts';
import { UsageLedger } from '../src/usage/usage-ledger.ts';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'ms-job-cost-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const line = (jobId: string, costUsd: number | null, over: Partial<UsageRecord> = {}): UsageRecord => ({
  at: new Date().toISOString(), jobId, kind: 'creative', creativeSlug: 'promo', version: 1, attempt: 1,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd, models: [], durationMs: null, outcome: 'ok',
  sessionId: null, cumulativeCostUsd: null, cumulativeModels: [], ...over,
});
const paid = (jobId: string, costUsd: number): UsageRecord => line(jobId, costUsd, {
  kind: 'paid', version: null, attempt: null, paid: { provider: 'higgsfield', service: 'video', model: 'kling', units: { amount: 5, unit: 'seconds' } },
});

describe('job cost', () => {
  it('job cost sums the turn and its child jobs', async () => {
    const queue = new JobQueue({ concurrency: 2, lanes: { video: 1 } });
    let child = '';
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    // The turn's run queues a clip (as the agent's generate_video does): the clip is its child.
    const turn = queue.enqueue({
      key: 'turn', kind: 'creative', label: 'turn',
      run: async () => { child = queue.enqueue({ key: 'clip', kind: 'asset-generation', label: 'clip', lane: 'video', run: () => held }).id; },
    });
    await queue.whenSettled(turn.id);
    expect(queue.childrenOf(turn.id)).toEqual([child]);
    // A job queued from elsewhere is nobody's child.
    const other = queue.enqueue({ key: 'other', kind: 'export', label: 'other', run: async () => {} });
    const ledger = new UsageLedger();
    await ledger.append(dir, line(turn.id, 0.30));
    await ledger.append(dir, paid(child, 0.245));
    await ledger.append(dir, paid(other.id, 1));
    const active = (id: string) => ['queued', 'running'].includes(queue.list().find((j) => j.id === id)?.state ?? '');
    expect(await jobCostUsd(ledger, dir, turn.id, (id) => queue.childrenOf(id), { active })).toEqual({ costUsd: 0.545, final: false });
    release();
    await queue.whenIdle();
    expect(await jobCostUsd(ledger, dir, turn.id, (id) => queue.childrenOf(id), { active })).toEqual({ costUsd: 0.545, final: true });
    expect(queue.childrenOf(other.id)).toEqual([]);
    // What a spending cap counts: the paid services only, not the agent's Claude run.
    expect((await jobCostUsd(ledger, dir, turn.id, (id) => queue.childrenOf(id), { paidOnly: true })).costUsd).toBe(0.245);
  });

  it('a call made for a job (inJob) queues its children; an explicit parent counts too', async () => {
    const queue = new JobQueue({ concurrency: 2 });
    const a = queue.inJob('parent-1', () => queue.enqueue({ key: 'a', kind: 'export', label: 'a', run: async () => {} }));
    const b = queue.enqueue({ key: 'b', kind: 'creative', label: 'b', parentJobId: 'parent-1', run: async () => {} });
    await queue.whenIdle();
    expect(queue.childrenOf('parent-1')).toEqual([a.id, b.id]);
    // Only an explicit parent is in the summary (the app reads it as a group turn's helper).
    expect(a.parentJobId).toBeUndefined();
    expect(b.parentJobId).toBe('parent-1');
  });

  it('a line of unknown cost counts 0 and the cost is not final', async () => {
    const ledger = new UsageLedger();
    await ledger.append(dir, line('j', 0.1));
    await ledger.append(dir, line('j', null, { estimated: true }));
    expect(await jobCostUsd(ledger, dir, 'j', () => [])).toEqual({ costUsd: 0.1, final: false });
    expect(await jobCostUsd(ledger, dir, 'none', () => [])).toEqual({ costUsd: 0, final: true });
  });
});
