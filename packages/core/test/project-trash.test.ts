// @vitest-environment node
/** The projects' Cestino: a deleted project's record, its rows re-keyed to the record, restore and permanent delete. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cp as realCp, rename as realRename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Git } from '../src/git.ts';
import { t } from '../src/i18n.ts';
import { IntegrityStore } from '../src/project-integrity.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { ProjectTrash } from '../src/platform/project-trash.ts';
import type { TrashOps } from '../src/platform/server-trash.ts';
import { StorageService, StorageUnavailableError } from '../src/platform/storage/storage-service.ts';
import { MemoryObjectStore } from './helpers/memory-object-store.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

const TABLES = ['review_links', 'creative_locks', 'agent_runs', 'workspace_usage'] as const;
/** The tables re-keyed to the record (the locks are released instead). */
const KEYED = ['review_links', 'agent_runs', 'workspace_usage'] as const;
const DAY = 86_400_000;

let dir: string;
let p: PlatformDb;
let ws: string;
let git: Git;
let calls: string[];
let forgetFails: Error | null;
let clock: Date;

function fakeStorage() {
  return {
    forgetProject: async (w: string, s: string) => { calls.push(`forget ${w === ws ? 'ws' : w}/${s}`); if (forgetFails) throw forgetFails; },
    rememberProject: (w: string, s: string) => { calls.push(`remember ${w === ws ? 'ws' : w}/${s}`); },
    releaseProject: (w: string, s: string) => { calls.push(`release ${w === ws ? 'ws' : w}/${s}`); },
    scheduleBackup: () => { calls.push('backup'); },
  };
}

const projectsDir = () => join(dir, 'workspaces', ws, 'projects');

async function makeProject(slug: string, name: string, archived = true): Promise<string> {
  const pd = join(projectsDir(), slug);
  mkdirSync(pd, { recursive: true });
  await git.init(pd);
  const at = '2026-12-01T10:00:00.000Z';
  writeFileSync(join(pd, 'project.json'), JSON.stringify({
    schemaVersion: 1, name, description: '', createdAt: at, updatedAt: at, linkedCodebases: [], ...(archived ? { archivedAt: at } : {}),
  }, null, 2));
  writeFileSync(join(pd, 'notes.txt'), 'hello');
  await git.commitAll(pd, 'init');
  return pd;
}

/** One row of each of the four tables for `(ws, slug)`, plus a review round and note under the link. */
function addRows(slug: string): void {
  const db = p.db;
  db.prepare(`INSERT INTO review_links (id, workspace_id, project, scope, token_hash, token_sealed, status, locale, created_by, created_at)
    VALUES (?, ?, ?, 'promo', ?, 'sealed', 'open', 'it', 'u1', 1)`).run(`link-${slug}`, ws, slug, `hash-${slug}`);
  db.prepare(`INSERT INTO review_rounds (id, workspace_id, link_id, number, creative, version, files_json, changelog, published_by, published_at)
    VALUES (?, ?, ?, 1, 'promo', 1, '[]', '', 'u1', 1)`).run(`round-${slug}`, ws, `link-${slug}`);
  db.prepare(`INSERT INTO review_notes (id, workspace_id, round_id, file, text, author, client_hash, created_at, updated_at)
    VALUES (?, ?, ?, 'f', 'hi', 'Client', 'h', 1, 1)`).run(`note-${slug}`, ws, `round-${slug}`);
  db.prepare(`INSERT INTO creative_locks (workspace_id, project, scope, holder_id, since, last_seen_at, last_active_at)
    VALUES (?, ?, 'promo', 'u1', 1, 1, 1)`).run(ws, slug);
  db.prepare(`INSERT INTO agent_runs (id, job_id, workspace_id, project, kind, started_at) VALUES (?, 'j', ?, ?, 'turn', 1)`).run(`run-${slug}`, ws, slug);
  db.prepare(`INSERT INTO workspace_usage (workspace_id, month, provider, cost_usd, kind, project, at) VALUES (?, '2026-12', 'claude', 1.5, 'turn', ?, 1)`).run(ws, slug);
}

