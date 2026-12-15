import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClaudeAccountKind, ClaudeAccountView, WorkspaceClaudeAccount } from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { redact } from '../secrets/vault.ts';
import { CodedError } from '../workspace-store.ts';
import { auditActorOf, type AuditLog, type PluginVia } from './audit.ts';
import { seal, unseal } from './crypto.ts';
import type { PlatformDb } from './db.ts';

/**
 * Checks a Claude token (or API key) for real: `ok`, or the reason it was refused (never containing the secret).
 * Injectable: tests never call the real CLI.
 */
export type VerifyClaudeToken = (kind: ClaudeAccountKind, secret: string) => Promise<{ ok: true } | { ok: false; reason: string }>;

/** Who changes an account; `via`: a plugin request (the audit names the plugin and its token). */
export interface ClaudeAccountActor extends PluginVia { userId: string; label: string; ip?: string | null }

export interface ClaudeAccountsOptions {
  verify?: VerifyClaudeToken;
  now?: () => number;
  audit: AuditLog;
  /** The `claude` command of the default verification (default `claude`). */
  claudeCommand?: string[];
  /** Called after any change (the accounts live only in the database: the platform asks for a backup soon). */
  onChanged?: () => void;
}

/** How long the default verification waits for its one-word turn. */
export const VERIFY_TIMEOUT_MS = 60_000;
const REASON_MAX = 500;

/**
 * What the verification's `claude` inherits from the server: an allow-list (the search path, the home, the locale, the
 * temp folder, the terminal, the user and shell), never the server's own environment (`SECRET_KEY`, `S3_*`, provider keys).
 */
const INHERITED_ENV = /^(?:PATH|HOME|LANG|LC_[A-Z_]+|TMPDIR|TERM|USER|SHELL)$/;

const secretEnvName = (kind: ClaudeAccountKind) => (kind === 'oauth-token' ? 'CLAUDE_CODE_OAUTH_TOKEN' : 'ANTHROPIC_API_KEY');

const clip = (s: string) => (s.length > REASON_MAX ? `${s.slice(0, REASON_MAX)}…` : s);

/** The `result` event of `claude -p --output-format json` (one JSON object; with stream-json, the last `result` line). */
function resultOf(stdout: string): { is_error?: unknown; result?: unknown } | null {
  const lines = stdout.trim().split('\n').reverse();
  for (const line of lines) {
    try {
      const v = JSON.parse(line) as unknown;
      if (v && typeof v === 'object' && (v as { type?: unknown }).type === 'result') return v as { is_error?: unknown; result?: unknown };
    } catch { /* not JSON: keep looking */ }
  }
  return null;
}

/**
 * The real check (probe §1: `claude auth status` does not contact the API, so it cannot tell a revoked token): one tiny turn,
 * `claude -p "reply ok" --model haiku --max-turns 1 --output-format json`, in an empty temporary `CLAUDE_CONFIG_DIR` (also
 * its working folder), with the secret only in the child's environment. ok = exit 0 and `is_error` false; otherwise the
 * result text (or stderr) with the secret redacted; no answer in `timeoutMs` = "timeout". The temporary folder is removed.
 */
