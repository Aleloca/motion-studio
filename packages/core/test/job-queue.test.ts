import type { JobSummary } from '@motion-studio/shared';
import { describe, expect, it } from 'vitest';
import { JobCancelledError, JobConflictError, JobFailedError, JobQueue } from '../src/jobs/job-queue.ts';

const deferred = () => {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('JobQueue', () => {
  it('a rejection with JobCancelledError ends the job cancelled, with its message (ruling T8-B)', async () => {
    const q = new JobQueue({ concurrency: 1 });
    const job = q.enqueue({ key: 'k', kind: 'creative', label: 'j', run: async () => { throw new JobCancelledError('Bob is now editing'); } });
    await q.whenIdle();
    expect(q.list().find((j) => j.id === job.id)).toMatchObject({ state: 'cancelled', error: 'Bob is now editing' });
  });
  it('respects the concurrency limit', async () => {
    const q = new JobQueue({ concurrency: 2 });
    const ds = [deferred(), deferred(), deferred()];
    const jobs = ds.map((d, i) => q.enqueue({ key: `k${i}`, kind: 'creative', label: `j${i}`, run: () => d.promise }));
    await tick();
    expect(q.list().filter((j) => j.state === 'running')).toHaveLength(2);
    ds[0]!.resolve();
    await tick(); await tick();
    expect(q.list().find((j) => j.id === jobs[2]!.id)?.state).toBe('running');
    ds[1]!.resolve(); ds[2]!.resolve();
    await q.whenIdle();
    expect(q.list().every((j) => j.state === 'succeeded')).toBe(true);
  });
  it('phase 15: a slot group runs at most its limit; a blocked job waits with its reason and holds no slot', async () => {
    const q = new JobQueue({ concurrency: 3 });
    const ds = [deferred(), deferred(), deferred(), deferred()];
    const slot = { group: 'variants:x', limit: 2, reason: 'variant-slot' as const };
    const jobs = ds.slice(0, 3).map((d, i) => q.enqueue({ key: `v${i}`, kind: 'creative', label: `v${i}`, slot, run: () => d.promise }));
    // Queued after the blocked third variant, a job outside the group takes the free slot.
    const other = q.enqueue({ key: 'other', kind: 'creative', label: 'other', run: () => ds[3]!.promise });
    await tick();
    const state = (id: string) => q.list().find((j) => j.id === id)!;
    expect(jobs.map((j) => state(j.id).state)).toEqual(['running', 'running', 'queued']);
    expect(state(jobs[2]!.id).waitReason).toBe('variant-slot');
    expect(jobs[2]!.waitReason).toBe('variant-slot');
    expect(state(other.id).state).toBe('running');
    expect(state(other.id).waitReason).toBeUndefined();
    ds[0]!.reject(new Error('boom'));
    await tick(); await tick();
    expect(state(jobs[2]!.id).state).toBe('running');
    expect(state(jobs[2]!.id).waitReason).toBeUndefined();
    ds[1]!.resolve(); ds[2]!.resolve(); ds[3]!.resolve();
    await q.whenIdle();
    expect(state(jobs[0]!.id).waitReason).toBeUndefined();
  });
  it('phase 15: a held job stays queued with its reason, holds no slot, changes reason, starts when released, and can be cancelled', async () => {
    const q = new JobQueue({ concurrency: 1 });
    const ds = [deferred(), deferred()];
    let ran = false;
    const held = q.enqueue({ key: 'h', kind: 'creative', label: 'h', hold: 'variant-directions', run: () => { ran = true; return ds[0]!.promise; } });
    const other = q.enqueue({ key: 'o', kind: 'creative', label: 'o', run: () => ds[1]!.promise });
    await tick();
    const state = (id: string) => q.list().find((j) => j.id === id)!;
    expect(held).toMatchObject({ state: 'queued', waitReason: 'variant-directions' });
    expect(state(other.id).state).toBe('running');
    expect(q.setHold(held.id, 'variant-confirm')).toBe(true);
    expect(state(held.id).waitReason).toBe('variant-confirm');
    ds[1]!.resolve();
    await tick(); await tick();
    expect(state(held.id).state).toBe('queued');
    expect(ran).toBe(false);
    expect(q.setHold(held.id, null)).toBe(true);
    await tick();
    expect(state(held.id)).toMatchObject({ state: 'running' });
    expect(state(held.id).waitReason).toBeUndefined();
    expect(q.setHold(held.id, 'variant-confirm')).toBe(false);
    ds[0]!.resolve();
    await q.whenIdle();
    const again = q.enqueue({ key: 'h2', kind: 'creative', label: 'h2', hold: 'variant-confirm', run: async () => { ran = false; } });
    expect(q.cancel(again.id)).toBe(true);
    expect(state(again.id).state).toBe('cancelled');
    expect(ran).toBe(true);
  });
  it('keeps the formats a job targets in its summary', async () => {
    const q = new JobQueue({ concurrency: 1 });
    const job = q.enqueue({ key: 'f', kind: 'creative', label: 'f', formats: ['reel'], run: async () => {} });
    expect(job.formats).toEqual(['reel']);
    expect(q.enqueue({ key: 'g', kind: 'creative', label: 'g', run: async () => {} }).formats).toBeUndefined();
    await q.whenIdle();
    expect(q.list().find((j) => j.id === job.id)?.formats).toEqual(['reel']);
  });
  it('rejects a second active job with the same key', () => {
    const q = new JobQueue({ concurrency: 1 });
    q.enqueue({ key: 'same', kind: 'creative', label: 'a', run: () => deferred().promise });
    expect(() => q.enqueue({ key: 'same', kind: 'creative', label: 'b', run: async () => {} })).toThrow(JobConflictError);
  });
  it('allows the same key again after the first finishes', async () => {
    const q = new JobQueue({ concurrency: 1 });
    q.enqueue({ key: 'k', kind: 'creative', label: 'a', run: async () => {} });
    await q.whenIdle();
    expect(() => q.enqueue({ key: 'k', kind: 'creative', label: 'b', run: async () => {} })).not.toThrow();
  });
  it('marks failures with the error message', async () => {
    const q = new JobQueue({ concurrency: 1 });
    const job = q.enqueue({ key: 'k', kind: 'creative', label: 'a', run: async () => { throw new Error('nope'); } });
    await q.whenIdle();
    expect(q.list().find((j) => j.id === job.id)).toMatchObject({ state: 'failed', error: 'nope' });
  });
  it('cancels a running job via its AbortSignal and a queued job without running it', async () => {
    const q = new JobQueue({ concurrency: 1 });
    let ran = false;
    const running = q.enqueue({
      key: 'a', kind: 'creative', label: 'a',
      run: (signal) => new Promise<void>((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')))),
    });
    const queued = q.enqueue({ key: 'b', kind: 'creative', label: 'b', run: async () => { ran = true; } });
    await tick();
    expect(q.cancel(queued.id)).toBe(true);
    expect(q.cancel(running.id)).toBe(true);
    await q.whenIdle();
    expect(ran).toBe(false);
    expect(q.list().map((j) => j.state).sort()).toEqual(['cancelled', 'cancelled']);
    expect(q.cancel(running.id)).toBe(false);
  });
  it('reports every state change through onUpdate', async () => {
    const updates: JobSummary[] = [];
    const q = new JobQueue({ concurrency: 1, onUpdate: (j) => updates.push(j) });
    q.enqueue({ key: 'k', kind: 'creative', label: 'a', run: async () => {} });
    await q.whenIdle();
    expect(updates.map((u) => u.state)).toEqual(['queued', 'running', 'succeeded']);
  });
  it('starts waiting jobs when concurrency is raised', async () => {
    const q = new JobQueue({ concurrency: 1 });
    const d1 = deferred(); const d2 = deferred();
    q.enqueue({ key: 'a', kind: 'creative', label: 'a', run: () => d1.promise });
    q.enqueue({ key: 'b', kind: 'creative', label: 'b', run: () => d2.promise });
    await tick();
    q.setConcurrency(2);
    await tick();
    expect(q.list().filter((j) => j.state === 'running')).toHaveLength(2);
    d1.resolve(); d2.resolve();
    await q.whenIdle();
  });
  it('handles a non-async run that throws synchronously', async () => {
    const q = new JobQueue({ concurrency: 1 });
    const job = q.enqueue({ key: 'k', kind: 'creative', label: 'a', run: () => { throw new Error('sync error'); } });
    await q.whenIdle();
    expect(q.list().find((j) => j.id === job.id)).toMatchObject({ state: 'failed', error: 'sync error' });
  });
  it('handles a run that rejects with a non-Error value', async () => {
    const q = new JobQueue({ concurrency: 1 });
    const job = q.enqueue({ key: 'k', kind: 'creative', label: 'a', run: async () => { throw 'string error'; } });
    await q.whenIdle();
    expect(q.list().find((j) => j.id === job.id)).toMatchObject({ state: 'failed', error: 'string error' });
  });
  it('handles onUpdate throwing without stranding the job', async () => {
    const updates: JobSummary[] = [];
    const q = new JobQueue({ concurrency: 1, onUpdate: (j) => {
      updates.push(j);
      if (j.state === 'running') throw new Error('listener error');
    } });
    const job = q.enqueue({ key: 'k', kind: 'creative', label: 'a', run: async () => {} });
    await q.whenIdle();
    expect(q.list().find((j) => j.id === job.id)).toMatchObject({ state: 'succeeded' });
    expect(updates.length).toBeGreaterThanOrEqual(3);
  });
  it('a run that resolves normally succeeds even if the abort arrived after the work finished', async () => {
    const q = new JobQueue({ concurrency: 1 });
    const d = deferred();
    const job = q.enqueue({ key: 'k', kind: 'creative', label: 'a', run: () => d.promise });
    await tick();
    q.cancel(job.id);
    d.resolve();
    await q.whenIdle();
    expect(q.list()[0]).toMatchObject({ state: 'succeeded' });
  });
  it('a run can resolve to "cancelled" to report an explicit cancellation', async () => {
    const q = new JobQueue({ concurrency: 1 });
    const job = q.enqueue({
      key: 'k', kind: 'creative', label: 'a',
      run: (signal) => new Promise<'cancelled'>((res) => signal.addEventListener('abort', () => res('cancelled'))),
    });
    await tick();
    q.cancel(job.id);
    await q.whenIdle();
    expect(q.list()[0]).toMatchObject({ state: 'cancelled' });
  });
  it('clamps concurrency to 1..8 and ignores non-integers', async () => {
    const running = (q: JobQueue) => q.list().filter((j) => j.state === 'running').length;
    const q = new JobQueue({ concurrency: 2 });
    const ds = Array.from({ length: 10 }, () => deferred());
    ds.forEach((d, i) => q.enqueue({ key: `k${i}`, kind: 'creative', label: `${i}`, run: () => d.promise }));
    await tick();
    expect(running(q)).toBe(2);
    q.setConcurrency(Number.NaN);
    q.setConcurrency(100);
    await tick();
    expect(running(q)).toBe(8);
    q.setConcurrency(0);
    q.setConcurrency(2.5);
    ds.forEach((d) => d.resolve());
    await q.whenIdle();
    const q2 = new JobQueue({ concurrency: 0 });
    const d2 = deferred();
    q2.enqueue({ key: 'x', kind: 'creative', label: 'x', run: () => d2.promise });
    await tick();
    expect(running(q2)).toBe(1);
    d2.resolve();
    await q2.whenIdle();
  });
  it('patches the session id of a job and broadcasts it once', async () => {
    const updates: JobSummary[] = [];
    const q = new JobQueue({ concurrency: 1, onUpdate: (j) => updates.push(j) });
    const d = deferred();
    const job = q.enqueue({ key: 'k', kind: 'creative', label: 'a', run: () => d.promise });
    await tick();
    q.patch(job.id, { sessionId: 's1' });
    q.patch(job.id, { sessionId: 's1' });
    q.patch('unknown', { sessionId: 's2' });
    d.resolve();
    await q.whenIdle();
    expect(updates.map((u) => [u.state, u.sessionId])).toEqual([['queued', undefined], ['running', undefined], ['running', 's1'], ['succeeded', 's1']]);
  });
  it('calls onCancelledBeforeStart for a queued cancel only, and survives a throwing hook', async () => {
    const q = new JobQueue({ concurrency: 1 });
    const calls: string[] = [];
    const block = deferred();
    const running = q.enqueue({ key: 'a', kind: 'creative', label: 'a', run: (signal) => new Promise<'cancelled'>((res) => signal.addEventListener('abort', () => res('cancelled'))), onCancelledBeforeStart: () => { calls.push('running'); } });
    const queued = q.enqueue({ key: 'b', kind: 'creative', label: 'b', run: () => block.promise, onCancelledBeforeStart: () => { calls.push('queued'); throw new Error('hook'); } });
    const queued2 = q.enqueue({ key: 'c', kind: 'creative', label: 'c', run: () => block.promise, onCancelledBeforeStart: async () => { calls.push('queued2'); throw new Error('hook'); } });
    await tick();
    q.cancel(queued.id); q.cancel(queued2.id); q.cancel(running.id);
    await q.whenIdle();
    expect(calls).toEqual(['queued', 'queued2']);
    expect(q.list().every((j) => j.state === 'cancelled')).toBe(true);
  });
});

describe('JobFailedError', () => {
  it('marks the job failed even when the signal was aborted', async () => {
    const q = new JobQueue({ concurrency: 1 });
    const job = q.enqueue({
      key: 'a', kind: 'creative', label: 'a',
      run: (signal) => new Promise<void>((_, rej) => signal.addEventListener('abort', () => rej(new JobFailedError('commit fallito')))),
    });
    await new Promise((r) => setTimeout(r, 0));
    q.cancel(job.id);
    await q.whenIdle();
    expect(q.list()[0]).toMatchObject({ state: 'failed', error: 'commit fallito' });
  });
});
