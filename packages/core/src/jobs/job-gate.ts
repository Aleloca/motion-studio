import type { JobKind, JobWaitReason } from '@motion-studio/shared';

/**
 * Server phase 4, Task 7 (spec §17): what a job takes from the server while it runs. `agent`: a Claude Code run; `render`:
 * Chrome and ffmpeg. Every other kind takes nothing the server limits.
 */
export type GateResource = 'agent' | 'render';

/**
 * The kinds that run Claude Code and take a place of the gate. Rule (decisions 2081, 2085): a kind that a running gated job
 * awaits is never gated, or the waiter could hold the last place its own dependency needs. So `creative-group` (the
 * coordinator, which waits on its helpers) and `video-analysis` (a creative's first turn waits for the analyses of its
 * brief's videos, decision 1478) are not here; their own lanes (two per workspace each) still bound them.
 */
export const AGENT_GATED_KINDS: readonly JobKind[] = ['creative', 'brand-analysis', 'asset-description', 'console', 'localize',
  'variant-directions', 'brief', 'subtitles-translate'];

/** The resource a job of `kind` takes, or null when the gate never holds it. The one place that decides what is gated. */
export function gateResource(kind: JobKind): GateResource | null {
  if (kind === 'render') return 'render';
  return AGENT_GATED_KINDS.includes(kind) ? 'agent' : null;
}

/**
 * The gate's answer for a job the queue would start now. `ok`: it may start, and `release` must be called once it ends.
 * Refused: it stays queued with `reason` (`position` 1-based, `until` an epoch in ms, `estimateSec` the expected wait).
 */
export type Admission = { ok: true; release(): void }
  | { ok: false; reason: JobWaitReason; position?: number; until?: number; estimateSec?: number };

/**
 * A limit above the queue's own lanes (`JobQueue` option `gate`): the platform's one gate for the whole server, seen by each
 * workspace core through its own view. `forget`: a queued job the queue no longer offers (cancelled, held, or out of its
 * lane's room). `onChange`: room may have opened (a job ended, a limit changed, an account came back): the queue pumps.
 */
export interface JobGate {
  admit(job: { id: string; kind: JobKind }): Admission;
  forget(id: string): void;
  onChange(fn: () => void): () => void;
}
