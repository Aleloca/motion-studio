import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isSessionId, lockScopeOf, type AgentEvent, type PlatformActor } from '@motion-studio/shared';
import { ClaudeUnavailableError, NoClaudeAccountError, PROJECT_SCOPE, runLockScope, type AgentRunHooks, type RunLease, type RunLeaseRequest } from '../agent/run-hooks.ts';
import type { AgentRunResult } from '../agent/runner.ts';
import { redact } from '../secrets/vault.ts';
import { auditActorOf, type AuditLog } from './audit.ts';
import type { ClaudeAccounts } from './claude-accounts.ts';
import type { PlatformDb } from './db.ts';

/** A usage limit without a reset time lasts this long (probe §6 fallback). */
export const DEFAULT_LIMIT_MS = 3_600_000;
/** Final review T5: a reset time already past (or about to be) still holds the account this long. */
export const MIN_LIMIT_MS = 60_000;
/** While every account is limited, the wait re-checks at least this often (an admin may add or fix an account meanwhile). */
const WAIT_SLICE_MS = 60_000;
/** The Bash command kept in the audit. */
const COMMAND_MAX = 500;

/** Probe §6 (fallback, not observed): the text of a result that stopped at the account's usage limit. */
const LIMIT_TEXT = /usage limit|rate limit|limit reached/i;
/** Probe §1 (measured): `Failed to authenticate. API Error: 401 OAuth access token is invalid.` */
const AUTH_TEXT = /Failed to authenticate|401|invalid.*token/i;

export interface PlatformAgentRunsOptions {
  store: PlatformDb;
  accounts: ClaudeAccounts;
  audit: AuditLog;
  now?: () => number;
  /** Test seam: waits `ms` or until `signal` aborts (then rejects). */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /**
   * Task 8: told when the first run on a scope starts and when its last run ends (`agentRunning` changed there), so the
   * lock on it is reported again or may expire. Never stops a run.
   */
  onRunningChange?: (workspaceId: string, projectSlug: string, scope: string) => void;
  /**
   * Ruling T8-B: called once per run, right before its first `claude` process is recorded, with the run's lock scope (none:
   * not called). Takes a free lock for the run's actor; throws (RunLockedError) when someone else holds it.
   */
  claimLock?: (workspaceId: string, projectSlug: string, scope: string, actor: PlatformActor | null, opts?: { whileWaiting?: boolean }) => void;
  /**
   * Ruling F-B: told when a run starts waiting for an account's reset (at its start or after its account hit the limit) and
   * when the wait is over (an account was found, or the wait failed): the server's queue gate does not count the job meanwhile.
   */
  onWaiting?: (workspaceId: string, jobId: string) => void;
  onResumed?: (workspaceId: string, jobId: string) => void;
}

interface Candidate { id: string; label: string; status: 'active' | 'error'; limited_until: number | null; last_used_at: number | null; position: number }

/**
 * One agent run (one launcher start): its leases share it, so `agentRunning` holds across an account switch. `counted`: the
 * run is in `running` (it has a lease and is not waiting); `waiting` (ruling F-B): it waits for an account's reset after its
 * account hit the limit, and does not count meanwhile (its lock may expire or pass; it is claimed again on resume).
 */
interface RunState { key: string | null; refs: number; counted: boolean; waiting: boolean; workspaceId: string; projectSlug: string; scope: string | null }

const defaultSleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); };
  const onAbort = () => { done(); reject(signal.reason ?? new Error('aborted')); };
  const timer = setTimeout(() => { done(); resolve(); }, ms);
  signal.addEventListener('abort', onAbort, { once: true });
});

const tokenEnvName = (kind: 'oauth-token' | 'api-key') => (kind === 'oauth-token' ? 'CLAUDE_CODE_OAUTH_TOKEN' : 'ANTHROPIC_API_KEY');

/** The file paths a tool call names (`file_path`, `path`, `notebook_path`), for the audit. */
function pathsOf(input: unknown): string[] {
  if (!input || typeof input !== 'object') return [];
  const o = input as Record<string, unknown>;
  return ['file_path', 'path', 'notebook_path'].map((k) => o[k]).filter((v): v is string => typeof v === 'string' && v !== '');
}

