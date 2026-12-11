// @vitest-environment node
/**
 * Server phase 3, Task 4: the platform database in the bucket. A marker (`server.json`) ties the bucket to this server's
 * SECRET_KEY; the database is backed up sealed (hourly, on close), pruned (newest 48 plus one per UTC day for 30 days),
 * and restored from the bucket when the disk has none. Blobs no manifest names are deleted once a week old.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Git } from '../src/git.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { sealBytes } from '../src/platform/crypto.ts';
import { openPlatformDb } from '../src/platform/db.ts';
import { startPlatformServer, type PlatformServerOptions } from '../src/platform/main.ts';
import { gcBlobs } from '../src/platform/storage/blob-gc.ts';
import {
  DbBackups, ensureBucketMarker, LATEST_KEY, MARKER_KEY, restoreDbIfMissing, StorageMarkerError,
} from '../src/platform/storage/db-backups.ts';
import { projectExclude, snapshotUnit, type MirrorUnit } from '../src/platform/storage/folder-mirror.ts';
import type { ObjectStore } from '../src/platform/storage/object-store.ts';
import { StorageService } from '../src/platform/storage/storage-service.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { MemoryObjectStore } from './helpers/memory-object-store.ts';

vi.setConfig({ testTimeout: 60_000 });

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let root: string;
let keyHex: string;
let key: Buffer;
let bucket: MemoryObjectStore;
let logs: string[];
let running: Array<{ close(): Promise<void> }>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ms-db-backups-'));
  keyHex = randomBytes(32).toString('hex');
  key = Buffer.from(keyHex, 'hex');
  bucket = new MemoryObjectStore();
  logs = [];
  running = [];
});
afterEach(async () => {
  vi.useRealTimers();
  for (const s of running) await s.close().catch(() => {});
  rmSync(root, { recursive: true, force: true });
});

async function start(dataDir: string, extra: Partial<PlatformServerOptions> = {}) {
  const s = await startPlatformServer({
    dataDir, secretKey: keyHex, port: 0, host: '127.0.0.1', insecureCookies: true,
    claudeCommand: [process.execPath, FAKE], systemLocales: [], log: (line) => logs.push(line), objectStore: bucket,
    ...extra,
  });
  running.push(s);
  return s;
}

async function login(url: string, email: string) {
  const res = await fetch(`${url}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: PW }),
  });
  expect(res.status).toBe(200);
  return String(res.headers.get('set-cookie')).split(';')[0]!;
}

/** A store whose every call throws: proves a path never touches the bucket. */
const untouchable: ObjectStore = {
  put: () => { throw new Error('touched'); },
  get: () => { throw new Error('touched'); },
  getToFile: () => { throw new Error('touched'); },
  head: () => { throw new Error('touched'); },
  list: () => { throw new Error('touched'); },
  delete: () => { throw new Error('touched'); },
};

