import { lockScopeOf, PROJECT_LOCK_SCOPE, type AgentEvent, type PlatformActor } from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { JobCancelledError } from '../jobs/job-queue.ts';
import { CodedError } from '../workspace-store.ts';
import type { AgentJobKind } from './policy.ts';
import type { AgentRunResult } from './runner.ts';

/**
 * Server phase 4, Task 5: the Claude account of an agent run (spec §10). Core types only: the platform implements them
 * (`platform/agent-runs.ts`); without them (single-user, tests) the launcher runs as before.
 */
export interface RunLeaseRequest {
  jobId: string; kind: AgentJobKind; projectSlug: string; projectDir: string;
  creativeSlug: string | null; resumeSessionId?: string; actor: PlatformActor | null; signal: AbortSignal;
  /** Every account of the workspace is at its limit until `until` (ms): the run waits; the core says so in the run's chat. */
  onWaiting(until: number): void;
  /**
   * Service API (spec §5): an automatic project's run, whose job must be over by then (ms). Nobody can fix an account for it:
   * no account fails at once (`no-claude-account`), and a reset later than this fails at once (`claude-unavailable`).
   */
  deadlineAt?: number;
}

export interface RunLease {
  accountId: string; accountLabel: string;
  /**
   * Set by `begin` when the request resumes a session: true when the chosen account holds the session file (its own, or
   * copied there). False: the resume would not find it, so the launcher starts a new session with the original request.
   */
  resumed?: boolean;
  /** For the `claude` process only: CLAUDE_CONFIG_DIR, the token variable, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1. */
  env: Record<string, string>;
  observe(e: AgentEvent): void;
  /** True once the run hit the account's usage limit (rate_limit "rejected", or the limit result text) or its auth failed. */
  exhausted(): boolean;
  /** Marks this account, picks the next (waiting via onWaiting when none is free), copies the session into it. */
  next(sessionId: string | undefined): Promise<{ lease: RunLease; resumed: boolean }>;
  end(r: AgentRunResult): void;
}

export interface AgentRunHooks {
  begin(req: RunLeaseRequest): Promise<RunLease>;
  /**
   * True while an agent runs on the project's lock `scope` (ruling T8-C): a creative's (its slug, a variant's host:
   * `lockScopeOf`), or `'@project'` for a brand analysis. Other project-level runs have no lock scope and never count.
   */
  agentRunning(projectSlug: string, scope: string): boolean;
}

/** The scope `agentRunning` uses for the runs that belong to the whole project: the project lock's (Task 8). */
export const PROJECT_SCOPE = PROJECT_LOCK_SCOPE;

/**
 * The lock scope of a run (rulings T8-A, T8-C): the creative's lock for a run on a creative (a variant's is its host's),
 * the project lock for a brand analysis, none for every other project-level run (console, brief, asset descriptions,
 * video analyses without a creative…).
 */
export function runLockScope(kind: AgentJobKind, creativeSlug: string | null): string | null {
  if (creativeSlug) return lockScopeOf(creativeSlug);
  return kind === 'brand-analysis' ? PROJECT_LOCK_SCOPE : null;
}

/**
 * Ruling T8-B: the run's scope is locked by someone else (who took it while the run waited in the queue): the run is
 * cancelled before any `claude` process starts, and the job says who edits now.
 */
export class RunLockedError extends JobCancelledError {
  /**
   * Final review B1-M1: `scope` words the message for the project lock (a brand analysis) or a creative's; ruling F-B:
   * `whileWaiting` for a run that lost its lock while it waited for a Claude account (it had started).
   */
  constructor(readonly holder: string, opts: { scope?: string; whileWaiting?: boolean } = {}) {
    const project = opts.scope === PROJECT_LOCK_SCOPE;
    const j = t().jobs;
    super(opts.whileWaiting
      ? (project ? j.runLockLostProjectBy : j.runLockLostBy)({ name: holder })
      : (project ? j.runLockedProjectBy : j.runLockedBy)({ name: holder }));
    this.name = 'RunLockedError';
  }
}

/** The workspace has no Claude account it can use (none assigned, or every one in error): 409 `no-claude-account`. */
export class NoClaudeAccountError extends CodedError {
  constructor() {
    super(409, t().platform.noClaudeAccount, 'no-claude-account');
    this.name = 'NoClaudeAccountError';
  }
}

/**
 * Service API (spec §5): every Claude account of the workspace is limited until after the automatic job's ceiling: 409
 * `claude-unavailable`, with `retryAfter` (ISO time) the first reset.
 */
export class ClaudeUnavailableError extends CodedError {
  readonly retryAfter: string;
  constructor(until: number) {
    super(409, t().platform.claudeUnavailable({ time: new Date(until).toISOString() }), 'claude-unavailable');
    this.name = 'ClaudeUnavailableError';
    this.retryAfter = new Date(until).toISOString();
  }
}

/** The variables that carry Claude credentials or its config folder: a leased run gets only its own. */
export const CLAUDE_AUTH_ENV = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CONFIG_DIR'] as const;

/**
 * Task 6 (ruling T6-A): the server-level variables that could send a leased run's Claude elsewhere or sign it in another
 * way (a proxy, Bedrock, Vertex, Foundry, cloud credentials). A leased run gets none of them; with CLAUDE_AUTH_ENV the
 * account's own variables are the only Claude settings it has.
 */
export const CLAUDE_ROUTING_ENV = [
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL', 'ANTHROPIC_VERTEX_PROJECT_ID',
  'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_BASE_URL', 'ANTHROPIC_FOUNDRY_RESOURCE',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_SKIP_BEDROCK_AUTH', 'CLAUDE_CODE_SKIP_VERTEX_AUTH',
  'CLOUD_ML_REGION', 'GOOGLE_APPLICATION_CREDENTIALS',
] as const;

/** CLAUDE_ROUTING_ENV plus every `AWS_*` variable present in `env` (default `process.env`). */
export function claudeRoutingEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...CLAUDE_ROUTING_ENV, ...Object.keys(env).filter((k) => k.startsWith('AWS_'))];
}