/**
 * Server phase 4, Task 5 (spec §10): the Claude account of every agent run of the server. One instance for the server
 * (in-flight counts are shared by every workspace); `forWorkspace` gives a core its hooks. Each `claude` process gets a lease:
 * one `agent_runs` row, `agent.run.started` / `agent.run.finished` in the audit, and `agent.tool` / `agent.permission` for
 * what it did. A run that hits the account's limit or whose token is refused moves to the next account (`next`).
 */
export class PlatformAgentRuns {
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly running = new Map<string, number>();

  constructor(private readonly opts: PlatformAgentRunsOptions) {
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? defaultSleep;
  }

  /** The hooks of one workspace's core. */
  forWorkspace(workspaceId: string): AgentRunHooks {
    return {
      begin: (req) => this.begin(workspaceId, req),
      agentRunning: (projectSlug, scope) => this.agentRunning(workspaceId, projectSlug, scope),
    };
  }

  agentRunning(workspaceId: string, projectSlug: string, scope: string): boolean {
    return (this.running.get(runKey(workspaceId, projectSlug, lockScopeOf(scope))) ?? 0) > 0;
  }

  /**
   * The account of a new run: with `resumeSessionId`, the account that holds the session when it is still usable; else the
   * least busy, then least recently used, then first in the workspace's order. None assigned (or all in error): 409
   * `no-claude-account`. All limited: waits for the first reset (or the signal).
   */
  async begin(workspaceId: string, req: RunLeaseRequest): Promise<RunLease> {
    // Ruling T8-C: the lock scope (a creative's, or the project's for a brand analysis); null: the run holds no lock.
    const scope = runLockScope(req.kind, req.creativeSlug);
    let account: Candidate | null = null;
    let resumed: boolean | undefined;
    if (req.resumeSessionId) {
      // Final review A-M6: only a session a run of THIS workspace and project recorded (an account shared with another
      // workspace may hold that workspace's sessions too: never resumed here).
      const owner = this.opts.store.db.prepare(
        'SELECT account_id FROM agent_runs WHERE workspace_id = ? AND project = ? AND session_id = ? AND account_id IS NOT NULL ORDER BY started_at DESC, rowid DESC LIMIT 1',
      ).get(workspaceId, req.projectSlug, req.resumeSessionId) as { account_id: string } | undefined;
      if (owner) account = this.candidates(workspaceId).find((c) => c.id === owner.account_id && this.usable(c)) ?? null;
      // Another account than the session's: its file is copied over first, so the resume finds it (probe §3).
      if (!account) {
        account = await this.pickFor(workspaceId, req, null);
        if (owner && owner.account_id !== account.id) await this.copySession(owner.account_id, account.id, req.resumeSessionId);
      }
      // Whatever happened (a failed copy, a session from before the leases, a folder emptied by a new token): the resume
      // works only when the chosen account holds the session file. Otherwise the launcher starts a new session.
      resumed = owner ? await this.holdsSession(account.id, req.resumeSessionId) : false;
    } else {
      account = await this.pickFor(workspaceId, req, null);
    }
    // Ruling T8-B: once the account is chosen and before anything is recorded or spawned, the run takes its scope's lock
    // (free: for its actor) or is cancelled (someone else edits there now).
    if (scope !== null) this.opts.claimLock?.(workspaceId, req.projectSlug, scope, req.actor);
    const run: RunState = { key: scope === null ? null : runKey(workspaceId, req.projectSlug, scope), refs: 0, counted: false, waiting: false, workspaceId, projectSlug: req.projectSlug, scope };
    const lease = this.lease(workspaceId, req, run, account, resumed ? req.resumeSessionId ?? null : null);
    return resumed === undefined ? lease : { ...lease, resumed };
  }

  // ---- internals ----

  private runningChanged(run: RunState): void {
    if (run.scope === null) return;
    try { this.opts.onRunningChange?.(run.workspaceId, run.projectSlug, run.scope); } catch { /* never stops a run */ }
  }

