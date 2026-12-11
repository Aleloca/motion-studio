import type { JobSummary, Locale, Messages } from '@motion-studio/shared';
import { formatDate, TIME_OF_DAY, useLocale, useT } from './i18n.tsx';

type Waiting = Pick<JobSummary, 'waitReason' | 'queuePosition' | 'waitUntil' | 'estimateSec'>;

/** The wait reasons the server's queue limits give (server phase 4, spec §17): they carry a place, an estimate or a time. */
export const isLimitWait = (job: Waiting): boolean =>
  job.waitReason === 'server-queue' || job.waitReason === 'workspace-queue' || job.waitReason === 'claude-limit';

/**
 * Why a queued job waits, in words: the server's queue limits with their numbers ("In coda sul server: 2° · circa 4 min",
 * "In coda nello spazio di lavoro: 1°", "… al limite fino alle 14:30"), the other reasons as they always were; null when the
 * job gives no reason.
 */
export function jobWaitText(t: Messages, locale: Locale, job: Waiting): string | null {
  const w = t.web.jobWait;
  switch (job.waitReason) {
    case undefined: return null;
    case 'server-queue':
      if (job.queuePosition === undefined) break;
      return w.serverQueue({ n: job.queuePosition, ...(job.estimateSec !== undefined ? { min: Math.max(1, Math.round(job.estimateSec / 60)) } : {}) });
    case 'workspace-queue':
      if (job.queuePosition === undefined) break;
      return w.workspaceQueue({ n: job.queuePosition });
    case 'claude-limit':
      if (job.waitUntil === undefined) break;
      return w.claudeLimit({ time: formatDate(locale, job.waitUntil, TIME_OF_DAY) });
    default: break;
  }
  return t.web.variantGroup.waitReasons[job.waitReason];
}

/** `jobWaitText` in the current language. */
export function useJobWaitText(): (job: Waiting) => string | null {
  const t = useT();
  const locale = useLocale();
  return (job) => jobWaitText(t, locale, job);
}