describe('restore from an empty disk', () => {
  it('empty disk restores the database: the user signs in on a new data dir and the workspace (and its project) list', async () => {
    const dirA = join(root, 'a');
    const a = await start(dirA);
    const store = openPlatformDb(dirA);
    let wsId: string;
    try {
      const acc = new Accounts(store, key);
      const { token } = acc.createInvite({ email: 'boss@example.test', isAdmin: true, createdBy: null });
      const { user } = await acc.acceptInvite(token, { name: 'Boss', password: PW });
      wsId = new Workspaces(store, dirA).create('Studio A', user.id).id;
    } finally { store.close(); }
    const cookieA = await login(a.url, 'boss@example.test');
    const res = await fetch(`${a.url}/api/w/${wsId}/projects`, {
      method: 'POST', headers: { cookie: cookieA, 'content-type': 'application/json', origin: a.url }, body: JSON.stringify({ name: 'Acme' }),
    });
    expect(res.status, await res.text()).toBeLessThan(300);
    await a.close();
    expect(bucket.keys()).toContain(MARKER_KEY);
    expect(bucket.keys()).toContain(LATEST_KEY);

    const dirB = join(root, 'b');
    logs = [];
    const b = await start(dirB);
    expect(logs.some((l) => /restored from the bucket/i.test(l) && /database/i.test(l))).toBe(true);
    const cookieB = await login(b.url, 'boss@example.test');
    const me = (await (await fetch(`${b.url}/api/auth/me`, { headers: { cookie: cookieB } })).json()) as { workspaces: Array<{ id: string; name: string }> };
    expect(me.workspaces.map((w) => w.id)).toEqual([wsId]);
    const list = await fetch(`${b.url}/api/w/${wsId}/projects`, { headers: { cookie: cookieB } });
    expect(((await list.json()) as Array<{ slug: string }>).map((p) => p.slug)).toEqual(['acme']);
  });

  it('a different SECRET_KEY on the new disk: the start is refused with StorageMarkerError and nothing is written to the bucket', async () => {
    const a = await start(join(root, 'a'));
    await a.close();
    const before = bucket.keys();
    const putsBefore = bucket.puts;
    const other = randomBytes(32).toString('hex');
    await expect(start(join(root, 'b'), { secretKey: other })).rejects.toBeInstanceOf(StorageMarkerError);
    await expect(start(join(root, 'c'), { secretKey: other })).rejects.toThrow(/another server|SECRET_KEY/);
    expect(bucket.keys()).toEqual(before);
    expect(bucket.puts).toBe(putsBefore);
    expect(existsSync(join(root, 'b', 'platform.sqlite'))).toBe(false);
  });

  it('a fresh bucket: the marker is created, the restore finds nothing (fresh), and the server starts', async () => {
    expect(await ensureBucketMarker(bucket, key)).toBe('created');
    expect(await ensureBucketMarker(bucket, key)).toBe('ok');
    const marker = JSON.parse(bucket.keys().includes(MARKER_KEY) ? (await bucket.get(MARKER_KEY))!.toString('utf8') : '{}') as Record<string, unknown>;
    expect(marker.schema).toBe('motion-studio/server@1');
    expect(JSON.stringify(marker)).not.toContain('motion-studio-bucket');
    expect(await restoreDbIfMissing(bucket, join(root, 'x'), key)).toBe('fresh');

    const fresh = new MemoryObjectStore();
    bucket = fresh;
    const s = await start(join(root, 'y'));
    expect((await fetch(`${s.url}/api/auth/me`)).status).toBe(401);
    expect(fresh.keys()).toContain(MARKER_KEY);
  });

  it('a marker sealed under another key throws StorageMarkerError without writing', async () => {
    await ensureBucketMarker(bucket, randomBytes(32));
    const puts = bucket.puts;
    await expect(ensureBucketMarker(bucket, key)).rejects.toBeInstanceOf(StorageMarkerError);
    expect(bucket.puts).toBe(puts);
  });

  it('a local database present: present, with no call to the bucket', async () => {
    const dir = join(root, 'p');
    openPlatformDb(dir).close();
    expect(await restoreDbIfMissing(untouchable, dir, key)).toBe('present');
  });

  it('a backup that fails the integrity check leaves no platform.sqlite behind and fails with a clear message', async () => {
    const bad = sealBytes(key, Buffer.concat([Buffer.from('SQLite format 3\0'), randomBytes(4096)]));
    await bucket.put('backups/db/20261201T000000Z.sqlite.sealed', bad);
    await bucket.put(LATEST_KEY, Buffer.from(JSON.stringify({ schema: 'motion-studio/db-backup@1', key: 'backups/db/20261201T000000Z.sqlite.sealed', at: 0, size: bad.length })));
    const dir = join(root, 'r');
    await expect(restoreDbIfMissing(bucket, dir, key)).rejects.toThrow(/restore.*database|database.*restore/i);
    expect(existsSync(join(dir, 'platform.sqlite'))).toBe(false);
    expect(readdirSync(dir).filter((f) => f.startsWith('platform.sqlite'))).toEqual([]);
  });
});

