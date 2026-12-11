/** Server phase 4, Task 7: the queue's gate (spec §17): what is gated, and how a refused job waits in its lane. */
import type { JobKind } from '@motion-studio/shared';
import { describe, expect, it } from 'vitest';
import { AGENT_GATED_KINDS, gateResource, type Admission, type JobGate } from '../src/jobs/job-gate.ts';
import { JobQueue } from '../src/jobs/job-queue.ts';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
};
const tick = () => new Promise((r) => setTimeout(r, 0));

/** A gate that refuses what `refuse` names and records every call. */
function scriptedGate() {
  const calls: string[] = [];
  const listeners = new Set<() => void>();
  const refuse = new Map<string, Admission & { ok: false }>();
  const gate: JobGate = {
    admit: (job) => {
      calls.push(`admit:${job.id}`);
      const r = refuse.get(job.id);
      return r ?? { ok: true, release: () => { calls.push(`release:${job.id}`); } };
    },
    forget: (id) => { calls.push(`forget:${id}`); },
    onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  };
  return { gate, calls, refuse, change: () => { for (const fn of listeners) fn(); }, listeners };
}

describe('gateResource', () => {
  it('renders take the render resource, agent kinds the agent one, the rest nothing', () => {
    expect(gateResource('render')).toBe('render');
    for (const k of AGENT_GATED_KINDS) expect(gateResource(k)).toBe('agent');
    for (const k of ['export', 'asset-generation', 'subtitles'] as JobKind[]) expect(gateResource(k)).toBeNull();
  });
  it('the coordinator kind is never gated', () => {
    expect(gateResource('creative-group')).toBeNull();
    expect(AGENT_GATED_KINDS).not.toContain('creative-group');
  });
  it('ruling T7-A: a kind a running gated job awaits is never gated (video analysis, awaited by a first turn)', () => {
    expect(gateResource('video-analysis')).toBeNull();
    expect(AGENT_GATED_KINDS).not.toContain('video-analysis');
  });
});

describe('JobQueue with a gate', () => {
  it('a refused job stays queued with the gate\'s reason, position, until and estimate, and leaves the lane\'s slot free', async () => {
    const g = scriptedGate();
    const q = new JobQueue({ concurrency: 1, gate: g.gate });
    const until = Date.UTC(2026, 11, 11, 13, 0, 0);
    // The id is known before enqueue: the gate refuses it from the first pump.
    g.refuse.set('a', { ok: false, reason: 'claude-limit', until });
    const d = deferred();
    const a = q.enqueue({ id: 'a', key: 'a', kind: 'creative', label: 'a', run: () => Promise.resolve() });
    const b = q.enqueue({ id: 'b', key: 'b', kind: 'export', label: 'b', run: () => d.promise });
    await tick();
    const state = (id: string) => q.list().find((j) => j.id === id)!;
    expect(a).toMatchObject({ state: 'queued', waitReason: 'claude-limit', waitUntil: new Date(until).toISOString() });
    expect(state(b.id).state).toBe('running');
    g.refuse.set('a', { ok: false, reason: 'server-queue', position: 2, estimateSec: 90 });
    d.resolve();
    await tick(); await tick();
    expect(state('a')).toMatchObject({ state: 'queued', waitReason: 'server-queue', queuePosition: 2, estimateSec: 90 });
    expect(state('a').waitUntil).toBeUndefined();
    g.refuse.delete('a');
    g.change();
    await q.whenIdle();
    expect(state('a')).toMatchObject({ state: 'succeeded' });
    expect(state('a').waitReason).toBeUndefined();
    expect(state('a').queuePosition).toBeUndefined();
    expect(state('a').estimateSec).toBeUndefined();
    expect(g.calls).toContain('release:a');
  });

  it('a job that ends releases its admission; a queued job cancelled is forgotten; closing unsubscribes', async () => {
    const g = scriptedGate();
    const q = new JobQueue({ concurrency: 1, gate: g.gate });
    g.refuse.set('w', { ok: false, reason: 'workspace-queue', position: 1 });
    const d = deferred();
    q.enqueue({ id: 'r', key: 'r', kind: 'render', label: 'r', run: () => d.promise });
    q.enqueue({ id: 'w', key: 'w', kind: 'creative', label: 'w', run: () => Promise.resolve() });
    await tick();
    expect(q.cancel('w')).toBe(true);
    expect(g.calls).toContain('forget:w');
    d.resolve();
    await q.whenIdle();
    expect(g.calls).toContain('release:r');
    expect(g.listeners.size).toBe(1);
    q.close();
    expect(g.listeners.size).toBe(0);
  });
});