  /** Puts the run in `running` or takes it out (once each way); the first in or last out on its scope tells the locks. */
  private setCounted(run: RunState, on: boolean): void {
    if (run.key === null || run.counted === on) return;
    run.counted = on;
    const before = this.running.get(run.key) ?? 0;
    const n = Math.max(0, before + (on ? 1 : -1));
    if (n > 0) this.running.set(run.key, n);
    else this.running.delete(run.key);
    if ((before === 0) !== (n === 0)) this.runningChanged(run);
  }

  /**
   * `pick`, and ruling F-B around its wait: the job leaves the queue gate while it waits (`onWaiting`/`onResumed`), and a
   * started run (`run`) stops counting for `agentRunning`. On resume such a run claims its lock again (someone else's:
   * RunLockedError, the run is cancelled) and counts again.
   */
  private async pickFor(workspaceId: string, req: RunLeaseRequest, run: RunState | null): Promise<Candidate> {
    let waited = false;
    const onWait = () => {
      waited = true;
      try { this.opts.onWaiting?.(workspaceId, req.jobId); } catch { /* never stops a run */ }
      if (run) { run.waiting = true; this.setCounted(run, false); }
    };
    let picked: Candidate;
    try {
      picked = await this.pick(workspaceId, req, onWait);
    } finally {
      if (waited) { try { this.opts.onResumed?.(workspaceId, req.jobId); } catch { /* never stops a run */ } }
    }
    if (waited && run) {
      if (run.scope !== null) this.opts.claimLock?.(workspaceId, req.projectSlug, run.scope, req.actor, { whileWaiting: true });
      run.waiting = false;
      if (run.refs > 0) this.setCounted(run, true);
    }
    return picked;
  }

  private candidates(workspaceId: string): Candidate[] {
    return this.opts.store.db.prepare(
      `SELECT a.id, a.label, a.status, a.limited_until, a.last_used_at, w.position FROM workspace_claude_accounts w
       JOIN claude_accounts a ON a.id = w.account_id WHERE w.workspace_id = ? ORDER BY w.position`,
    ).all(workspaceId) as unknown as Candidate[];
  }

  private usable(c: Candidate): boolean {
    return c.status === 'active' && !(c.limited_until !== null && c.limited_until > this.now());
  }

  /** The next free account, waiting (and saying so once per reset time) while every one is limited. */
  private async pick(workspaceId: string, req: RunLeaseRequest, onWait?: () => void): Promise<Candidate> {
    let told: number | null = null;
    let waiting = false;
    for (;;) {
      const all = this.candidates(workspaceId);
      if (all.length === 0) throw new NoClaudeAccountError();
      const free = all.filter((c) => this.usable(c));
      if (free.length > 0) {
        const { accounts } = this.opts;
        free.sort((a, b) => accounts.runningOf(a.id) - accounts.runningOf(b.id)
          || (a.last_used_at ?? -Infinity) - (b.last_used_at ?? -Infinity)
          || a.position - b.position);
        return free[0]!;
      }
      const limited = all.filter((c) => c.status === 'active' && c.limited_until !== null).map((c) => c.limited_until!);
      // Every account is in error: nothing to wait for, an admin must fix one.
      if (limited.length === 0) throw new NoClaudeAccountError();
      const until = Math.min(...limited);
      // Service API: an automatic job waits only for a reset within its ceiling; a later one fails it now, saying when.
      if (req.deadlineAt !== undefined && until > req.deadlineAt) throw new ClaudeUnavailableError(until);
      if (told !== until) { told = until; try { req.onWaiting(until); } catch { /* a faulty listener must not stop the wait */ } }
      if (req.signal.aborted) throw req.signal.reason ?? new Error('aborted');
      if (!waiting) { waiting = true; onWait?.(); }
      await this.sleep(Math.max(1, Math.min(until - this.now(), WAIT_SLICE_MS)), req.signal);
    }
  }