describe('fix round 1: a bucket outage at start, and a backup at start', () => {
  it('a start with storage takes a database backup right away: latest.json names a backup that is in the bucket', async () => {
    const s = await start(join(root, 'h'));
    await vi.waitFor(async () => {
      const latest = await bucket.get(LATEST_KEY);
      expect(latest).not.toBeNull();
      const named = (JSON.parse(latest!.toString('utf8')) as { key: string }).key;
      expect(named).toMatch(/^backups\/db\/\d{8}T\d{6}Z\.sqlite\.sealed$/);
      expect(bucket.keys()).toContain(named);
    }, { timeout: 5_000, interval: 10 });
    await vi.waitFor(() => expect(s.storageStatus().lastBackup).not.toBeNull(), { timeout: 5_000, interval: 10 });
  });

  it('bucket down with a local database: the server starts, writes nothing to the bucket, shows the error; once the bucket is back the marker is verified, units sync and a backup is taken', async () => {
    const dir = join(root, 'o');
    // A previous life: marker, database, a workspace with a project, all in the bucket.
    const first = await start(dir);
    const store = openPlatformDb(dir);
    let wsId: string;
    try {
      const acc = new Accounts(store, key);
      const { token } = acc.createInvite({ email: 'boss@example.test', isAdmin: true, createdBy: null });
      const { user } = await acc.acceptInvite(token, { name: 'Boss', password: PW });
      wsId = new Workspaces(store, dir).create('Studio', user.id).id;
    } finally { store.close(); }
    const newProject = async (url: string, name: string) => {
      const cookie = await login(url, 'boss@example.test');
      const res = await fetch(`${url}/api/w/${wsId}/projects`, {
        method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: url }, body: JSON.stringify({ name }),
      });
      expect(res.status, await res.text()).toBeLessThan(300);
    };
    await newProject(first.url, 'Acme');
    await first.close();
    const putsBefore = bucket.puts;
    const latestAt = async () => (JSON.parse((await bucket.get(LATEST_KEY))!.toString('utf8')) as { at: number }).at;
    const atBefore = await latestAt();

    bucket.failWith('unreachable');
    const s = await start(dir, { storageRetryBaseMs: 30 });
    await newProject(s.url, 'Beta');
    await new Promise((r) => setTimeout(r, 200));
    expect(bucket.puts).toBe(putsBefore);
    const st = s.storageStatus();
    expect(st.lastError).toMatch(/unreachable/);
    expect(st.failing).toBeGreaterThan(0);
    expect(logs.some((l) => /bucket.*(unreachable|could not)/i.test(l))).toBe(true);

    bucket.failWith(null);
    await vi.waitFor(async () => {
      expect(bucket.keys()).toContain(`workspaces/${wsId}/projects/beta/manifest.json`);
      expect(await latestAt()).toBeGreaterThan(atBefore);
      expect(s.storageStatus()).toMatchObject({ lastError: null, failing: 0, backupError: null });
    }, { timeout: 10_000, interval: 20 });
  });

  it('bucket down and no local database: the start is refused (it cannot know whether the bucket holds a backup)', async () => {
    bucket.failWith('unreachable');
    await expect(start(join(root, 'n'))).rejects.toThrow(/unreachable/);
    expect(existsSync(join(root, 'n', 'platform.sqlite'))).toBe(false);
  });

  it('a held service writes nothing: no snapshot, no clean-up, no backup on close, until the marker verifies', async () => {
    const dir = join(root, 'held');
    const db = openPlatformDb(dir);
    const svc = new StorageService({ store: bucket, dataDir: dir, git: new Git(), log: () => {}, scanIntervalMs: 3_600_000, debounceMs: 10 });
    try {
      const b = new DbBackups(bucket, db, key, Date.now, { logError: () => {} });
      svc.attachBackups(b);
      let verified = 0;
      let ok = false;
      svc.holdUntilVerified(async () => { if (!ok) throw new Error('injected: unreachable'); }, new Error('injected: unreachable'), () => { verified += 1; }, 20);
      const ws = randomUUID();
      await mkdir(join(dir, 'workspaces', ws), { recursive: true });
      await writeFile(join(dir, 'workspaces', ws, 'a.txt'), 'a');
      svc.markDirty(join(dir, 'workspaces', ws));
      await svc.syncWorkspace(ws);
      expect(await svc.gcAll(0)).toBe(0);
      await svc.backupOnClose();
      await new Promise((r) => setTimeout(r, 100));
      expect(bucket.puts).toBe(0);
      expect(svc.status()).toMatchObject({ pending: 1, lastError: expect.stringMatching(/unreachable/) as unknown });
      ok = true;
      await vi.waitFor(() => {
        expect(verified).toBe(1);
        expect(bucket.keys()).toContain(`workspaces/${ws}/root/manifest.json`);
        expect(svc.status()).toMatchObject({ pending: 0, lastError: null, failing: 0 });
      }, { timeout: 5_000, interval: 10 });
    } finally { svc.close(); db.close(); }
  });
});

