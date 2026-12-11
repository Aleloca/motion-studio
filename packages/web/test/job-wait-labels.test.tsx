/** Server phase 4, Task 7 (spec §17): a job waiting for the server's queue limits says where it is, and until when. */
import type { JobSummary } from '@motion-studio/shared';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '../src/i18n.tsx';
import { jobWaitText, useJobWaitText } from '../src/jobWait.ts';
import { messages } from '@motion-studio/shared';

afterEach(cleanup);

type Waiting = Pick<JobSummary, 'waitReason' | 'queuePosition' | 'waitUntil' | 'estimateSec'>;
function Label({ job }: { job: Waiting }) {
  const text = useJobWaitText();
  return <p>{text(job)}</p>;
}
// 13:45 in the test's own time zone, whatever it is.
const at = new Date(2026, 11, 11, 13, 45, 0).toISOString();

describe('wait labels of the queue limits', () => {
  it('the three wait reasons render with their numbers', () => {
    render(
      <I18nProvider locale="it">
        <Label job={{ waitReason: 'server-queue', queuePosition: 2, estimateSec: 250 }} />
        <Label job={{ waitReason: 'workspace-queue', queuePosition: 1 }} />
        <Label job={{ waitReason: 'claude-limit', waitUntil: at }} />
      </I18nProvider>,
    );
    expect(screen.getByText('In coda sul server: 2° · circa 4 min')).toBeTruthy();
    expect(screen.getByText('In coda nello spazio di lavoro: 1°')).toBeTruthy();
    expect(screen.getByText('Account Claude dello spazio di lavoro al limite fino alle 13:45')).toBeTruthy();
  });

  it('no estimate: the place alone; English; the older reasons unchanged; no reason: null', () => {
    const it_ = messages('it');
    const en = messages('en');
    expect(jobWaitText(it_, 'it', { waitReason: 'server-queue', queuePosition: 3 })).toBe('In coda sul server: 3°');
    expect(jobWaitText(en, 'en', { waitReason: 'server-queue', queuePosition: 3, estimateSec: 20 })).toBe('Queued on the server: #3 · about 1 min');
    expect(jobWaitText(en, 'en', { waitReason: 'workspace-queue', queuePosition: 2 })).toBe('Queued in the workspace: #2');
    expect(jobWaitText(it_, 'it', { waitReason: 'variant-slot' })).toBe('in coda: due varianti già al lavoro');
    expect(jobWaitText(it_, 'it', {})).toBeNull();
  });
});
