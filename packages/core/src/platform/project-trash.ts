import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, rmdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { projectFileSchema } from '@motion-studio/shared';
import type { Git } from '../git.ts';
import { t } from '../i18n.ts';
import { writeJsonFileAtomic } from '../json-file.ts';
import type { IntegrityStore } from '../project-integrity.ts';
import { SLUG_RE } from '../workspace-store.ts';
import { sizeOf } from './codebases.ts';
import type { PlatformDb } from './db.ts';
import { PlatformError } from './guards.ts';
import { moveFolder, serverTrashMove, TRASH_OPS, trashExpiresAt, type TrashOps } from './server-trash.ts';
import type { StorageService } from './storage/storage-service.ts';

/** A deleted project in the Cestino, as the superadmin sees it. */
export interface TrashedProject {
  id: string;
  workspaceId: string;
  workspaceName: string | null;
  slug: string;
  name: string;
  deletedBy: string | null;
  deletedAt: number;
  expiresAt: number;
  sizeBytes: number | null;
}

interface RecordRow {
  id: string; workspace_id: string; slug: string; name: string; folder: string; size_bytes: number | null;
  deleted_by: string | null; deleted_at: number; workspace_name?: string | null;
}

/**
 * The tables whose rows a deleted project keeps (column `project`), keyed `~trash:<record id>` meanwhile. Its creative
 * locks are released instead (deleted): `CreativeLocks` keeps no state outside the table.
 */
const KEYED_TABLES = ['review_links', 'agent_runs', 'workspace_usage'] as const;
const toTrashed = (r: RecordRow): TrashedProject => ({
  id: r.id, workspaceId: r.workspace_id, workspaceName: r.workspace_name ?? null, slug: r.slug, name: r.name,
  deletedBy: r.deleted_by, deletedAt: r.deleted_at, expiresAt: trashExpiresAt(r.deleted_at), sizeBytes: r.size_bytes,
});
/** Never a valid slug (`SLUG_RE`), so no project ever sees these rows. */
const trashKey = (id: string) => `~trash:${id}`;

export interface ProjectTrashDeps {
  db: PlatformDb;
  dataDir: string;
  /** The bucket mirror; null: storage off. */
  storage: (Pick<StorageService, 'forgetProject' | 'rememberProject' | 'releaseProject'> & Partial<Pick<StorageService, 'scheduleBackup'>>) | null;
  /** The integrity records (keyed by the project's folder): a deleted project's goes, so a new one of the same slug starts clean. */
  integrity?: Pick<IntegrityStore, 'forget'>;
  git: Git;
  now?: () => Date;
  /** The folder moves (tests). */
  ops?: TrashOps;
}

/**
 * The projects' Cestino (server only): a deleted project's folder moves to the server trash with a record of the
 * deletion; its database rows are re-keyed to the record (`~trash:<id>`) so a new project with the same slug inherits
 * nothing; its creative locks are released. The superadmin restores it (under its slug, else the first free `<slug>-<n>`) or deletes it for good; a record
 * expires by the whole-day rule of `purgeTrash`.
 */
export class ProjectTrash {
  private readonly now: () => Date;
  /** Records with a restore or a purge running: a second one of the same record is refused (409 `trash-busy`). */
  private readonly busy = new Set<string>();

