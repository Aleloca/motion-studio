import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { MemberView, User, WorkspaceRole, WorkspaceView } from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { WorkspaceError } from '../workspace-store.ts';
import { AccountError } from './accounts.ts';
import type { PlatformDb } from './db.ts';

export type WorkspaceAccessErrorCode = 'last-admin' | 'workspace-not-found';

export class WorkspaceAccessError extends WorkspaceError {
  constructor(public readonly accessCode: WorkspaceAccessErrorCode) {
    super(accessCode === 'last-admin' ? 409 : 404, accessCode === 'last-admin' ? t().platform.lastAdmin : t().platform.workspaceNotFound);
    this.name = 'WorkspaceAccessError';
  }
}

interface WorkspaceRow { id: string; name: string; created_at: number; created_by: string }
const toView = (r: WorkspaceRow): WorkspaceView => ({ id: r.id, name: r.name, createdAt: r.created_at, createdBy: r.created_by });

export class Workspaces {
  /**
   * `onChanged` runs after a workspace is created and after a membership is set or removed (server phase 3: the platform
   * asks for a database backup soon, decisions log 2065). A throwing listener never fails the change.
   */
  constructor(
    private readonly store: PlatformDb, private readonly dataDir: string, private readonly now: () => number = Date.now,
    private readonly onChanged?: () => void,
  ) {}

  private changed(): void {
    try { this.onChanged?.(); } catch { /* the listener's failure is its own */ }
  }

  private get db() { return this.store.db; }

  folderOf(id: string): string {
    return join(this.dataDir, 'workspaces', id);
  }

  create(name: string, createdBy: string): WorkspaceView {
    const id = randomUUID();
    this.db.prepare('INSERT INTO workspaces (id, name, created_at, created_by) VALUES (?, ?, ?, ?)').run(id, name.trim(), this.now(), createdBy);
    mkdirSync(this.folderOf(id), { recursive: true });
    this.changed();
    return this.get(id);
  }

  rename(id: string, name: string): WorkspaceView {
    this.get(id);
    this.db.prepare('UPDATE workspaces SET name = ? WHERE id = ?').run(name.trim(), id);
    return this.get(id);
  }

  get(id: string): WorkspaceView {
    const r = this.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as WorkspaceRow | undefined;
    if (!r) throw new WorkspaceAccessError('workspace-not-found');
    return toView(r);
  }

  list(): WorkspaceView[] {
    return (this.db.prepare('SELECT * FROM workspaces ORDER BY created_at, rowid').all() as unknown as WorkspaceRow[]).map(toView);
  }

  listFor(user: User): Array<WorkspaceView & { role: WorkspaceRole | 'server-admin' }> {
    const roles = new Map(
      (this.db.prepare('SELECT workspace_id, role FROM workspace_members WHERE user_id = ?').all(user.id) as unknown as Array<{ workspace_id: string; role: WorkspaceRole }>)
        .map((r) => [r.workspace_id, r.role] as const),
    );
    const out: Array<WorkspaceView & { role: WorkspaceRole | 'server-admin' }> = [];
    for (const w of this.list()) {
      const role = roles.get(w.id) ?? (user.isAdmin ? 'server-admin' : null);
      if (role) out.push({ ...w, role });
    }
    return out;
  }

  members(id: string): MemberView[] {
    this.get(id);
    const rows = this.db.prepare(
      `SELECT m.user_id, u.email, u.name, m.role, m.added_at FROM workspace_members m JOIN users u ON u.id = m.user_id
       WHERE m.workspace_id = ? ORDER BY m.added_at, u.email`,
    ).all(id) as unknown as Array<{ user_id: string; email: string; name: string; role: WorkspaceRole; added_at: number }>;
    return rows.map((r) => ({ userId: r.user_id, email: r.email, name: r.name, role: r.role, addedAt: r.added_at }));
  }

  roleOf(user: User, id: string): WorkspaceRole | 'server-admin' | null {
    const r = this.db.prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?').get(id, user.id) as { role: WorkspaceRole } | undefined;
    if (r) return r.role;
    return user.isAdmin ? 'server-admin' : null;
  }

  /** Refuses to leave a workspace with no administrator, unless a server admin does it. */
  private guardLastAdmin(id: string, userId: string, nextRole: WorkspaceRole | null, actor: { isServerAdmin: boolean }): void {
    if (actor.isServerAdmin || nextRole === 'admin') return;
    const cur = this.db.prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?').get(id, userId) as { role: string } | undefined;
    if (cur?.role !== 'admin') return;
    const n = (this.db.prepare(`SELECT COUNT(*) AS n FROM workspace_members WHERE workspace_id = ? AND role = 'admin'`).get(id) as { n: number }).n;
    if (n <= 1) throw new WorkspaceAccessError('last-admin');
  }

  setMember(id: string, userId: string, role: WorkspaceRole, actor: { isServerAdmin: boolean }): void {
    this.get(id);
    if (!this.db.prepare('SELECT 1 AS x FROM users WHERE id = ?').get(userId)) throw new AccountError('user-not-found');
    this.guardLastAdmin(id, userId, role, actor);
    this.db.prepare(
      `INSERT INTO workspace_members (workspace_id, user_id, role, added_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = excluded.role`,
    ).run(id, userId, role, this.now());
    this.changed();
  }

  removeMember(id: string, userId: string, actor: { isServerAdmin: boolean }): void {
    this.get(id);
    this.guardLastAdmin(id, userId, null, actor);
    this.db.prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?').run(id, userId);
    this.changed();
  }
}
