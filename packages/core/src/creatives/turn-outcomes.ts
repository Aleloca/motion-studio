import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { assertNotRealUserData } from '../app-config.ts';
import type { CreativeRef, TurnOutcome } from './creative-turns.ts';

/** A job id as the queue makes them (`randomUUID`): the only names a record file takes. */
const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The most outcomes kept in memory (the files stay). */
const MEMORY_MAX = 1000;

const outcomeSchema = z.object({
  state: z.string().optional(), savedVersion: z.number().int().min(1).nullable(), stopped: z.boolean(), unchanged: z.literal(true).optional(),
  outcome: z.enum(['done', 'failed', 'needs_confirmation', 'cancelled']),
  estimatedUsd: z.number().optional(), errorCode: z.string().optional(), retryAfter: z.string().optional(),
});
const recordSchema = z.object({ projectSlug: z.string(), creativeSlug: z.string(), outcome: outcomeSchema, at: z.iso.datetime() });

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** The record file of job `jobId` in a core's config folder; null for a name the queue never makes. */
const recordFileOf = (configDir: string, jobId: string): string | null =>
  JOB_ID.test(jobId) ? join(configDir, 'turn-outcomes', `${sha(jobId).slice(0, 32)}.json`) : null;

/** Service API (true deletion): removes the outcome record of job `jobId` from a core's config folder (none: nothing to do). */
export async function forgetTurnOutcome(configDir: string, jobId: string): Promise<void> {
  const file = recordFileOf(configDir, jobId);
  if (file) await rm(file, { force: true });
}

/**
 * Service API (spec §4, "Job status"): how each turn of an automatic project ended, kept after the job queue forgets it (it
 * keeps 100 jobs, and none across a restart), so `GET /jobs/:j` still answers its status, version and error. One small file
 * per job in the core's config folder (out of the agent's reach and out of git); in memory only without one (tests).
 */
export class TurnOutcomeStore {
  private readonly memory = new Map<string, z.infer<typeof recordSchema>>();

  constructor(private readonly configDir: string | null) { if (configDir !== null) assertNotRealUserData(configDir); }

  private file(jobId: string): string | null {
    return this.configDir === null ? null : recordFileOf(this.configDir, jobId);
  }

  async record(ref: CreativeRef, jobId: string, outcome: TurnOutcome): Promise<void> {
    const rec = { projectSlug: ref.projectSlug, creativeSlug: ref.creativeSlug, outcome: outcomeSchema.parse(outcome), at: new Date().toISOString() };
    this.memory.set(jobId, rec);
    if (this.memory.size > MEMORY_MAX) this.memory.delete(this.memory.keys().next().value!);
    const file = this.file(jobId);
    if (!file) return;
    await mkdir(join(this.configDir!, 'turn-outcomes'), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(rec), { mode: 0o600 });
    await rename(tmp, file);
  }

  /** The outcome of turn `jobId` of that creative; null when none was recorded (or it was another creative's). */
  async get(ref: Pick<CreativeRef, 'projectSlug' | 'creativeSlug'>, jobId: string): Promise<TurnOutcome | null> {
    let rec = this.memory.get(jobId) ?? null;
    if (!rec) {
      const file = this.file(jobId);
      if (!file) return null;
      try {
        const parsed = recordSchema.safeParse(JSON.parse(await readFile(file, 'utf8')));
        rec = parsed.success ? parsed.data : null;
      } catch { return null; }
    }
    if (!rec || rec.projectSlug !== ref.projectSlug || rec.creativeSlug !== ref.creativeSlug) return null;
    const { state, ...rest } = rec.outcome;
    return { ...rest, state };
  }
}