  constructor(private readonly deps: ProjectTrashDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private get db() { return this.deps.db.db; }

  /**
   * Deletes project `slug` of workspace `ws` (its folder `projectDir`) and returns the record's id. The bucket first,
   * outside `underLock`: a snapshot of the project that is running is awaited there, and it needs the project's git lock
   * to end. If forgetting it fails, nothing has moved and this throws. Then, under `underLock` (the project's git lock,
   * where the caller checks again that nothing runs on it), the folder moves and the record is written. If anything after
   * the bucket fails, the project is mirrored again and this throws; no record is left either way. Once moved, the
   * project's integrity record goes too (a new project with the same slug starts with none), and a database backup is
   * asked for soon.
   */
  async remove(ws: string, slug: string, name: string, projectDir: string, deletedBy: string | null,
    underLock: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn()): Promise<string> {
    const storage = this.deps.storage;
    await storage?.forgetProject(ws, slug);
    let id: string;
    try {
      id = await underLock(() => this.moveToTrash(ws, slug, name, projectDir, deletedBy));
    } catch (err) {
      storage?.rememberProject(ws, slug);
      throw err;
    }
    storage?.releaseProject(ws, slug);
    storage?.scheduleBackup?.();
    return id;
  }

  /** `remove`'s move and record: on a failure after the move, the folder goes back where it was. */
  private async moveToTrash(ws: string, slug: string, name: string, projectDir: string, deletedBy: string | null): Promise<string> {
    const size = await sizeOf(projectDir).catch(() => null);
    const folder = await serverTrashMove(this.deps.dataDir, ws, projectDir, this.now);
    const id = randomUUID();
    try {
      this.inTransaction(() => {
        this.db.prepare(
          'INSERT INTO project_trash (id, workspace_id, slug, name, folder, size_bytes, deleted_by, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(id, ws, slug, name, folder, size, deletedBy, this.now().getTime());
        this.db.prepare('DELETE FROM creative_locks WHERE workspace_id = ? AND project = ?').run(ws, slug);
        this.rekey(ws, slug, trashKey(id));
        this.db.prepare("UPDATE review_links SET status = 'disabled' WHERE workspace_id = ? AND project = ?").run(ws, trashKey(id));
      });
    } catch (err) {
      // No record: the folder goes back where it was.
      await moveFolder(join(folder, basename(projectDir)), projectDir).then(() => rm(folder, { recursive: true, force: true }))
        .catch((e: Error) => console.error(`Motion Studio: the deleted project ${slug} stays in ${folder}, with no record (the trash purge removes it in 30 days): ${e.message}`));
      throw err;
    }
    await this.deps.integrity?.forget(projectDir)
      .catch((e: Error) => console.error(`Motion Studio: the integrity record of the deleted project ${slug} was not removed: ${e.message}`));
    return id;
  }

  /** Every deleted project, newest first. */
  list(): TrashedProject[] {
    const rows = this.db.prepare(
      `SELECT t.*, w.name AS workspace_name FROM project_trash t LEFT JOIN workspaces w ON w.id = t.workspace_id
       ORDER BY t.deleted_at DESC, t.id`,
    ).all() as unknown as RecordRow[];
    return rows.map(toTrashed);
  }

  /** One deleted project, or null when there is no such record. */
  get(id: string): TrashedProject | null {
    const row = this.db.prepare(
      'SELECT t.*, w.name AS workspace_name FROM project_trash t LEFT JOIN workspaces w ON w.id = t.workspace_id WHERE t.id = ?',
    ).get(id) as RecordRow | undefined;
    return row ? toTrashed(row) : null;
  }

  /**
   * Puts the project back into its workspace, under its slug or the first free `<slug>-<n>`, un-archived (committed), its
   * rows re-attached (review links stay disabled). 404: no such record; 409 `workspace-gone`: its workspace is no more.
   */
  async restore(id: string): Promise<{ ws: string; slug: string }> {
    return this.exclusive(id, async () => {
      const rec = this.record(id);
      const ws = rec.workspace_id;
      const wsDir = join(this.deps.dataDir, 'workspaces', ws);
      if (!this.db.prepare('SELECT 1 FROM workspaces WHERE id = ?').get(ws) || !existsSync(wsDir)) {
        throw new PlatformError(409, 'workspace-gone', t().platform.trashWorkspaceGone);
      }
      const projectsDir = join(wsDir, 'projects');
      await mkdir(projectsDir, { recursive: true });
      const slug = await this.claimSlug(ws, projectsDir, rec.slug);
      const from = join(rec.folder, rec.slug);
      const to = join(projectsDir, slug);
      const ops = this.deps.ops ?? TRASH_OPS;
      let copying = false;
      const copy = async (...args: Parameters<TrashOps['cp']>) => {
        // A copy refuses an existing destination: the claimed folder goes first, only while still empty.
        await rmdir(to);
        copying = true;
        return ops.cp(...args);
      };
      try {
        // Onto the empty folder claimed above: a rename fails if anything was put in it meanwhile.
        await moveFolder(from, to, { rename: ops.rename, cp: copy as TrashOps['cp'] });
      } catch (err) {
        // A failed copy (EXDEV) left this restore's own partial copy, unless the destination was someone else's before
        // it started (`ERR_FS_CP_EEXIST`); otherwise only the claimed folder is removed, while still empty: never what
        // someone else put there.
        if (copying && (err as NodeJS.ErrnoException).code !== 'ERR_FS_CP_EEXIST') await rm(to, { recursive: true, force: true }).catch(() => {});
        else await rmdir(to).catch(() => {});
        throw err;
      }
      try {
        await this.unarchive(to, rec.name);
        this.inTransaction(() => {
          this.rekey(ws, trashKey(id), slug);
          this.db.prepare('DELETE FROM project_trash WHERE id = ?').run(id);
        });
      } catch (err) {
        // Still in the Cestino: the folder goes back to the trash (after a copy, the trash copy is still there).
        if (existsSync(from)) await rm(to, { recursive: true, force: true }).catch(() => {});
        else await moveFolder(to, from, this.deps.ops).catch((e: Error) => console.error(`Motion Studio: the restored project ${slug} could not go back to the trash: ${e.message}`));
        throw err;
      }
      await rm(rec.folder, { recursive: true, force: true });
      this.deps.storage?.rememberProject(ws, slug);
      this.deps.storage?.scheduleBackup?.();
      return { ws, slug };
    });
  }

  /** Deletes the project for good. 400 `name-mismatch` unless `name` is the project's name exactly; 404: no such record. */
  async purge(id: string, name: string): Promise<void> {
    const rec = this.record(id);
    if (name !== rec.name) throw new PlatformError(400, 'name-mismatch', t().platform.trashNameMismatch);
    await this.exclusive(id, () => this.purgeRecord(this.record(id)));
  }

  /** Deletes for good every record past its expiry; returns how many. */
  async purgeExpired(): Promise<number> {
    const now = this.now().getTime();
    let purged = 0;
    for (const r of this.db.prepare('SELECT * FROM project_trash').all() as unknown as RecordRow[]) {
      // Gone or busy meanwhile (a restore or a purge took it while earlier ones were purged): left alone.
      if (trashExpiresAt(r.deleted_at) > now || this.busy.has(r.id) || !this.db.prepare('SELECT 1 FROM project_trash WHERE id = ?').get(r.id)) continue;
      try { await this.exclusive(r.id, () => this.purgeRecord(this.record(r.id))); purged++; } catch (err) { console.error(`Motion Studio: deleted project ${r.slug} was not purged: ${(err as Error).message}`); }
    }
    return purged;
  }

  /**
   * The folder (with the review copies under its creatives' `outputs/review/`) and the review links (their rounds, notes,
   * replies and views cascade) go; agent runs and usage stay, as cost history, under the record's key.
   */
  private async purgeRecord(rec: RecordRow): Promise<void> {
    // The rows first: a folder left behind by a failed removal has no record and goes with the trash purge.
    const key = trashKey(rec.id);
    this.inTransaction(() => {
      this.db.prepare('DELETE FROM review_links WHERE workspace_id = ? AND project = ?').run(rec.workspace_id, key);
      this.db.prepare('DELETE FROM project_trash WHERE id = ?').run(rec.id);
    });
    this.deps.storage?.scheduleBackup?.();
    await rm(rec.folder, { recursive: true, force: true });
  }

  /** Runs `fn` as the only restore or purge of record `id`; one already running: 409 `trash-busy`. */
  private async exclusive<T>(id: string, fn: () => Promise<T>): Promise<T> {
    if (this.busy.has(id)) throw new PlatformError(409, 'trash-busy', t().platform.trashBusy);
    this.busy.add(id);
    try { return await fn(); } finally { this.busy.delete(id); }
  }

  private record(id: string): RecordRow {
    const rec = this.db.prepare('SELECT * FROM project_trash WHERE id = ?').get(id) as RecordRow | undefined;
    if (!rec) throw new PlatformError(404, 'not-found', t().platform.trashRecordNotFound);
    return rec;
  }

  /**
   * Claims `slug`, else the first `<slug>-<n>` (n from 2), by creating its folder (an existing folder is never taken) and
   * returns it. A slug with review link rows is skipped, so re-keying cannot clash with them.
   */
  private async claimSlug(ws: string, projectsDir: string, slug: string): Promise<string> {
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? '' : `-${n}`;
      const candidate = `${slug.slice(0, 63 - suffix.length)}${suffix}`;
      if (!SLUG_RE.test(candidate)) continue;
      if (this.db.prepare('SELECT 1 FROM review_links WHERE workspace_id = ? AND project = ?').get(ws, candidate)) continue;
      try {
        await mkdir(join(projectsDir, candidate));
        return candidate;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
  }

  /** Clears `archivedAt` in project.json and commits it (nothing to commit when it was not archived). */
  private async unarchive(dir: string, name: string): Promise<void> {
    const file = join(dir, 'project.json');
    const project = projectFileSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    if (project.archivedAt === undefined) return;
    delete project.archivedAt;
    await writeJsonFileAtomic(file, project);
    await this.deps.git.commitAll(dir, t().jobs.projectRestoredCommit({ name }));
  }

  private rekey(ws: string, from: string, to: string): void {
    for (const table of KEYED_TABLES) {
      this.db.prepare(`UPDATE ${table} SET project = ? WHERE workspace_id = ? AND project = ?`).run(to, ws, from);
    }
  }

  private inTransaction(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}