export function defaultVerifyClaudeToken(
  command: string[] = ['claude'], opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): VerifyClaudeToken {
  return async (kind, secret) => {
    const from = opts.env ?? process.env;
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(from)) if (INHERITED_ENV.test(k) && v !== undefined) env[k] = v;
    const configDir = mkdtempSync(join(tmpdir(), 'ms-claude-verify-'));
    try {
      env.CLAUDE_CONFIG_DIR = configDir;
      env[secretEnvName(kind)] = secret;
      const [bin, ...pre] = command;
      const args = [...pre, '-p', 'reply ok', '--model', 'haiku', '--max-turns', '1', '--output-format', 'json', '--setting-sources', 'user'];
      const out = await new Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean; error?: string }>((resolve) => {
        try {
          execFile(bin!, args, { env, cwd: configDir, timeout: opts.timeoutMs ?? VERIFY_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, encoding: 'utf8' },
            (err, stdout, stderr) => {
              const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
              if (e && e.killed) return resolve({ code: -1, stdout: '', stderr: '', timedOut: true });
              if (e && typeof e.code === 'string') return resolve({ code: -1, stdout: '', stderr: '', timedOut: false, error: e.code });
              resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, stdout: stdout ?? '', stderr: stderr ?? '', timedOut: false });
            });
        } catch (e) {
          resolve({ code: -1, stdout: '', stderr: '', timedOut: false, error: (e as NodeJS.ErrnoException).code ?? 'spawn-failed' });
        }
      });
      if (out.timedOut) return { ok: false, reason: 'timeout' };
      if (out.error) return { ok: false, reason: out.error === 'ENOENT' ? `claude not found (${bin})` : out.error };
      const result = resultOf(out.stdout);
      if (out.code === 0 && result && result.is_error === false) return { ok: true };
      const text = typeof result?.result === 'string' && result.result.trim() ? result.result
        : out.stderr.trim() || `exit code ${out.code}`;
      return { ok: false, reason: clip(redact(text, [secret])) };
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  };
}

interface Row {
  id: string; label: string; kind: ClaudeAccountKind; secret_enc: string; status: 'active' | 'error'; limited_until: number | null;
  last_error: string | null; last_used_at: number | null; created_at: number; created_by: string;
}

/**
 * Whether a workspace's agent run could get an account now (server phase 4, Task 7, ruling P1): `none`, no account is
 * assigned (the run is admitted and the lease fails it clearly); `available`, at least one assigned account is active and
 * not limited, or every one is in error (decision 2073: the run fails clearly through the lease, nothing to wait for);
 * `{ limitedUntil }`, every assigned account is limited or in error, and the earliest reset among the limited ones.
 */
export type ClaudeAvailability = 'none' | 'available' | { limitedUntil: number };

const notFound = () => new CodedError(404, t().errors.notFound, 'not-found');
const invalid = () => new CodedError(400, t().platform.invalidRequest, 'invalid-request');

/**
 * The server's Claude accounts (server phase 4): created, renamed, given a new token, assigned and removed only by a
 * server admin from the browser; no environment variable or file makes one. The token is sealed under `SECRET_KEY` and
 * leaves the database only for the `claude` process (`secretOf`, the lease of Task 5). Each account has its own Claude
 * config folder, `<dataDir>/claude-accounts/<id>/` (0700). Audit entries name an account by label, never by value.
 */
