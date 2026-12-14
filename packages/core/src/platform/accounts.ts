import { randomUUID } from 'node:crypto';
import { emailSchema, type SessionView, type User, type UserView, type WorkspaceRole } from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { WorkspaceError } from '../workspace-store.ts';
import type { PlatformDb } from './db.ts';
import { hashPassword, newTotpSecret, otpauthUri, randomToken, seal, sha256, unseal, verifyPassword, verifyTotp } from './crypto.ts';

const DAY = 86_400_000;
const SESSION_TTL = 30 * DAY;
const SLIDE_AFTER = 3_600_000;
const LOCK_WINDOW = 15 * 60_000;
const MAX_FAILURES = 5;
const MIN_PASSWORD = 10;

export type AccountErrorCode =
  | 'invite-invalid' | 'password-weak' | 'locked' | 'bad-credentials' | 'disabled'
  | 'bad-totp' | 'totp-not-pending' | 'totp-already-enabled' | 'user-not-found' | 'email-invalid';

const STATUS: Record<AccountErrorCode, 400 | 401 | 403 | 404 | 409 | 423> = {
  'invite-invalid': 400,
  'password-weak': 400,
  locked: 423,
  'bad-credentials': 401,
  disabled: 403,
  'bad-totp': 401,
  'totp-not-pending': 400,
  'totp-already-enabled': 409,
  'user-not-found': 404,
  'email-invalid': 400,
};

function message(code: AccountErrorCode): string {
  const m = t().platform;
  switch (code) {
    case 'invite-invalid': return m.inviteInvalid;
    case 'password-weak': return m.passwordWeak;
    case 'locked': return m.locked;
    case 'bad-credentials': return m.badCredentials;
    case 'disabled': return m.disabled;
    case 'bad-totp': return m.badTotp;
    case 'totp-not-pending': return m.totpNotPending;
    case 'totp-already-enabled': return m.totpAlreadyEnabled;
    case 'user-not-found': return m.userNotFound;
    case 'email-invalid': return m.emailInvalid;
  }
}

export class AccountError extends WorkspaceError {
  constructor(public readonly accountCode: AccountErrorCode) {
    super(STATUS[accountCode], message(accountCode));
    this.name = 'AccountError';
  }
}

export interface UserRow {
  id: string; email: string; name: string; password_hash: string;
  totp_secret_enc: string | null; totp_pending_enc: string | null; totp_last_step: number | null;
  is_admin: number; disabled: number;
}

interface InviteRow {
  token_hash: string; email: string; is_admin: number; workspace_id: string | null; role: string | null;
  expires_at: number; accepted_at: number | null;
}

export const toUser = (r: UserRow): User => ({
  id: r.id, email: r.email, name: r.name, isAdmin: r.is_admin === 1, disabled: r.disabled === 1, totpEnabled: r.totp_secret_enc !== null,
});

/** A workspace role's rank in SQL (viewer < member < admin), for keeping the higher of two roles. */
const ROLE_RANK_SQL = (col: string) => `(CASE ${col} WHEN 'admin' THEN 3 WHEN 'member' THEN 2 ELSE 1 END)`;

export class Accounts {
  private dummyHash: Promise<string> | null = null;

  /** `onMembershipChanged`: after an accepted invite (an account or a membership added; see `Workspaces`' `onChanged`). */
  constructor(
    private readonly store: PlatformDb, private readonly key: Buffer, private readonly now: () => number = Date.now,
    private readonly onMembershipChanged?: () => void,
  ) {}

  private get db() { return this.store.db; }

  private userRow(id: string): UserRow {
    const r = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
    if (!r) throw new AccountError('user-not-found');
    return r;
  }

  // ---- invites ----

