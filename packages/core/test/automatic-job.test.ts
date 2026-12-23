// @vitest-environment node
/**
 * Final review I1/M1: which jobs run in automatic mode (no paid card, questions answered at once). A person's job never does;
 * a failed project lookup counts as automatic only for a service client's job (Git's policy stays fail-closed on its own).
 */
import { describe, expect, it } from 'vitest';
import { automaticJob, confirmPaid, type JobParty } from '../src/approvals/confirm-paid.ts';
import type { ApprovalBroker } from '../src/approvals/broker.ts';

const c = { jobId: 'j1', projectSlug: 'p', projectDir: '/nowhere/p' };
const failing = async (): Promise<boolean> => { throw new Error('database is locked'); };
const yes = async () => true;
const no = async () => false;
const party = (p: JobParty) => () => p;

describe('automaticJob', () => {
  it('an automatic turn (its context says so) is automatic whatever the lookup', async () => {
    expect(await automaticJob({ automaticProject: failing, jobParty: party('person') }, { ...c, automatic: {} })).toBe(true);
  });

  it('a person\'s job is never automatic, even in an automatic project', async () => {
    expect(await automaticJob({ automaticProject: yes, jobParty: party('person') }, c)).toBe(false);
  });

  it('a client\'s job or the core\'s own job in an automatic project is; not in a person\'s project', async () => {
    expect(await automaticJob({ automaticProject: yes, jobParty: party('client') }, c)).toBe(true);
    expect(await automaticJob({ automaticProject: yes, jobParty: party('none') }, c)).toBe(true);
    expect(await automaticJob({ automaticProject: yes }, c)).toBe(true);
    expect(await automaticJob({ automaticProject: no, jobParty: party('client') }, c)).toBe(false);
  });

  it('M1: a failed lookup is automatic only for a client\'s job', async () => {
    expect(await automaticJob({ automaticProject: failing, jobParty: party('client') }, c)).toBe(true);
    expect(await automaticJob({ automaticProject: failing, jobParty: party('person') }, c)).toBe(false);
    expect(await automaticJob({ automaticProject: failing, jobParty: party('none') }, c)).toBe(false);
    expect(await automaticJob({ automaticProject: failing }, c)).toBe(false);
  });

  it('M1: a person\'s paid call still raises its card when the lookup fails', async () => {
    const requested: string[] = [];
    const approvals = {
      coverOf: () => null,
      request: (r: { toolName: string }) => { requested.push(r.toolName); return Promise.resolve({ decision: 'once' }); },
      cancelJob: () => {},
    } as unknown as ApprovalBroker;
    const settings = async () => ({ confirmPaidProviders: true }) as never;
    const release = await confirmPaid({ approvals, settings, automaticProject: failing, jobParty: party('person') },
      { ...c, creativeSlug: null, signal: new AbortController().signal }, 'provider:openai-images', 'Image', 'detail', undefined, { provider: 'openai', estimatedUsd: 0.04 });
    release();
    expect(requested).toEqual(['provider:openai-images']);
  });
});