const count = (table: string, project: string) =>
  (p.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ? AND project = ?`).get(ws, project) as { n: number }).n;
const linkStatus = (id: string) => (p.db.prepare('SELECT status FROM review_links WHERE id = ?').get(id) as { status: string } | undefined)?.status;
const folderOf = (id: string) => (p.db.prepare('SELECT folder FROM project_trash WHERE id = ?').get(id) as { folder: string }).folder;
const records = () => (p.db.prepare('SELECT COUNT(*) AS n FROM project_trash').get() as { n: number }).n;

function trashOf(storage: ConstructorParameters<typeof ProjectTrash>[0]['storage'] = fakeStorage(), ops?: TrashOps, integrity?: IntegrityStore) {
  return new ProjectTrash({ db: p, dataDir: dir, storage, git, now: () => clock, ops, ...(integrity ? { integrity } : {}) });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-project-trash-'));
  p = openPlatformDb(dir);
  ws = new Workspaces(p, dir).create('Acme', 'u-admin').id;
  git = new Git();
  calls = [];
  forgetFails = null;
  clock = new Date('2026-12-16T10:00:00Z');
});
afterEach(() => { p.close(); rmSync(dir, { recursive: true, force: true }); });

describe('ProjectTrash', () => {
  it('remove moves the folder, records it, re-keys three tables and releases the locks', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    addRows('acme');
    const trash = trashOf();
    const id = await trash.remove(ws, 'acme', 'Acme Promo', pd, 'Ada');
    expect(existsSync(pd)).toBe(false);
    expect(calls).toEqual(['forget ws/acme', 'release ws/acme', 'backup']);
    const row = p.db.prepare('SELECT * FROM project_trash WHERE id = ?').get(id) as { folder: string; slug: string; size_bytes: number; deleted_by: string };
    expect(row.slug).toBe('acme');
    expect(row.deleted_by).toBe('Ada');
    expect(row.size_bytes).toBeGreaterThan(0);
    expect(row.folder.startsWith(join(dir, 'trash', ws, '2026-12-16-'))).toBe(true);
    expect(readFileSync(join(row.folder, 'acme', 'notes.txt'), 'utf8')).toBe('hello');
    for (const table of KEYED) expect(count(table, `~trash:${id}`)).toBe(1);
    expect(count('creative_locks', `~trash:${id}`)).toBe(0);
    expect(linkStatus('link-acme')).toBe('disabled');
    const [listed] = trash.list();
    expect(listed).toMatchObject({ id, workspaceId: ws, workspaceName: 'Acme', slug: 'acme', name: 'Acme Promo', deletedBy: 'Ada', deletedAt: clock.getTime() });
    expect(listed!.expiresAt).toBe(Date.UTC(2026, 11, 16) + 31 * DAY);
  });

  it('new project with the same slug inherits nothing', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    addRows('acme');
    await trashOf().remove(ws, 'acme', 'Acme Promo', pd, null);
    for (const table of TABLES) expect(count(table, 'acme')).toBe(0);
  });

  it('the bucket failing leaves the folder in place and no record', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    addRows('acme');
    forgetFails = new StorageUnavailableError('storage-held');
    await expect(trashOf().remove(ws, 'acme', 'Acme Promo', pd, null)).rejects.toBe(forgetFails);
    expect(existsSync(join(pd, 'notes.txt'))).toBe(true);
    expect(records()).toBe(0);
    expect(existsSync(join(dir, 'trash'))).toBe(false);
    for (const table of TABLES) expect(count(table, 'acme')).toBe(1);
    expect(linkStatus('link-acme')).toBe('open');
  });

  it('the move failing marks the unit dirty and leaves no record', async () => {
    addRows('acme');
    // No folder at that path: the rename fails.
    const missing = join(projectsDir(), 'acme');
    await expect(trashOf().remove(ws, 'acme', 'Acme Promo', missing, null)).rejects.toThrow();
    expect(calls).toEqual(['forget ws/acme', 'remember ws/acme']);
    expect(records()).toBe(0);
    for (const table of TABLES) expect(count(table, 'acme')).toBe(1);
    expect(linkStatus('link-acme')).toBe('open');
  });

  it('restore brings it back under its slug, un-archived, links still disabled', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    addRows('acme');
    const trash = trashOf();
    const id = await trash.remove(ws, 'acme', 'Acme Promo', pd, null);
    const folder = (p.db.prepare('SELECT folder FROM project_trash WHERE id = ?').get(id) as { folder: string }).folder;
    calls = [];
    expect(await trash.restore(id)).toEqual({ ws, slug: 'acme' });
    expect(readFileSync(join(pd, 'notes.txt'), 'utf8')).toBe('hello');
    const meta = JSON.parse(readFileSync(join(pd, 'project.json'), 'utf8')) as { name: string; archivedAt?: string };
    expect(meta.name).toBe('Acme Promo');
    expect(meta.archivedAt).toBeUndefined();
    expect(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: pd, encoding: 'utf8' }).trim()).toBe(t().jobs.projectRestoredCommit({ name: 'Acme Promo' }));
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: pd, encoding: 'utf8' })).toBe('');
    for (const table of KEYED) expect(count(table, 'acme')).toBe(1);
    expect(count('creative_locks', 'acme')).toBe(0);
    expect(linkStatus('link-acme')).toBe('disabled');
    expect(records()).toBe(0);
    expect(existsSync(folder)).toBe(false);
    expect(calls).toEqual(['remember ws/acme', 'backup']);
  });

  it('restore when the slug is taken uses slug-2 and re-keys the rows to it', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    addRows('acme');
    const trash = trashOf();
    const id = await trash.remove(ws, 'acme', 'Acme Promo', pd, null);
    await makeProject('acme', 'New Acme', false);
    expect(await trash.restore(id)).toEqual({ ws, slug: 'acme-2' });
    const meta = JSON.parse(readFileSync(join(projectsDir(), 'acme-2', 'project.json'), 'utf8')) as { name: string };
    expect(meta.name).toBe('Acme Promo');
    expect((JSON.parse(readFileSync(join(projectsDir(), 'acme', 'project.json'), 'utf8')) as { name: string }).name).toBe('New Acme');
    for (const table of KEYED) { expect(count(table, 'acme-2')).toBe(1); expect(count(table, 'acme')).toBe(0); }
    expect(count('creative_locks', 'acme-2')).toBe(0);
    expect(calls.slice(-2)).toEqual(['remember ws/acme-2', 'backup']);
  });

  it('restore of an unknown record is 404', async () => {
    await expect(trashOf().restore('nope')).rejects.toMatchObject({ status: 404 });
  });

  it('restore of a deleted workspace is 409 workspace-gone', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    const trash = trashOf();
    const id = await trash.remove(ws, 'acme', 'Acme Promo', pd, null);
    rmSync(join(dir, 'workspaces', ws), { recursive: true, force: true });
    await expect(trash.restore(id)).rejects.toMatchObject({ status: 409, platformCode: 'workspace-gone' });
    expect(records()).toBe(1);
  });

  it('purge needs the exact name', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    const trash = trashOf();
    const id = await trash.remove(ws, 'acme', 'Acme Promo', pd, null);
    await expect(trash.purge(id, 'acme promo')).rejects.toMatchObject({ status: 400, platformCode: 'name-mismatch' });
    expect(records()).toBe(1);
    await expect(trash.purge('nope', 'Acme Promo')).rejects.toMatchObject({ status: 404 });
  });

  it('purge removes folder, record and links but keeps agent_runs and usage', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    addRows('acme');
    const trash = trashOf();
    const id = await trash.remove(ws, 'acme', 'Acme Promo', pd, null);
    const folder = (p.db.prepare('SELECT folder FROM project_trash WHERE id = ?').get(id) as { folder: string }).folder;
    calls = [];
    await trash.purge(id, 'Acme Promo');
    expect(calls).toEqual(['backup']);
    expect(existsSync(folder)).toBe(false);
    expect(records()).toBe(0);
    const key = `~trash:${id}`;
    expect(count('review_links', key)).toBe(0);
    expect(count('agent_runs', key)).toBe(1);
    expect(count('workspace_usage', key)).toBe(1);
    // The link's rounds and notes go with it.
    expect((p.db.prepare('SELECT COUNT(*) AS n FROM review_rounds').get() as { n: number }).n).toBe(0);
    expect((p.db.prepare('SELECT COUNT(*) AS n FROM review_notes').get() as { n: number }).n).toBe(0);
  });

  it('purgeExpired removes only records 30+ whole days old', async () => {
    const trash = trashOf();
    clock = new Date('2026-11-15T23:59:00Z');
    const old = await trash.remove(ws, 'old', 'Old', await makeProject('old', 'Old'), null);
    clock = new Date('2026-11-16T00:01:00Z');
    const kept = await trash.remove(ws, 'kept', 'Kept', await makeProject('kept', 'Kept'), null);
    // 2026-12-16: 31 days after the 15th (expired), 30 after the 16th (kept through that day).
    clock = new Date('2026-12-16T23:00:00Z');
    expect(await trash.purgeExpired()).toBe(1);
    expect(trash.list().map((r) => r.id)).toEqual([kept]);
    expect(trash.list().some((r) => r.id === old)).toBe(false);
    expect(readdirSync(join(dir, 'trash', ws))).toHaveLength(1);
  });

  it('a failing record transaction puts the folder back and mirrors the project again', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    addRows('acme');
    p.db.exec('DROP TABLE project_trash');
    await expect(trashOf().remove(ws, 'acme', 'Acme Promo', pd, null)).rejects.toThrow();
    expect(readFileSync(join(pd, 'notes.txt'), 'utf8')).toBe('hello');
    expect(calls).toEqual(['forget ws/acme', 'remember ws/acme']);
    expect(readdirSync(join(dir, 'trash', ws))).toEqual([]);
    for (const table of TABLES) expect(count(table, 'acme')).toBe(1);
    expect(linkStatus('link-acme')).toBe('open');
  });

  it('a restore failing after the move puts the folder back in the trash and keeps the record', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    addRows('acme');
    const trash = trashOf();
    const id = await trash.remove(ws, 'acme', 'Acme Promo', pd, null);
    writeFileSync(join(folderOf(id), 'acme', 'project.json'), '{ not json');
    calls = [];
    await expect(trash.restore(id)).rejects.toThrow();
    expect(existsSync(pd)).toBe(false);
    expect(readFileSync(join(folderOf(id), 'acme', 'notes.txt'), 'utf8')).toBe('hello');
    for (const table of KEYED) expect(count(table, `~trash:${id}`)).toBe(1);
    expect(calls).toEqual([]);
  });

  it('two concurrent restores of one record: one succeeds, the other is 409, the project is intact', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    const trash = trashOf();
    const id = await trash.remove(ws, 'acme', 'Acme Promo', pd, null);
    const [a, b] = await Promise.allSettled([trash.restore(id), trash.restore(id)]);
    expect(a).toEqual({ status: 'fulfilled', value: { ws, slug: 'acme' } });
    expect(b.status).toBe('rejected');
    expect((b as PromiseRejectedResult).reason).toMatchObject({ status: 409, platformCode: 'trash-busy' });
    expect(readFileSync(join(pd, 'notes.txt'), 'utf8')).toBe('hello');
    expect(records()).toBe(0);
    // A purge racing a restore of the same record is refused the same way.
    const id2 = await trash.remove(ws, 'acme', 'Acme Promo', pd, null);
    const [r, q] = await Promise.allSettled([trash.restore(id2), trash.purge(id2, 'Acme Promo')]);
    expect(r.status).toBe('fulfilled');
    expect((q as PromiseRejectedResult).reason).toMatchObject({ status: 409, platformCode: 'trash-busy' });
    expect(readFileSync(join(pd, 'notes.txt'), 'utf8')).toBe('hello');
  });

  it('a restore whose destination appears meanwhile never deletes it', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    const id = await trashOf().remove(ws, 'acme', 'Acme Promo', pd, null);
    // Someone writes into the destination between the claim and the move: the rename is refused.
    const intruding: TrashOps = {
      rename: (async (from: string, to: string) => { writeFileSync(join(String(to), 'theirs.txt'), 'keep me'); await realRename(from, to); }) as typeof realRename,
      cp: realCp,
    };
    await expect(trashOf(fakeStorage(), intruding).restore(id)).rejects.toThrow();
    expect(readFileSync(join(pd, 'theirs.txt'), 'utf8')).toBe('keep me');
    expect(readFileSync(join(folderOf(id), 'acme', 'notes.txt'), 'utf8')).toBe('hello');
    expect(records()).toBe(1);
  });

  it('a failed cross-device copy on restore removes only its own partial copy', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    const id = await trashOf().remove(ws, 'acme', 'Acme Promo', pd, null);
    const exdev: TrashOps = {
      rename: (async () => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); }) as unknown as typeof realRename,
      cp: (async (from: string, to: string, o: object) => { await realCp(from, to, o); throw new Error('disk full'); }) as unknown as typeof realCp,
    };
    await expect(trashOf(fakeStorage(), exdev).restore(id)).rejects.toThrow('disk full');
    expect(existsSync(pd)).toBe(false);
    expect(readFileSync(join(folderOf(id), 'acme', 'notes.txt'), 'utf8')).toBe('hello');
  });

  it('a cross-device restore copies onto the claimed slug', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    const id = await trashOf().remove(ws, 'acme', 'Acme Promo', pd, null);
    const exdev: TrashOps = {
      rename: (async () => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); }) as unknown as typeof realRename,
      cp: realCp,
    };
    expect(await trashOf(fakeStorage(), exdev).restore(id)).toEqual({ ws, slug: 'acme' });
    expect(readFileSync(join(pd, 'notes.txt'), 'utf8')).toBe('hello');
    expect(records()).toBe(0);
  });

  it('a snapshot of the project in flight does not deadlock the delete under the project\'s git lock', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    const storage = new StorageService({ store: new MemoryObjectStore(), dataDir: dir, git, log: () => {}, debounceMs: 1, scanIntervalMs: 3_600_000 });
    try {
      // A snapshot asked for (after a commit): it holds the unit, and takes the project's git lock only later.
      const snapshot = storage.syncUnitNow(pd);
      const removing = trashOf(storage).remove(ws, 'acme', 'Acme Promo', pd, null, (fn) => git.exclusive(pd, fn));
      const outcome = await Promise.race([removing.then(() => 'done'), new Promise((r) => setTimeout(() => r('hung'), 5_000))]);
      expect(outcome).toBe('done');
      await snapshot;
      expect(existsSync(pd)).toBe(false);
      expect(records()).toBe(1);
    } finally {
      storage.close();
      await storage.idle();
    }
  });

  it('the check under the lock failing leaves the folder in place and mirrors the project again', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    const busy = new Error('busy');
    await expect(trashOf().remove(ws, 'acme', 'Acme Promo', pd, null, () => Promise.reject(busy))).rejects.toBe(busy);
    expect(calls).toEqual(['forget ws/acme', 'remember ws/acme']);
    expect(readFileSync(join(pd, 'notes.txt'), 'utf8')).toBe('hello');
    expect(records()).toBe(0);
  });

  it('a new project with the same slug inherits no integrity record (quarantine or last good)', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    const integrity = new IntegrityStore(join(dir, 'config'));
    await integrity.setLastGood(pd, { '.studio/permissions.json': 'f:abc' });
    await integrity.quarantine(pd, 'between-runs', ['.studio/permissions.json'], { '.studio/permissions.json': 'f:abc' });
    expect(readdirSync(join(dir, 'config', 'integrity'))).toHaveLength(1);
    expect(await integrity.isQuarantined(pd)).toBe(true);
    await trashOf(fakeStorage(), undefined, integrity).remove(ws, 'acme', 'Acme Promo', pd, null);
    expect(readdirSync(join(dir, 'config', 'integrity'))).toEqual([]);
    await makeProject('acme', 'New Acme', false);
    expect(await integrity.isQuarantined(pd)).toBe(false);
    expect(await integrity.lastGood(pd)).toBeNull();
    // A fresh store (after a restart) reads nothing either.
    expect(await new IntegrityStore(join(dir, 'config')).lastGood(pd)).toBeNull();
  });

  it('a delete that fails keeps the integrity record', async () => {
    const pd = await makeProject('acme', 'Acme Promo');
    const integrity = new IntegrityStore(join(dir, 'config'));
    await integrity.quarantine(pd, 'between-runs', ['.studio/permissions.json'], {});
    p.db.exec('DROP TABLE project_trash');
    await expect(trashOf(fakeStorage(), undefined, integrity).remove(ws, 'acme', 'Acme Promo', pd, null)).rejects.toThrow();
    expect(await integrity.isQuarantined(pd)).toBe(true);
  });
});