describe('DbBackups', () => {
  it('a backup object is stored sealed: its raw bytes do not contain "SQLite format 3"; latest.json names it', async () => {
    const dir = join(root, 'd');
    const db = openPlatformDb(dir);
    try {
      const b = new DbBackups(bucket, db, key, () => Date.UTC(2026, 11, 10, 15, 30, 0));
      const r = await b.backupNow();
      expect(r.key).toBe('backups/db/20261210T153000Z.sqlite.sealed');
      const raw = (await bucket.get(r.key))!;
      expect(raw.length).toBe(r.size);
      expect(raw.includes(Buffer.from('SQLite format 3'))).toBe(false);
      expect(JSON.parse((await bucket.get(LATEST_KEY))!.toString('utf8'))).toMatchObject({ key: r.key, at: r.at, size: r.size });
      expect(b.lastBackup).toEqual({ at: r.at, size: r.size });
      // No plaintext copy left beside the database.
      expect(readdirSync(dir).filter((f) => f.includes('backup'))).toEqual([]);
    } finally { db.close(); }
  });

  it('Task 6: a backup leaves no new entry in the data folder\'s root; its plaintext copy is written under <dataDir>/tmp', async () => {
    const dir = join(root, 'iso');
    const db = openPlatformDb(dir);
    try {
      const before = readdirSync(dir).sort();
      const seen: string[] = [];
      const real = db.db.prepare.bind(db.db);
      // Records where VACUUM INTO writes the plaintext copy (the file itself is removed once sealed).
      (db.db as { prepare: typeof db.db.prepare }).prepare = ((sql: string) => {
        const st = real(sql);
        if (!sql.startsWith('VACUUM INTO')) return st;
        return { run: (target: string) => { seen.push(target); return st.run(target); } } as unknown as ReturnType<typeof real>;
      }) as typeof db.db.prepare;
      await new DbBackups(bucket, db, key).backupNow();
      expect(seen).toHaveLength(1);
      expect(dirname(seen[0]!)).toBe(join(realpathSync(dir), 'tmp'));
      // Only `tmp/` itself is new (the platform makes it at start), and nothing is left in it.
      expect(readdirSync(dir).sort()).toEqual([...new Set([...before, 'tmp'])].sort());
      expect(readdirSync(join(dir, 'tmp'))).toEqual([]);
    } finally { db.close(); }
  });

  it('a failing bucket: backupNow rejects and backupError holds the reason; the next success clears it', async () => {
    const db = openPlatformDb(join(root, 'f'));
    try {
      const b = new DbBackups(bucket, db, key, Date.now, { logError: () => {} });
      bucket.failWith('unreachable');
      await expect(b.backupNow()).rejects.toThrow();
      expect(b.backupError).toMatch(/unreachable/);
      bucket.failWith(null);
      await b.backupNow();
      expect(b.backupError).toBeNull();
    } finally { db.close(); }
  });

  it('prune keeps the newest 48 plus the newest of each UTC day for 30 days (40 days of hourly backups)', async () => {
    const db = openPlatformDb(join(root, 'q'));
    try {
      const t0 = Date.UTC(2026, 9, 1, 0, 30, 0);
      let t = t0;
      const b = new DbBackups(bucket, db, key, () => t);
      let last = '';
      for (let h = 0; h < 40 * 24; h++) {
        t = t0 + h * HOUR;
        last = (await b.backupNow()).key;
        await b.prune();
      }
      const kept = bucket.keys().filter((k) => k.endsWith('.sqlite.sealed'));
      // Days 0..39; the newest 48 are days 38 and 39; days 10..37 keep their 23:30 backup.
      expect(kept).toHaveLength(48 + 28);
      expect(kept).toContain(last);
      expect(kept).toContain('backups/db/20261011T233000Z.sqlite.sealed'); // day 10
      expect(kept).not.toContain('backups/db/20261010T233000Z.sqlite.sealed'); // day 9: older than 30 days
      expect(kept).not.toContain('backups/db/20261020T223000Z.sqlite.sealed'); // not the newest of its day
      expect(JSON.parse((await bucket.get(LATEST_KEY))!.toString('utf8')).key).toBe(last);
    } finally { db.close(); }
  });
  it('start(): scheduled backups (and pruning) run on the timer until stop(); status() shows the last one and the error', async () => {
    const db = openPlatformDb(join(root, 's'));
    const svc = new StorageService({ store: bucket, dataDir: join(root, 's'), git: new Git(), log: () => {}, scanIntervalMs: 3_600_000 });
    try {
      const b = new DbBackups(bucket, db, key, Date.now, { logError: () => {} });
      svc.attachBackups(b);
      expect(svc.status()).toMatchObject({ lastBackup: null, backupError: null });
      b.start(20);
      await vi.waitFor(() => expect(b.lastBackup).not.toBeNull(), { timeout: 5_000, interval: 10 });
      expect(svc.status().lastBackup).toEqual(b.lastBackup);
      bucket.failWith('auth');
      await vi.waitFor(() => expect(svc.status().backupError).toMatch(/auth/), { timeout: 5_000, interval: 10 });
      bucket.failWith(null);
      await svc.backupOnClose();
      expect(svc.status().backupError).toBeNull();
      const puts = bucket.puts;
      await new Promise((r) => setTimeout(r, 100));
      expect(bucket.puts).toBe(puts);
    } finally { svc.close(); db.close(); }
  });
});