  private lease(workspaceId: string, req: RunLeaseRequest, run: RunState, account: Candidate, sessionId: string | null): RunLease {
    const { accounts, audit, store } = this.opts;
    const configDir = accounts.prepareFolder(account.id);
    const { kind, secret } = accounts.secretOf(account.id);
    const id = randomUUID();
    const startedAt = this.now();
    store.db.prepare(
      `INSERT INTO agent_runs (id, job_id, workspace_id, project, creative, kind, started_by, account_id, session_id, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, req.jobId, workspaceId, req.projectSlug, req.creativeSlug, req.kind, req.actor?.userId ?? null, account.id, sessionId, startedAt);
    accounts.runStarted(account.id);
    accounts.markUsed(account.id);
    run.refs += 1;
    if (!run.waiting) this.setCounted(run, true);
    const target = `${req.projectSlug}/${req.creativeSlug ?? PROJECT_SCOPE}`;
    const log = (action: string, details: Record<string, unknown>, costUsd?: number | null) => {
      try {
        audit.append({ ...actorOf(req.actor), workspaceId, action, target, details: { jobId: req.jobId, ...details }, ...(costUsd != null ? { costUsd } : {}) });
      } catch { /* the audit must never stop a run */ }
    };
    log('agent.run.started', { account: account.label, kind: req.kind, runId: id });

    let session = sessionId;
    let limitedUntil: number | null = null;
    let resetsAt: number | null = null;
    let authError: string | null = null;
    let marked = false;
    let released = false;
    let ended = false;
    const self = this;
    // Final review T5: a reset time in the past (a stale event, a skewed clock) still holds the account a minute.
    const limitFrom = (at: number | null) => (at !== null ? Math.max(at, self.now() + MIN_LIMIT_MS) : self.now() + DEFAULT_LIMIT_MS);
    const setSession = (s: string) => {
      if (s === session) return;
      session = s;
      store.db.prepare('UPDATE agent_runs SET session_id = ? WHERE id = ?').run(s, id);
    };
    const mark = () => {
      if (marked) return;
      marked = true;
      try {
        if (limitedUntil !== null) accounts.markLimited(account.id, limitedUntil);
        else if (authError !== null) accounts.markError(account.id, authError);
      } catch { /* the account was removed meanwhile */ }
    };
    const release = () => {
      if (released) return;
      released = true;
      accounts.runEnded(account.id);
    };
    const lease: RunLease = {
      accountId: account.id, accountLabel: account.label,
      env: { CLAUDE_CONFIG_DIR: configDir, [tokenEnvName(kind)]: secret, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' },
      observe(e: AgentEvent) {
        try {
          if (e.kind === 'session') setSession(e.sessionId);
          else if (e.kind === 'rate_limit') {
            if (typeof e.resetsAt === 'number') resetsAt = e.resetsAt * 1000;
            if (e.status === 'rejected') limitedUntil ??= limitFrom(resetsAt);
          } else if (e.kind === 'result') {
            if (e.sessionId) setSession(e.sessionId);
            if (!e.ok) {
              const text = `${e.error ?? ''}\n${e.text ?? ''}`;
              if (LIMIT_TEXT.test(text)) limitedUntil ??= limitFrom(resetsAt);
              else if (AUTH_TEXT.test(text)) authError ??= redact((e.error ?? e.text ?? 'authentication failed').trim(), [secret]);
            }
          } else if (e.kind === 'tool_use') {
            const input = (e.input && typeof e.input === 'object' ? e.input : {}) as Record<string, unknown>;
            const paths = pathsOf(input);
            const command = e.name === 'Bash' && typeof input.command === 'string' ? input.command.slice(0, COMMAND_MAX) : undefined;
            log('agent.tool', { tool: e.name, account: account.label, ...(paths.length ? { paths } : {}), ...(command !== undefined ? { command } : {}) });
          } else if (e.kind === 'approval_decided') {
            log('agent.permission', { tool: e.toolName, decision: e.decision, account: account.label });
          }
        } catch { /* observing never stops a run */ }
      },
      exhausted: () => limitedUntil !== null || authError !== null,
      async next(sid) {
        mark();
        release();
        const nextAccount = await self.pickFor(workspaceId, req, run);
        let resumed = false;
        if (sid !== undefined && isSessionId(sid)) {
          resumed = nextAccount.id === account.id || await self.copySession(account.id, nextAccount.id, sid);
        }
        return { lease: self.lease(workspaceId, req, run, nextAccount, resumed ? sid ?? null : null), resumed };
      },
      end(r: AgentRunResult) {
        if (ended) return;
        ended = true;
        mark();
        if (r.status === 'succeeded' && !lease.exhausted()) { try { accounts.markOk(account.id); } catch { /* removed meanwhile */ } }
        release();
        if (r.sessionId) setSession(r.sessionId);
        const outcome = limitedUntil !== null ? 'limited' : authError !== null ? 'auth-error' : r.status;
        const cost = r.usage?.costUsd ?? null;
        // Final review A-M7: never the account's secret, whatever the error says.
        const error = r.error ? redact(r.error, [secret]).slice(0, 500) : null;
        store.db.prepare('UPDATE agent_runs SET ended_at = ?, outcome = ?, cost_usd = ?, error = ? WHERE id = ?').run(self.now(), outcome, cost, error, id);
        log('agent.run.finished', { account: account.label, outcome, costUsd: cost, runId: id }, cost);
        run.refs -= 1;
        if (run.refs <= 0) self.setCounted(run, false);
      },
    };
    return lease;
  }

  /** The session file is in the account's folder (`projects/*\/<id>.jsonl`, a real file, found without following links). */
  private async holdsSession(accountId: string, sessionId: string): Promise<boolean> {
    return (await this.findSession(accountId, sessionId)) !== null;
  }

  /** The newest `projects/<folder>/<sessionId>.jsonl` of the account, or null; links are never followed. */
  private async findSession(accountId: string, sessionId: string): Promise<{ root: string; folder: string } | null> {
    if (!isSessionId(sessionId)) return null;
    try {
      const root = join(this.opts.accounts.configDirOf(accountId), 'projects');
      if (!isRealDir(await lstat(root).catch(() => null))) return null;
      const file = `${sessionId}.jsonl`;
      let best: { folder: string; mtime: number } | null = null;
      for (const folder of await readdir(root)) {
        if (!isRealDir(await lstat(join(root, folder)).catch(() => null))) continue;
        const st = await lstat(join(root, folder, file)).catch(() => null);
        if (st && st.isFile() && !st.isSymbolicLink() && (!best || st.mtimeMs > best.mtime)) best = { folder, mtime: st.mtimeMs };
      }
      return best ? { root, folder: best.folder } : null;
    } catch {
      return null;
    }
  }

  /**
   * Copies `projects/<folder>/<sessionId>.jsonl` from one account's config folder to the same place in another's (probe
   * §2/§3). The source is found by its id (`projects/*\/<id>.jsonl`), never by recomputing the folder name; no link is
   * followed on either side. False when there is nothing to copy or anything is off.
   */
  private async copySession(fromId: string, toId: string, sessionId: string): Promise<boolean> {
    if (!isSessionId(sessionId)) return false;
    try {
      const best = await this.findSession(fromId, sessionId);
      if (!best) return false;
      const from = best.root;
      const file = `${sessionId}.jsonl`;
      const src = await open(join(from, best.folder, file), constants.O_RDONLY | constants.O_NOFOLLOW);
      let data: Buffer;
      try { data = await src.readFile(); } finally { await src.close(); }
      const toRoot = this.opts.accounts.prepareFolder(toId);
      const toProjects = join(toRoot, 'projects');
      const toFolder = join(toProjects, best.folder);
      for (const d of [toProjects, toFolder]) {
        const st = await lstat(d).catch(() => null);
        if (!st) await mkdir(d, { mode: 0o700 });
        else if (!isRealDir(st)) return false;
      }
      const out = await open(join(toFolder, file), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
      try { await out.writeFile(data); } finally { await out.close(); }
      return true;
    } catch {
      return false;
    }
  }
}

const isRealDir = (st: { isDirectory(): boolean; isSymbolicLink(): boolean } | null) => Boolean(st && st.isDirectory() && !st.isSymbolicLink());

const runKey = (workspaceId: string, projectSlug: string, scope: string) => `${workspaceId}\0${projectSlug}\0${scope}`;

function actorOf(actor: PlatformActor | null) {
  return actor
    ? auditActorOf(actor)
    : { actorType: 'system' as const, actorId: null, actorLabel: 'system' };
}
