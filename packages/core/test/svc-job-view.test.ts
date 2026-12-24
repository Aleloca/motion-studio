/**
 * Service API phase 1, Task 5 (spec §4, "Job status"): the API's view of a job from the core's job and the turn's recorded
 * outcome, and the outcome record that outlives the job queue (a restart).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { JobSummary } from '@motion-studio/shared';
import type { TurnOutcome } from '../src/creatives/creative-turns.ts';
import { TurnOutcomeStore } from '../src/creatives/turn-outcomes.ts';
import type { SvcObject } from '../src/platform/svc/objects.ts';
import { svcJobView } from '../src/platform/svc/routes-creatives.ts';

const obj: SvcObject = {
  publicId: 'j_1', clientId: 'cl', kind: 'job', externalRef: null, workspaceId: 'ws', projectSlug: 'acme', internalId: '0b3c9a4e-1111-4222-8333-944455556666',
  purgedAt: null, createdAt: '2026-12-23T10:00:00.000Z', meta: { creativeId: 'c_1' },
};
const NOW = Date.parse('2026-12-23T10:10:00.000Z');
const job = (o: Partial<JobSummary>): JobSummary => ({ id: obj.internalId, key: 'k', kind: 'creative', label: 'x', state: 'running', createdAt: '2026-12-23T10:00:00.000Z', ...o });
const outcome = (o: Partial<TurnOutcome>): TurnOutcome => ({ state: 'succeeded', savedVersion: 2, stopped: false, outcome: 'done', ...o });
const cost = { costUsd: 0.12 };

describe('svcJobView', () => {
  it('queued and running follow the core job; a done turn names its version', () => {
    expect(svcJobView(job({ state: 'queued' }), null, cost, obj, NOW)).toEqual({ jobId: 'j_1', status: 'queued', creativeId: 'c_1', costUsd: 0.12 });
    expect(svcJobView(job({ state: 'running' }), null, cost, obj, NOW).status).toBe('running');
    expect(svcJobView(job({ state: 'succeeded' }), outcome({}), cost, obj, NOW)).toEqual({ jobId: 'j_1', status: 'done', creativeId: 'c_1', versionId: 'c_1.v2', costUsd: 0.12 });
  });

  it('a turn that kept the latest version is done with note no-change and no versionId', () => {
    expect(svcJobView(null, outcome({ unchanged: true }), cost, obj, NOW)).toEqual({ jobId: 'j_1', status: 'done', creativeId: 'c_1', costUsd: 0.12, note: 'no-change' });
  });

  it('needs_confirmation carries estimatedUsd; failed carries the code, an English message and retryAfter', () => {
    expect(svcJobView(job({ state: 'failed' }), outcome({ outcome: 'needs_confirmation', savedVersion: null, estimatedUsd: 0.21 }), cost, obj, NOW))
      .toEqual({ jobId: 'j_1', status: 'needs_confirmation', creativeId: 'c_1', costUsd: 0.12, estimatedUsd: 0.21 });
    const failed = svcJobView(job({ state: 'failed', error: 'Nessun account' }), outcome({ outcome: 'failed', savedVersion: null, errorCode: 'claude-unavailable', retryAfter: '2026-12-23T13:00:00.000Z' }), cost, obj, NOW);
    expect(failed.error).toEqual({ code: 'claude-unavailable', message: expect.stringContaining('limited'), retryAfter: '2026-12-23T13:00:00.000Z' });
    expect(svcJobView(null, outcome({ outcome: 'cancelled', savedVersion: null }), cost, obj, NOW)).toEqual({ jobId: 'j_1', status: 'cancelled', creativeId: 'c_1', costUsd: 0.12 });
  });

  it('a job that ended moments ago without a recorded outcome is still settling; later its own state; unknown to the core: interrupted', () => {
    expect(svcJobView(job({ state: 'succeeded', finishedAt: new Date(NOW - 2_000).toISOString() }), null, cost, obj, NOW).status).toBe('running');
    expect(svcJobView(job({ state: 'succeeded', finishedAt: new Date(NOW - 60_000).toISOString() }), null, cost, obj, NOW).status).toBe('done');
    expect(svcJobView(job({ state: 'failed', finishedAt: new Date(NOW - 60_000).toISOString() }), null, cost, obj, NOW).error?.code).toBe('failed');
    expect(svcJobView(null, null, cost, obj, NOW)).toMatchObject({ status: 'failed', error: { code: 'interrupted' } });
  });
});

describe('TurnOutcomeStore', () => {
  let dir: string | undefined;
  afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); dir = undefined; });

  it('keeps each outcome on disk, for that creative only: a new store (a restart) reads it', async () => {
    dir = await mkdtemp(join(tmpdir(), 'ms-turn-outcomes-'));
    const ref = { root: '/r', projectSlug: 'acme', projectDir: '/r/acme', creativeSlug: 'post' };
    await new TurnOutcomeStore(dir).record(ref, obj.internalId, outcome({ unchanged: true }));
    const again = new TurnOutcomeStore(dir);
    expect(await again.get(ref, obj.internalId)).toEqual(outcome({ unchanged: true }));
    expect(await again.get({ ...ref, creativeSlug: 'other' }, obj.internalId)).toBeNull();
    expect(await again.get(ref, '0b3c9a4e-1111-4222-8333-000000000000')).toBeNull();
    expect(await again.get(ref, '../../etc/passwd')).toBeNull();
  });
});
