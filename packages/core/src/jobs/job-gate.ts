import type { JobKind, JobWaitReason } from '@motion-studio/shared';

/**
 * Server phase 4, Task 7 (spec §17): what a job takes from the server while it runs. `agent`: a Claude Code run; `render`:
 * Chrome and ffmpeg. Every other kind takes nothing the server limits.
 */
export type GateResource = 'agent' | 'render';

/**
 * The kinds that run Claude Code. `creative-group` (the coordinator) is not one of them: it waits on its own helpers, so
 * gating it could deadlock at a limit of 1; its own lane (two per workspace) still bounds it.
 */
export const AGENT_GATED_KINDS: readonly JobKind[] = ['creative', 'brand-analysis', 'asset-description', 'console', 'localize',
  'variant-directions', 'brief', 'video-analysis', 'subtitles-translate'];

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