describe('gcBlobs', () => {
  const prefix = 'workspaces/w/projects/acme';
  async function seed(prefix = 'workspaces/w/projects/acme') {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    vi.setSystemTime(now - 8 * DAY);
    await bucket.put(`${prefix}/blobs/${'a'.repeat(64)}`, Buffer.from('old unreferenced'));
    await bucket.put(`${prefix}/blobs/${'b'.repeat(64)}`, Buffer.from('old referenced'));
    vi.setSystemTime(now - HOUR);
    await bucket.put(`${prefix}/blobs/${'c'.repeat(64)}`, Buffer.from('recent unreferenced'));
    vi.setSystemTime(now);
    await bucket.put(`${prefix}/manifest.json`, Buffer.from(JSON.stringify({
      schema: 'motion-studio/mirror@1', createdAt: new Date(now).toISOString(),
      files: [{ path: 'b.txt', sha256: 'b'.repeat(64), size: 14, exec: false }], links: [], dirs: [],
    })));
    return now;
  }

  it('deletes an unreferenced blob older than 7 days; keeps a recent unreferenced one and an old referenced one', async () => {
    const now = await seed();
    expect(await gcBlobs(bucket, prefix, 7 * DAY, now)).toBe(1);
    expect(bucket.keys()).toEqual([
      `${prefix}/blobs/${'b'.repeat(64)}`, `${prefix}/blobs/${'c'.repeat(64)}`, `${prefix}/manifest.json`,
    ]);
  });

  it('skips a unit whose manifest is missing or unreadable: absence never means deletion', async () => {
    const now = await seed();
    await bucket.put(`${prefix}/manifest.json`, Buffer.from('{not json'));
    expect(await gcBlobs(bucket, prefix, 7 * DAY, now)).toBe(0);
    await bucket.put(`${prefix}/manifest.json`, Buffer.from(JSON.stringify({ schema: 'other', files: [] })));
    expect(await gcBlobs(bucket, prefix, 7 * DAY, now)).toBe(0);
    await bucket.delete(`${prefix}/manifest.json`);
    expect(await gcBlobs(bucket, prefix, 7 * DAY, now)).toBe(0);
    expect(bucket.keys()).toHaveLength(3);
  });

  it('forgets the mirror\'s remote state: a file that comes back after its blob was collected is uploaded again', async () => {
    const dir = join(root, 'unit');
    await mkdir(dir, { recursive: true });
    const unit: MirrorUnit = { prefix, dir, exclude: projectExclude, cacheFile: join(root, 'cache.json') };
    await writeFile(join(dir, 'keep.txt'), 'keep');
    await writeFile(join(dir, 'gone.txt'), 'gone');
    await snapshotUnit(bucket, unit, {});
    rmSync(join(dir, 'gone.txt'));
    await snapshotUnit(bucket, unit, {});
    expect(await gcBlobs(bucket, prefix, 0, Date.now() + 1)).toBe(1);
    writeFileSync(join(dir, 'gone.txt'), 'gone');
    await snapshotUnit(bucket, unit, {});
    const m = JSON.parse((await bucket.get(`${prefix}/manifest.json`))!.toString('utf8')) as { files: Array<{ sha256: string }> };
    for (const f of m.files) expect(bucket.keys()).toContain(`${prefix}/blobs/${f.sha256}`);
  });

  it('StorageService.gcAll collects every unit in the bucket, each in its turn, and adds no unit to the status', async () => {
    const ws = randomUUID();
    await seed(`workspaces/${ws}/projects/acme`);
    await seed(`workspaces/${ws}/root`);
    await seed('elsewhere/not-a-unit');
    const s = new StorageService({
      store: bucket, dataDir: join(root, 'svc'), git: new Git(), log: () => {}, scanIntervalMs: 3_600_000, now: () => Date.now(),
    });
    try {
      expect(await s.gcAll(7 * DAY)).toBe(2);
      expect(bucket.keys().filter((k) => k.includes('a'.repeat(64)))).toEqual(['elsewhere/not-a-unit/blobs/' + 'a'.repeat(64)]);
      expect(bucket.keys().filter((k) => k.includes('c'.repeat(64)))).toHaveLength(3);
      expect(s.status().units).toBe(0);
    } finally { s.close(); }
  });
});