export class ClaudeAccounts {
  private readonly now: () => number;
  private readonly verify: VerifyClaudeToken;
  /** Turns in flight per account (the lease of Task 5 counts them). */
  protected readonly inFlight = new Map<string, number>();
  /** Told when an account may have become usable or unusable (the queue gate looks again). */
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly store: PlatformDb,
    private readonly secretKey: Buffer,
    private readonly dataDir: string,
    private readonly opts: ClaudeAccountsOptions,
  ) {
    this.now = opts.now ?? Date.now;
    this.verify = opts.verify ?? defaultVerifyClaudeToken(opts.claudeCommand);
  }

  /** Every account, oldest first. */
  list(): ClaudeAccountView[] {
    const rows = this.store.db.prepare('SELECT * FROM claude_accounts ORDER BY created_at, id').all() as unknown as Row[];
    const links = this.store.db.prepare('SELECT account_id, workspace_id FROM workspace_claude_accounts ORDER BY workspace_id').all() as Array<{ account_id: string; workspace_id: string }>;
    const byAccount = new Map<string, string[]>();
    for (const l of links) byAccount.set(l.account_id, [...(byAccount.get(l.account_id) ?? []), l.workspace_id]);
    return rows.map((r) => this.toView(r, byAccount.get(r.id) ?? []));
  }

  get(id: string): ClaudeAccountView {
    return this.list().find((a) => a.id === id) ?? (() => { throw notFound(); })();
  }

  /** Verifies the token first (422 `claude-token-invalid` with the reason), then seals it and makes the account's folder. */
  async add(label: string, kind: ClaudeAccountKind, secret: string, actor: ClaudeAccountActor): Promise<ClaudeAccountView> {
    const name = cleanLabel(label);
    const value = cleanToken(secret);
    if (kind !== 'oauth-token' && kind !== 'api-key') throw invalid();
    await this.check(kind, value);
    const id = randomUUID();
    this.makeFolder(id);
    try {
      this.store.db.prepare(
        'INSERT INTO claude_accounts (id, label, kind, secret_enc, status, created_at, created_by) VALUES (?, ?, ?, ?, \'active\', ?, ?)',
      ).run(id, name, kind, seal(this.secretKey, value), this.now(), actor.userId);
    } catch (err) {
      rmSync(this.configDirOf(id), { recursive: true, force: true });
      throw err;
    }
    this.audit(actor, 'claude.account.added', name, { kind });
    return this.get(id);
  }

  /**
   * Renames the account and/or replaces its token. A new token is verified first (refused: the old one stays) and puts
   * the account back to `active` (no limit, no error).
   */
  async update(id: string, change: { label?: string; secret?: string }, actor: ClaudeAccountActor): Promise<ClaudeAccountView> {
    const row = this.row(id);
    const name = change.label === undefined ? undefined : cleanLabel(change.label);
    const value = change.secret === undefined ? undefined : cleanToken(change.secret);
    if (name === undefined && value === undefined) throw invalid();
    if (value !== undefined) await this.check(row.kind, value);
    const fields: string[] = [];
    this.store.db.exec('BEGIN');
    try {
      if (name !== undefined && name !== row.label) {
        this.store.db.prepare('UPDATE claude_accounts SET label = ? WHERE id = ?').run(name, id);
        fields.push('label');
      }
      if (value !== undefined) {
        this.store.db.prepare(
          "UPDATE claude_accounts SET secret_enc = ?, status = 'active', limited_until = NULL, last_error = NULL WHERE id = ?",
        ).run(seal(this.secretKey, value), id);
        fields.push('secret');
      }
      this.store.db.exec('COMMIT');
    } catch (err) {
      this.store.db.exec('ROLLBACK');
      throw err;
    }
    // A new token may be another identity: the old one's sessions and settings must not carry over to it.
    if (value !== undefined) this.emptyFolder(id);
    if (fields.length) this.audit(actor, 'claude.account.changed', name ?? row.label, { fields, ...(fields.includes('label') ? { from: row.label } : {}) });
    return this.get(id);
  }

  /** Removes the account (and so its place in every workspace) and its config folder. */
  remove(id: string, actor: ClaudeAccountActor): void {
    const row = this.row(id);
    this.store.db.prepare('DELETE FROM claude_accounts WHERE id = ?').run(id);
    rmSync(this.configDirOf(id), { recursive: true, force: true });
    this.inFlight.delete(id);
    this.audit(actor, 'claude.account.removed', row.label);
  }

  /** Replaces the workspace's accounts with `accountIds`, in that order of use. */
  assign(workspaceId: string, accountIds: string[], actor: ClaudeAccountActor): void {
    if (!this.store.db.prepare('SELECT 1 FROM workspaces WHERE id = ?').get(workspaceId)) throw notFound();
    if (new Set(accountIds).size !== accountIds.length) throw invalid();
    const labels = accountIds.map((a) => this.row(a).label);
    this.store.db.exec('BEGIN');
    try {
      this.store.db.prepare('DELETE FROM workspace_claude_accounts WHERE workspace_id = ?').run(workspaceId);
      const ins = this.store.db.prepare('INSERT INTO workspace_claude_accounts (workspace_id, account_id, position) VALUES (?, ?, ?)');
      accountIds.forEach((a, i) => ins.run(workspaceId, a, i));
      this.store.db.exec('COMMIT');
    } catch (err) {
      this.store.db.exec('ROLLBACK');
      throw err;
    }
    this.audit(actor, 'claude.account.assigned', null, { accounts: labels }, workspaceId);
  }

  /** The workspace's accounts in their order of use. */
  forWorkspace(workspaceId: string): WorkspaceClaudeAccount[] {
    const rows = this.store.db.prepare(
      `SELECT a.* FROM workspace_claude_accounts w JOIN claude_accounts a ON a.id = w.account_id
       WHERE w.workspace_id = ? ORDER BY w.position`,
    ).all(workspaceId) as unknown as Row[];
    return rows.map((r) => {
      const status = this.statusOf(r);
      return { id: r.id, label: r.label, status, limitedUntil: status === 'limited' ? r.limited_until : null };
    });
  }

  /** See `ClaudeAvailability`. */
  availability(workspaceId: string): ClaudeAvailability {
    const accounts = this.forWorkspace(workspaceId);
    if (accounts.length === 0) return 'none';
    if (accounts.some((a) => a.status === 'active')) return 'available';
    const limited = accounts.filter((a) => a.status === 'limited').map((a) => a.limitedUntil!);
    return limited.length === 0 ? 'available' : { limitedUntil: Math.min(...limited) };
  }

  /**
   * The start-up checks' view: as `availability`, but `error` when every assigned account is in error (a revoked token...).
   * The job gate keeps `available` for that case (a run is how an account comes back), while the checks name it.
   */
  health(workspaceId: string): ClaudeAvailability | 'error' {
    const accounts = this.forWorkspace(workspaceId);
    if (accounts.length > 0 && accounts.every((a) => a.status === 'error')) return 'error';
    return this.availability(workspaceId);
  }

  /** Calls `fn` after any change of an account or of an assignment; returns the unsubscribe. */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private changed(): void {
    for (const fn of [...this.listeners]) { try { fn(); } catch { /* a faulty listener must not stop the others */ } }
  }

  /** The account's token, for the `claude` process only (Task 5's lease). Never returned by a route nor logged. */
  secretOf(id: string): { kind: ClaudeAccountKind; secret: string } {
    const r = this.row(id);
    return { kind: r.kind, secret: unseal(this.secretKey, r.secret_enc) };
  }

  /** The account's own Claude config folder (`CLAUDE_CONFIG_DIR` of its runs). */
  configDirOf(id: string): string {
    return join(this.dataDir, 'claude-accounts', id);
  }

  /** The account reached its usage limit: `limited` while `until` is in the future. */
  markLimited(id: string, until: number): void {
    const r = this.row(id);
    this.store.db.prepare('UPDATE claude_accounts SET limited_until = ? WHERE id = ?').run(until, id);
    this.opts.audit.append({ actorType: 'system', actorLabel: 'system', action: 'claude.account.limited', target: r.label, details: { until } });
    this.opts.onChanged?.();
    this.changed();
  }

  /** A run failed on the account itself (a revoked token...): `error` until a new token or a good run. */
  markError(id: string, reason: string): void {
    const r = this.row(id);
    const text = clip(redact(reason, [unseal(this.secretKey, r.secret_enc)]));
    this.store.db.prepare("UPDATE claude_accounts SET status = 'error', last_error = ? WHERE id = ?").run(text, id);
    this.opts.onChanged?.();
    this.changed();
  }

  /** A run on the account went well: back to `active`, used now. */
  markOk(id: string): void {
    this.row(id);
    this.store.db.prepare(
      "UPDATE claude_accounts SET status = 'active', last_error = NULL, limited_until = NULL, last_used_at = ? WHERE id = ?",
    ).run(this.now(), id);
    this.changed();
  }

  /** A run used the account now (the rotation picks the least recently used first); its status is left alone. */
  markUsed(id: string): void {
    this.store.db.prepare('UPDATE claude_accounts SET last_used_at = ? WHERE id = ?').run(this.now(), id);
  }

  /** Turns in flight on the account (Task 5's leases count them, in memory). */
  runningOf(id: string): number {
    return this.inFlight.get(id) ?? 0;
  }

  /** A `claude` process started on the account (Task 5's lease). */
  runStarted(id: string): void {
    this.inFlight.set(id, this.runningOf(id) + 1);
  }

  /** A `claude` process of the account ended (or moved to another account). */
  runEnded(id: string): void {
    const n = this.runningOf(id) - 1;
    if (n > 0) this.inFlight.set(id, n);
    else this.inFlight.delete(id);
  }

  /**
   * The account's config folder, ready for a run: made when missing (0700, a restored database may name an account whose
   * folder this disk lacks), replaced when it is a link or not a folder (never followed). Returns its path.
   */
  prepareFolder(id: string): string {
    const parent = join(this.dataDir, 'claude-accounts');
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const folder = this.configDirOf(id);
    const st = (() => { try { return lstatSync(folder); } catch { return null; } })();
    if (st && !(st.isDirectory() && !st.isSymbolicLink())) rmSync(folder, { force: true, recursive: true });
    if (!st || !st.isDirectory() || st.isSymbolicLink()) mkdirSync(folder, { mode: 0o700 });
    chmodSync(folder, 0o700);
    return folder;
  }

  // ---- internals ----

  private statusOf(r: Row): ClaudeAccountView['status'] {
    if (r.status === 'error') return 'error';
    return r.limited_until !== null && r.limited_until > this.now() ? 'limited' : 'active';
  }

  private toView(r: Row, workspaceIds: string[]): ClaudeAccountView {
    const status = this.statusOf(r);
    return {
      id: r.id, label: r.label, kind: r.kind, status, limitedUntil: status === 'limited' ? r.limited_until : null,
      lastError: r.last_error, lastUsedAt: r.last_used_at, running: this.runningOf(r.id), workspaceIds,
    };
  }

  private row(id: string): Row {
    const r = this.store.db.prepare('SELECT * FROM claude_accounts WHERE id = ?').get(id) as unknown as Row | undefined;
    if (!r) throw notFound();
    return r;
  }

  private async check(kind: ClaudeAccountKind, secret: string): Promise<void> {
    const r = await this.verify(kind, secret);
    if (r.ok) return;
    const reason = r.reason === 'timeout' ? t().platform.claudeTokenTimeout : clip(redact(r.reason, [secret]));
    throw new CodedError(422, t().platform.claudeTokenInvalid({ reason }), 'claude-token-invalid');
  }

  private makeFolder(id: string): void {
    const parent = join(this.dataDir, 'claude-accounts');
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    chmodSync(parent, 0o700); // the umask may have narrowed it, an older folder may be wider
    const folder = this.configDirOf(id);
    mkdirSync(folder, { mode: 0o700 });
    chmodSync(folder, 0o700);
  }

  /** Removes everything inside the account's folder (links are removed, never followed); the folder itself stays. */
  private emptyFolder(id: string): void {
    const folder = this.prepareFolder(id);
    for (const name of readdirSync(folder)) rmSync(join(folder, name), { recursive: true, force: true });
  }

  private audit(actor: ClaudeAccountActor, action: string, target: string | null, details?: Record<string, unknown>, workspaceId?: string): void {
    this.opts.audit.append({
      ...auditActorOf(actor), action, target,
      workspaceId: workspaceId ?? null, ...(details ? { details } : {}),
    });
    this.opts.onChanged?.();
    this.changed();
  }
}

function cleanLabel(label: string): string {
  const v = typeof label === 'string' ? label.trim() : '';
  if (!v || v.length > 100 || /[\x00-\x1f\x7f]/.test(v)) throw invalid();
  return v;
}

function cleanToken(secret: string): string {
  const v = typeof secret === 'string' ? secret.trim() : '';
  if (!v || v.length > 4096 || /[\x00-\x20\x7f]/.test(v)) throw invalid();
  return v;
}