  createInvite(input: {
    email: string; isAdmin?: boolean; workspaceId?: string; role?: WorkspaceRole; createdBy: string | null; ttlDays?: number;
  }): { token: string; inviteId: string } {
    const email = emailSchema.safeParse(input.email);
    if (!email.success) throw new AccountError('email-invalid');
    const token = randomToken();
    const hash = sha256(token);
    const at = this.now();
    this.db.prepare(
      `INSERT INTO invites (token_hash, email, is_admin, workspace_id, role, created_by, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      hash, email.data.toLowerCase(), input.isAdmin ? 1 : 0, input.workspaceId ?? null,
      input.workspaceId ? (input.role ?? 'member') : null, input.createdBy ?? 'system', at, at + (input.ttlDays ?? 7) * DAY,
    );
    return { token, inviteId: hash };
  }

  private liveInvite(token: string): InviteRow {
    const inv = this.db.prepare('SELECT * FROM invites WHERE token_hash = ?').get(sha256(token)) as InviteRow | undefined;
    if (!inv || inv.accepted_at !== null || inv.expires_at <= this.now()) throw new AccountError('invite-invalid');
    return inv;
  }

  /** What an invite link shows before it is accepted; null when invalid, used or expired. */
  inviteInfo(token: string): { email: string; workspaceId: string | null } | null {
    let inv: InviteRow;
    try { inv = this.liveInvite(token); } catch { return null; }
    return { email: inv.email, workspaceId: inv.workspace_id };
  }

  /** `created`: false when the email already had an account (decided inside the transaction): only the membership was added. */
  async acceptInvite(token: string, input: { name: string; password: string }): Promise<{ user: User; created: boolean }> {
    this.liveInvite(token);
    if (input.password.length < MIN_PASSWORD) throw new AccountError('password-weak');
    const hash = await hashPassword(input.password);
    const at = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const inv = this.liveInvite(token); // re-check inside the transaction: two concurrent accepts
      let row = this.db.prepare('SELECT * FROM users WHERE email = ?').get(inv.email) as UserRow | undefined;
      const created = !row;
      if (!row) {
        const id = randomUUID();
        this.db.prepare(
          `INSERT INTO users (id, email, name, password_hash, is_admin, disabled, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)`,
        ).run(id, inv.email, input.name.trim(), hash, inv.is_admin, at);
        row = this.userRow(id);
      }
      if (inv.workspace_id) {
        // An invite never downgrades a membership the account already has (it keeps the higher role): accepting a viewer
        // invite to one's own email must not take the last admin away from a workspace.
        this.db.prepare(
          `INSERT INTO workspace_members (workspace_id, user_id, role, added_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = CASE
             WHEN ${ROLE_RANK_SQL('excluded.role')} > ${ROLE_RANK_SQL('workspace_members.role')} THEN excluded.role
             ELSE workspace_members.role END`,
        ).run(inv.workspace_id, row.id, inv.role ?? 'member', at);
      }
      this.db.prepare('UPDATE invites SET accepted_at = ? WHERE token_hash = ?').run(at, inv.token_hash);
      this.db.exec('COMMIT');
      try { this.onMembershipChanged?.(); } catch { /* the listener's failure is its own */ }
      return { user: toUser(row), created };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * The first admin's invite (`ADMIN_EMAIL` at start): created only while the server has no admin and no live admin invite
   * for that email is pending (so each start does not mint and print another link). The email is checked every time.
   * `reissue` (`ADMIN_INVITE_REISSUE=1`, the recovery for a lost link): the pending admin invites for that email are
   * revoked (expired now) and a new one is minted; still only while no admin exists.
   */
  /** True while the server has no admin and no live admin invite: only `ADMIN_EMAIL` can then make the first admin. */
  needsFirstAdmin(): boolean {
    if (this.db.prepare('SELECT 1 AS x FROM users WHERE is_admin = 1 LIMIT 1').get()) return false;
    return !this.db.prepare('SELECT 1 AS x FROM invites WHERE is_admin = 1 AND accepted_at IS NULL AND expires_at > ? LIMIT 1')
      .get(this.now());
  }

  bootstrapAdmin(email: string, opts: { reissue?: boolean } = {}): { token: string } | null {
    const addr = emailSchema.safeParse(email);
    if (!addr.success) throw new AccountError('email-invalid');
    const admin = this.db.prepare('SELECT 1 AS x FROM users WHERE is_admin = 1 LIMIT 1').get();
    if (admin) return null;
    const at = this.now();
    const lower = addr.data.toLowerCase();
    if (opts.reissue) {
      this.db.prepare('UPDATE invites SET expires_at = ? WHERE is_admin = 1 AND email = ? AND accepted_at IS NULL AND expires_at > ?')
        .run(at, lower, at);
    }
    const pending = this.db.prepare(
      'SELECT 1 AS x FROM invites WHERE is_admin = 1 AND email = ? AND accepted_at IS NULL AND expires_at > ? LIMIT 1',
    ).get(lower, at);
    if (pending) return null;
    const { token } = this.createInvite({ email, isAdmin: true, createdBy: null });
    return { token };
  }

  // ---- passwords and lockout ----

  async checkPassword(email: string, password: string): Promise<User> {
    const addr = email.trim().toLowerCase();
    // Count check and reservation of the attempt in one synchronous block: parallel logins cannot all pass the check.
    if (this.isLocked('password', addr)) throw new AccountError('locked');
    this.db.prepare(`INSERT INTO login_attempts (kind, email, at) VALUES ('password', ?, ?)`).run(addr, this.now());
    const row = this.db.prepare('SELECT * FROM users WHERE email = ?').get(addr) as UserRow | undefined;
    // Same work for an unknown email, so the timing does not tell whether it exists.
    const ok = await verifyPassword(password, row ? row.password_hash : await this.dummy());
    if (!row || !ok) throw new AccountError('bad-credentials');
    this.db.prepare(`DELETE FROM login_attempts WHERE kind = 'password' AND email = ?`).run(addr);
    if (row.disabled === 1) throw new AccountError('disabled');
    return toUser(row);
  }

  /** Locked for 15 minutes from the failure that made five within one window. */
  private isLocked(kind: 'password' | 'totp', key: string): boolean {
    const rows = this.db.prepare('SELECT at FROM login_attempts WHERE kind = ? AND email = ? ORDER BY at DESC LIMIT ?')
      .all(kind, key, MAX_FAILURES) as { at: number }[];
    if (rows.length < MAX_FAILURES) return false;
    return rows[0]!.at + LOCK_WINDOW > this.now() && rows[0]!.at - rows[MAX_FAILURES - 1]!.at < LOCK_WINDOW;
  }

  private dummy(): Promise<string> {
    this.dummyHash ??= hashPassword(randomToken());
    return this.dummyHash;
  }

  /** Re-authentication of a signed-in user (e.g. before enabling 2FA): 401 `bad-credentials` when the password is wrong. */
  async checkUserPassword(userId: string, password: string): Promise<void> {
    const row = this.userRow(userId);
    if (!(await verifyPassword(password, row.password_hash))) throw new AccountError('bad-credentials');
  }

  /** `keepSessionId`: the raw id of the caller's own session, which survives the change. */
  async setPassword(userId: string, current: string, next: string, keepSessionId?: string): Promise<void> {
    const row = this.userRow(userId);
    if (!(await verifyPassword(current, row.password_hash))) throw new AccountError('bad-credentials');
    if (next.length < MIN_PASSWORD) throw new AccountError('password-weak');
    const hash = await hashPassword(next);
    this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, userId);
    if (keepSessionId) this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND id_hash <> ?').run(userId, sha256(keepSessionId));
    else this.endAllSessions(userId);
  }

  setName(userId: string, name: string): void {
    this.userRow(userId);
    this.db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name.trim(), userId);
  }

  setDisabled(userId: string, disabled: boolean): void {
    this.userRow(userId);
    this.db.prepare('UPDATE users SET disabled = ? WHERE id = ?').run(disabled ? 1 : 0, userId);
    if (disabled) this.endAllSessions(userId);
  }

  /** An administrator's change of a user: `disabled` and `isAdmin` applied together in one transaction, or not at all. */
  updateUser(userId: string, change: { disabled?: boolean; isAdmin?: boolean }): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (change.disabled !== undefined) this.setDisabled(userId, change.disabled);
      if (change.isAdmin !== undefined) this.setAdmin(userId, change.isAdmin);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  setAdmin(userId: string, isAdmin: boolean): void {
    this.userRow(userId);
    this.db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(isAdmin ? 1 : 0, userId);
  }

  listUsers(): UserView[] {
    return (this.db.prepare('SELECT * FROM users ORDER BY created_at, email').all() as unknown as UserRow[]).map(toUser);
  }

  // ---- sessions ----

  createSession(userId: string, meta: { ip: string; userAgent: string; totpVerified: boolean }): string {
    const raw = randomToken();
    const at = this.now();
    this.db.prepare(
      `INSERT INTO sessions (id_hash, user_id, created_at, expires_at, last_seen_at, ip, user_agent, totp_verified)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(sha256(raw), userId, at, at + SESSION_TTL, at, meta.ip, meta.userAgent, meta.totpVerified ? 1 : 0);
    return raw;
  }

  session(rawId: string): SessionView | null {
    const hash = sha256(rawId);
    const s = this.db.prepare('SELECT * FROM sessions WHERE id_hash = ?').get(hash) as
      { user_id: string; expires_at: number; last_seen_at: number; totp_verified: number } | undefined;
    if (!s) return null;
    const at = this.now();
    if (s.expires_at <= at) {
      this.db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(hash);
      return null;
    }
    const u = this.db.prepare('SELECT * FROM users WHERE id = ?').get(s.user_id) as UserRow | undefined;
    if (!u || u.disabled === 1) return null;
    let expiresAt = s.expires_at;
    if (at - s.last_seen_at > SLIDE_AFTER) {
      expiresAt = at + SESSION_TTL;
      this.db.prepare('UPDATE sessions SET expires_at = ?, last_seen_at = ? WHERE id_hash = ?').run(expiresAt, at, hash);
    }
    return { userId: u.id, user: toUser(u), totpVerified: s.totp_verified === 1, expiresAt };
  }

  markTotpVerified(rawId: string): void {
    this.db.prepare('UPDATE sessions SET totp_verified = 1 WHERE id_hash = ?').run(sha256(rawId));
  }

  endSession(rawId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(sha256(rawId));
  }

  endAllSessions(userId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }

  // ---- TOTP ----

  beginTotp(userId: string): { secret: string; uri: string } {
    const row = this.userRow(userId);
    if (row.totp_secret_enc) throw new AccountError('totp-already-enabled');
    const secret = newTotpSecret();
    this.db.prepare('UPDATE users SET totp_pending_enc = ? WHERE id = ?').run(seal(this.key, secret), userId);
    return { secret, uri: otpauthUri(secret, row.email, 'Motion Studio') };
  }

  confirmTotp(userId: string, code: string): void {
    const row = this.userRow(userId);
    if (row.totp_secret_enc) throw new AccountError('totp-already-enabled');
    if (!row.totp_pending_enc) throw new AccountError('totp-not-pending');
    const secret = unseal(this.key, row.totp_pending_enc);
    const step = this.attemptTotp(userId, () => verifyTotp(secret, code, this.now(), null));
    this.db.prepare('UPDATE users SET totp_secret_enc = ?, totp_pending_enc = NULL, totp_last_step = ? WHERE id = ?')
      .run(row.totp_pending_enc, step, userId);
  }

  async disableTotp(userId: string, password: string, code: string): Promise<void> {
    const row = this.userRow(userId);
    if (!(await verifyPassword(password, row.password_hash))) throw new AccountError('bad-credentials');
    this.checkTotp(userId, code);
    this.resetTotp(userId);
  }

  /** True when the code is right and newer than the last accepted one; the step is then spent. */
  verifyUserTotp(userId: string, code: string): boolean {
    try {
      this.checkTotp(userId, code);
      return true;
    } catch (err) {
      if (err instanceof AccountError && err.accountCode === 'bad-totp') return false;
      throw err;
    }
  }

  /**
   * Checks a code of the user's active TOTP, counting failures like the password lockout: 401 `bad-totp`, and 423 `locked`
   * from the fifth failure within 15 minutes until 15 minutes after the last one. Success spends the step.
   */
  checkTotp(userId: string, code: string): void {
    const row = this.userRow(userId);
    if (!row.totp_secret_enc) throw new AccountError('bad-totp');
    const secret = unseal(this.key, row.totp_secret_enc);
    const step = this.attemptTotp(userId, () => verifyTotp(secret, code, this.now(), row.totp_last_step));
    this.db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, userId);
  }

  /** TOTP failures: `login_attempts` rows of kind `totp`, keyed by user id (a namespace no login email reaches). */
  private attemptTotp(userId: string, verify: () => number | null): number {
    if (this.isLocked('totp', userId)) throw new AccountError('locked');
    const step = verify();
    if (step === null) {
      this.db.prepare(`INSERT INTO login_attempts (kind, email, at) VALUES ('totp', ?, ?)`).run(userId, this.now());
      throw new AccountError(this.isLocked('totp', userId) ? 'locked' : 'bad-totp');
    }
    this.db.prepare(`DELETE FROM login_attempts WHERE kind = 'totp' AND email = ?`).run(userId);
    return step;
  }

  /** Admin: turns the second factor off without a code (lost device). */
  resetTotp(userId: string): void {
    this.userRow(userId);
    this.db.prepare('UPDATE users SET totp_secret_enc = NULL, totp_pending_enc = NULL, totp_last_step = NULL WHERE id = ?').run(userId);
  }
}
