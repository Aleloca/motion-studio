// @vitest-environment node
/**
 * Service API phase 1, Task 8 (fix round 3): a job the purge hold refuses at the queue cleans up as if cancelled before its
 * start when it has no failure hook: a person's queued turn gives the creative its status back with a note, and a group
 * turn's marker (which a restart would put back in the queue) is cleared.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '../src/i18n.ts';
import { CreativeSideStateStore } from '../src/creatives/creative-side-state.ts';
import type { JobQueue } from '../src/jobs/job-queue.ts';
import { liveApp, type LiveApp } from './helpers/live-app.ts';
import { variantApp, type VariantApp } from './helpers/variant-app.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

let s: LiveApp | undefined;
let v: VariantApp | undefined;
afterEach(async () => { await s?.app.close(); await v?.close(); s = undefined; v = undefined; });

describe('a job refused by the purge hold', () => {
  it('a person\'s turn ends cancelled: the creative is back to its status, with a note, and no agent ran', async () => {
    let queue: JobQueue | null = null;
    s = await liveApp({ extra: { onQueue: (q) => { queue = q; } } });
    const before = (await s.creative()).status;
    queue!.setGuard(() => 'project-purging');
    const res = await s.app.inject({ method: 'POST', url: `${s.url}/turns`, payload: { text: 'Primo' } });
    expect(res.statusCode, res.body).toBeLessThan(300);
    await s.waitIdle();
    expect((await s.jobs()).find((j) => j.kind === 'creative')?.state).toBe('cancelled');
    await vi.waitFor(async () => expect((await s!.creative()).status).toBe(before));
    const notes = (await s.conversation()).filter((e) => e.type === 'system');
    expect(notes).toContainEqual(expect.objectContaining({ level: 'info', text: t().jobs.cancelledNote }));
    expect(s.runner.runs).toHaveLength(0);
  });

  it('a group turn ends cancelled and its marker is cleared (a restart does not queue it again)', async () => {
    let queue: JobQueue | null = null;
    const side = new CreativeSideStateStore(null);
    v = await variantApp({ settings: { singleAgent: true, confirmPaidProviders: false }, sideState: side, onQueue: (q) => { queue = q; } });
    const slug = await v.group(['Audace', 'Calma', 'Retro']);
    queue!.setGuard(() => 'project-purging');
    const res = await v.app.inject({ method: 'POST', url: `${v.url(slug)}/turns`, payload: { text: 'Più grande', pins: [] } });
    expect(res.statusCode, res.body).toBeLessThan(300);
    await vi.waitFor(async () => expect((await v!.jobs()).find((j) => j.kind === 'creative-group')?.state).toBe('cancelled'));
    await vi.waitFor(async () => expect((await side.group(v!.projectDir, slug)).turn).toBeUndefined());
    expect(v.runner.runs).toHaveLength(0);
  });
});
