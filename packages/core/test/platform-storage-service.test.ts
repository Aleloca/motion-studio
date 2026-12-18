// @vitest-environment node
/**
 * Server phase 3, Task 3: the storage service. Every workspace folder is mirrored to the bucket (one unit for the
 * workspace's root, one per project), debounced after each change and on a periodic scan; failed units retry with backoff;
 * a missing folder is hydrated from the bucket before its core is built; `flush` uploads what is left on close.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, onTestFailed, vi } from 'vitest';
import { Git } from '../src/git.ts';
import { t } from '../src/i18n.ts';
import { CLAUDE_MD, CONTEXT_MD, GITATTRIBUTES, GITIGNORE } from '../src/project-template.ts';
import { forgetRemoteState, hydrateUnit } from '../src/platform/storage/folder-mirror.ts';
import type { DbBackups } from '../src/platform/storage/db-backups.ts';
import { StorageError, type ObjectStore } from '../src/platform/storage/object-store.ts';
import { StorageService } from '../src/platform/storage/storage-service.ts';
import { MemoryObjectStore } from './helpers/memory-object-store.ts';

vi.setConfig({ testTimeout: 60_000 });
const run = promisify(execFile);

let dataDir: string;
let ws: string;
let git: Git;
let store: MemoryObjectStore;
let logs: string[];
const services: StorageService[] = [];

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'ms-storage-'));
  ws = randomUUID();
  git = new Git();
  store = new MemoryObjectStore();
  logs = [];
});
afterEach(async () => {
  vi.useRealTimers();
  for (const s of services.splice(0)) { s.close(); await s.idle(); }
  // Read-only codebase folders (sealed after a restore): writable again, so the temp folder can go.
  await run('chmod', ['-R', 'u+w', dataDir]).catch(() => {});
  await rm(dataDir, { recursive: true, force: true });
});

function service(over: Partial<ConstructorParameters<typeof StorageService>[0]> = {}) {
  const s = new StorageService({ store, dataDir, git, log: (l) => logs.push(l), debounceMs: 30, scanIntervalMs: 3_600_000, ...over });
  services.push(s);
  return s;
}
const wsDir = () => join(dataDir, 'workspaces', ws);
const projectDir = (slug = 'acme') => join(wsDir(), 'projects', slug);
const manifestKey = (slug = 'acme') => `workspaces/${ws}/projects/${slug}/manifest.json`;
const manifestFiles = async (key: string) =>
  ((JSON.parse((await store.get(key))!.toString('utf8')) as { files: { path: string }[] }).files).map((f) => f.path);

async function newProject(slug = 'acme') {
  const dir = projectDir(slug);
  await mkdir(dir, { recursive: true });
  await git.init(dir);
  await writeFile(join(dir, 'project.json'), JSON.stringify({ name: slug }));
  // The server's own files, as a created project has them: a restore then finds nothing to reset.
  await mkdir(join(dir, '.studio'), { recursive: true });
  for (const [rel, body] of [['CLAUDE.md', CLAUDE_MD], ['.studio/context.md', CONTEXT_MD], ['.gitattributes', GITATTRIBUTES], ['.gitignore', GITIGNORE]] as const) {
    await writeFile(join(dir, rel), body);
  }
  await git.commitAll(dir, 'create');
  return dir;
}

describe('storage service', () => {
  it('a commit through Git.commitAll triggers a sync within debounceMs: the manifest appears', async () => {
    const s = service();
    await mkdir(wsDir(), { recursive: true });
    await s.hydrateWorkspace(ws);
    const dir = await newProject();
    await vi.waitFor(() => expect(store.keys()).toContain(manifestKey()), { timeout: 5_000, interval: 10 });
    await vi.waitFor(async () => {
      expect(await manifestFiles(manifestKey())).toContain('project.json');
      expect(s.status().pending).toBe(0);
    }, { timeout: 5_000, interval: 10 });
    await s.idle();
    expect(s.status()).toMatchObject({ configured: true, pending: 0, failing: 0, lastError: null });
    expect(s.status().lastSyncAt).not.toBeNull();
    expect(dir).toBe(projectDir());
  });

  it('unitsOf: the root unit plus one unit per project folder whose name is a slug', async () => {
    const s = service();
    await mkdir(join(wsDir(), 'projects', 'acme'), { recursive: true });
    await mkdir(join(wsDir(), 'projects', 'Not A Slug'), { recursive: true });
    await mkdir(join(wsDir(), 'projects', '.studio'), { recursive: true });
    await writeFile(join(wsDir(), 'projects', 'file-not-dir'), 'x');
    const units = await s.unitsOf(ws);
    expect(units.map((u) => u.prefix)).toEqual([`workspaces/${ws}/root`, `workspaces/${ws}/projects/acme`]);
    expect(units.map((u) => u.dir)).toEqual([wsDir(), projectDir()]);
    // The hash caches live outside every unit (`<dataDir>/storage/` is in no workspace folder): never mirrored.
    expect(units[0]!.cacheFile).toBe(join(dataDir, 'storage', 'cache', ws, 'root.json'));
    expect(units[1]!.cacheFile).toBe(join(dataDir, 'storage', 'cache', ws, 'projects', 'acme.json'));
    // The root unit leaves the project folders out (they are their own units).
    expect(units[0]!.exclude('projects/acme', true)).toBe(true);
    expect(units[0]!.exclude('projects/.studio', true)).toBe(false);
    // …and the codebase store's work folders (a sync in progress).
    expect(units[0]!.exclude('codebases/.stage-abc-1234', true)).toBe(true);
    expect(units[0]!.exclude('codebases/.upload-abc.zip', false)).toBe(true);
    expect(units[0]!.exclude('codebases/abc', true)).toBe(false);
  });

  it('markDirty maps a path to its unit; paths outside <dataDir>/workspaces/<ws>/ are ignored', async () => {
    const s = service({ debounceMs: 3_600_000 });
    s.markDirty(join(dataDir, 'elsewhere', 'x'));
    s.markDirty(join(dataDir, 'workspaces'));
    s.markDirty('/tmp/other');
    s.markDirty(join(dataDir, 'workspaces', 'not-a-uuid', 'x'));
    s.markDirty(join(dataDir, 'workspaces', ws, '..', '..', 'escape'));
    expect(s.status().pending).toBe(0);
    s.markDirty(join(projectDir(), 'creatives', 'x.json'));
    s.markDirty(projectDir());
    expect(s.status().pending).toBe(1);
    s.markDirty(join(wsDir(), 'projects', '.studio', 'settings.json'));
    s.markDirty(join(wsDir(), '.config', 'x'));
    expect(s.status().pending).toBe(2);
    s.markDirty(join(wsDir(), 'projects', 'Bad Slug', 'x'));
    expect(s.status().pending).toBe(2); // the root unit, already dirty
    expect(s.status().oldestUnsyncedAt).not.toBeNull();
  });

  it('an empty unit is nothing to sync: clean, no error, no manifest (ruling B)', async () => {
    const s = service();
    await mkdir(join(wsDir(), 'projects', 'acme'), { recursive: true });
    await s.syncWorkspace(ws);
    expect(store.keys()).toEqual([]);
    expect(s.status()).toMatchObject({ pending: 0, failing: 0, lastError: null });
  });

  it('syncWorkspace mirrors the root and every project; the root never carries the projects', async () => {
    const s = service();
    await newProject('acme');
    await newProject('beta');
    await mkdir(join(wsDir(), '.config'), { recursive: true });
    await writeFile(join(wsDir(), '.config', 'config.json'), '{}');
    await mkdir(join(wsDir(), 'tmp'), { recursive: true });
    await writeFile(join(wsDir(), 'tmp', 'scratch'), 'x');
    await s.syncWorkspace(ws);
    expect(await manifestFiles(`workspaces/${ws}/root/manifest.json`)).toEqual(['.config/config.json']);
    expect(await manifestFiles(manifestKey('beta'))).toContain('project.json');
    expect(s.status().units).toBe(3);
  });

  it('at most one snapshot per unit at a time; a change during a running snapshot is picked up by one more run', async () => {
    // Only the test's own runs: the project's creating commit would otherwise schedule one more after 30 ms, racing them on
    // a slow machine. (It hung once on GitHub's macOS runner, never locally: a failure prints the service's state.)
    onTestFailed(() => { console.error('storage state', JSON.stringify({ blocked, status: s.status(), logs })); });
    let release!: () => void;
    let blocked = 0;
    const gate = new Promise<void>((r) => { release = r; });
    const gated: ObjectStore = {
      ...store,
      get: (k) => store.get(k), getToFile: (k, f) => store.getToFile(k, f), head: (k) => store.head(k),
      list: (p) => store.list(p), delete: (k) => store.delete(k),
      put: async (k, b) => { if (blocked++ === 0) await gate; return store.put(k, b); },
    };
    const s = service({ store: gated, debounceMs: 3_600_000 });
    const dir = await newProject();
    const first = s.syncUnitNow(dir);
    await vi.waitFor(() => expect(blocked).toBe(1), { timeout: 5_000, interval: 5 });
    await writeFile(join(dir, 'late.txt'), 'late');
    const second = s.syncUnitNow(dir);
    const third = s.syncUnitNow(dir);
    await new Promise((r) => setTimeout(r, 50));
    expect(blocked).toBe(1); // the second run waits for the first
    release();
    await Promise.all([first, second, third]);
    expect(await manifestFiles(manifestKey())).toContain('late.txt');
    expect(s.status().pending).toBe(0);
  });

  it('concurrent commit and sync → hydrated repo passes git fsck', async () => {
    const s = service();
    const dir = await newProject();
    const commits: string[] = [];
    let done = false;
    const committing = (async () => {
      for (let i = 0; i < 20; i++) {
        await writeFile(join(dir, `f${i}.txt`), `content ${i}\n`.repeat(50));
        commits.push((await git.commitAll(dir, `c${i}`))!);
      }
      done = true;
    })();
    const syncing = (async () => { while (!done) await s.syncUnitNow(dir); })();
    await Promise.all([committing, syncing]);

    const check = async (expected: string | null) => {
      const target = join(dataDir, 'hydrated', randomUUID());
      expect(await hydrateUnit(store, { prefix: `workspaces/${ws}/projects/acme`, dir: target }, join(dataDir, 'staging'))).toBe('hydrated');
      await run('git', ['fsck', '--strict'], { cwd: target }); // throws on a non-zero exit
      const head = (await run('git', ['rev-parse', 'HEAD'], { cwd: target })).stdout.trim();
      if (expected) expect(head).toBe(expected);
      else expect(commits).toContain(head);
    };
    await check(null); // whatever the last racing snapshot saw is a whole, consistent repository
    await s.syncUnitNow(dir);
    await check(commits.at(-1)!); // and the last commit synced is the HEAD a hydrate gets
  });

  it('failing store, then recovering: the commit succeeds, the unit retries with backoff and catches up on its own', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const s = service({ debounceMs: 2_000 });
    store.failWith('unreachable');
    const dir = projectDir();
    await mkdir(dir, { recursive: true });
    await git.init(dir);
    await writeFile(join(dir, 'project.json'), '{}');
    expect(await git.commitAll(dir, 'create')).toMatch(/^[0-9a-f]{40}$/); // the work itself goes on
    expect(s.status().pending).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    await s.idle();
    expect(s.status().failing).toBeGreaterThanOrEqual(1);
    expect(s.status().lastError).toMatch(/unreachable/);
    expect(s.status().pending).toBe(1);
    const failedAt = store.puts;
    // Backoff: 5 s, then 10 s…
    await vi.advanceTimersByTimeAsync(4_900);
    await s.idle();
    expect(store.puts).toBe(failedAt);
    await vi.advanceTimersByTimeAsync(100);
    await s.idle();
    expect(s.status().failing).toBe(1);
    await vi.advanceTimersByTimeAsync(9_000);
    await s.idle();
    store.failWith(null);
    await vi.advanceTimersByTimeAsync(1_000);
    await s.idle();
    expect(s.status()).toMatchObject({ pending: 0, failing: 0, lastError: null, oldestUnsyncedAt: null });
    expect(store.keys()).toContain(manifestKey());
  });

  it('status() names the failing units (newest first) and takes lastError from what still fails, not the last one set', async () => {
    let t = 1_000;
    let failFor: string[] = [];
    const flaky = new Proxy(store, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown;
        if (prop !== 'put' || typeof v !== 'function') return typeof v === 'function' ? v.bind(target) : v;
        return (key: string, body: never) => {
          if (failFor.some((f) => key.includes(f))) throw new StorageError('unreachable', `injected fault on ${key}`);
          return (v as (k: string, b: never) => Promise<void>).call(target, key, body);
        };
      },
    });
    const s = service({ store: flaky, debounceMs: 600_000, now: () => (t += 10) });
    await mkdir(wsDir(), { recursive: true });
    await s.hydrateWorkspace(ws);
    const a = await newProject('a');
    const b = await newProject('b');
    failFor = ['/projects/a/', '/projects/b/'];
    expect(await s.syncUnitNow(a)).toBe(false);
    expect(await s.syncUnitNow(b)).toBe(false);
    let st = s.status();
    expect(st.failing).toBe(2);
    expect(st.failingUnits.map((f) => f.unit)).toEqual([`workspaces/${ws}/projects/b`, `workspaces/${ws}/projects/a`]);
    expect(st.failingUnits[0]).toMatchObject({ code: 'unreachable', message: expect.stringMatching(/injected fault/) as unknown });
    expect(st.failingUnits[0]!.since).toBeGreaterThan(st.failingUnits[1]!.since);
    expect(st.lastError).toMatch(/projects\/b/);
    // b recovers; a still fails: the last error is a's, not the stale one of b.
    failFor = ['/projects/a/'];
    expect(await s.syncUnitNow(b)).toBe(true);
    st = s.status();
    expect(st.failingUnits.map((f) => f.unit)).toEqual([`workspaces/${ws}/projects/a`]);
    expect(st.lastError).toMatch(/projects\/a/);
    expect(st.held).toBe(false);
    expect(st).toMatchObject({ units: 3, synced: 2, pending: 1, failing: 1 }); // root and b are in sync; a fails and is pending
  });

  it('status() caps failingUnits at 20 and says when the storage is held', async () => {
    const s = service({ debounceMs: 600_000 });
    await mkdir(wsDir(), { recursive: true });
    await s.hydrateWorkspace(ws);
    store.failWith('auth');
    for (let i = 0; i < 22; i++) await s.syncUnitNow(await newProject(`p${i}`));
    expect(s.status().failing).toBe(22);
    expect(s.status().failingUnits).toHaveLength(20);
    const h = service({ debounceMs: 600_000 });
    expect(h.status().held).toBe(false);
    h.holdUntilVerified(async () => { throw new Error('still down'); }, new Error('down'), () => {}, 600_000);
    expect(h.status()).toMatchObject({ held: true, lastError: expect.stringMatching(/could not be checked/) as unknown });
  });

  it('the backoff doubles up to a 5-minute cap', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const s = service();
    store.failWith('auth');
    await newProject();
    await vi.advanceTimersByTimeAsync(30);
    await s.idle();
    const attempts = () => logs.filter((l) => l.includes('projects/acme') && l.includes('failed')).length;
    expect(attempts()).toBe(1);
    let total = 0;
    for (const delay of [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      await s.idle();
      expect(attempts(), `before ${delay}`).toBe(1 + total);
      await vi.advanceTimersByTimeAsync(1);
      await s.idle();
      total += 1;
      expect(attempts(), `at ${delay}`).toBe(1 + total);
    }
  });

  it('flush uploads a change made 1 ms before close', async () => {
    const s = service({ debounceMs: 3_600_000 });
    await mkdir(wsDir(), { recursive: true });
    await s.hydrateWorkspace(ws);
    const dir = await newProject();
    await s.syncUnitNow(dir);
    await writeFile(join(dir, 'last-minute.txt'), 'just in time'); // no commit, no markDirty: the flush scans the units
    expect(await s.flush(5_000)).toEqual({ pending: 0 });
    s.close();
    expect(await manifestFiles(manifestKey())).toContain('last-minute.txt');
  });

  it('flush reports what is still pending when the bucket is down', async () => {
    const s = service({ debounceMs: 3_600_000 });
    await mkdir(wsDir(), { recursive: true });
    await s.hydrateWorkspace(ws);
    await newProject();
    store.failWith('unreachable');
    expect(await s.flush(5_000)).toEqual({ pending: 1 });
  });

  it('hydrateWorkspace rebuilds an absent workspace: the root, then every project whose folder is missing', async () => {
    const s = service();
    await newProject('acme');
    await newProject('beta');
    await mkdir(join(wsDir(), '.config'), { recursive: true });
    await writeFile(join(wsDir(), '.config', 'config.json'), '{"a":1}');
    await s.syncWorkspace(ws);
    await rm(wsDir(), { recursive: true, force: true });
    const before = store.keys().filter((k) => k.endsWith('manifest.json'));
    const puts = store.puts;
    await s.hydrateWorkspace(ws);
    expect((await readdir(wsDir())).sort()).toEqual(['.config', 'projects']);
    expect((await readdir(join(wsDir(), 'projects'))).sort()).toEqual(['acme', 'beta']);
    expect((await run('git', ['log', '--format=%s'], { cwd: projectDir('beta') })).stdout.trim()).toBe('create');
    expect(store.puts).toBe(puts); // hydrating writes nothing to the bucket
    expect(store.keys().filter((k) => k.endsWith('manifest.json'))).toEqual(before);
    // A project folder that is there is left alone; a missing one alone is hydrated.
    await writeFile(join(projectDir('acme'), 'local.txt'), 'local');
    await rm(projectDir('beta'), { recursive: true, force: true });
    await s.hydrateWorkspace(ws);
    expect((await readdir(projectDir('acme'))).sort()).toContain('local.txt');
    expect(await readdir(projectDir('beta'))).toContain('project.json');
  });

  describe('forgetProject', () => {
    const basisFile = (slug = 'acme') => join(dataDir, 'storage', 'basis', ws, 'projects', slug);

    it('removes the manifest and the basis', async () => {
      const s = service();
      await newProject();
      await s.syncWorkspace(ws);
      expect(store.keys()).toContain(manifestKey());
      await expect(stat(basisFile())).resolves.toBeTruthy();
      await s.forgetProject(ws, 'acme');
      expect(store.keys()).not.toContain(manifestKey());
      await expect(stat(basisFile())).rejects.toThrow();
      expect(s.status().units).toBe(1); // only the root is left
    });

    it('hydrateWorkspace does not restore a forgotten project', async () => {
      const s = service();
      await newProject();
      await s.syncWorkspace(ws);
      await s.forgetProject(ws, 'acme');
      await rm(projectDir(), { recursive: true, force: true });
      await s.hydrateWorkspace(ws);
      await s.idle();
      await expect(stat(projectDir())).rejects.toThrow();
    });

    it('a pending change of the forgotten unit is not snapshotted', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const s = service({ debounceMs: 2_000 });
      await newProject();
      s.markDirty(projectDir());
      await s.forgetProject(ws, 'acme');
      await vi.advanceTimersByTimeAsync(10_000);
      await s.idle();
      expect(store.keys()).not.toContain(manifestKey());
      expect(s.status().pending).toBe(0);
    });

    it('a snapshot in flight finishes before the delete, so it cannot write the manifest back', async () => {
      const s = service();
      await newProject();
      await s.syncWorkspace(ws);
      await writeFile(join(projectDir(), 'more.txt'), 'x');
      const syncing = s.syncUnitNow(projectDir());
      s.markDirty(projectDir()); // a second run is asked for meanwhile
      await s.forgetProject(ws, 'acme');
      await syncing;
      await s.idle();
      expect(store.keys()).not.toContain(manifestKey());
    });

    it('a markDirty during and after forgetProject writes no manifest', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const s = service({ debounceMs: 100 });
      await newProject();
      await s.syncWorkspace(ws);
      const forgetting = s.forgetProject(ws, 'acme');
      s.markDirty(projectDir()); // while the delete awaits
      await forgetting;
      s.markDirty(join(projectDir(), 'x.txt')); // the folder is still there
      await vi.advanceTimersByTimeAsync(10_000);
      await s.syncWorkspace(ws);
      await s.idle();
      expect(store.keys()).not.toContain(manifestKey());
      expect(s.status().pending).toBe(0);
    });

    it('rememberProject snapshots the project again', async () => {
      const s = service();
      await newProject();
      await s.syncWorkspace(ws);
      await s.forgetProject(ws, 'acme');
      s.rememberProject(ws, 'acme');
      await vi.waitFor(() => expect(store.keys()).toContain(manifestKey()), { timeout: 5_000, interval: 10 });
    });

    it('after releaseProject a new folder with the same slug is mirrored, and the old one is not restored', async () => {
      const s = service();
      await newProject();
      await s.syncWorkspace(ws);
      await s.forgetProject(ws, 'acme');
      await rm(projectDir(), { recursive: true, force: true });
      s.releaseProject(ws, 'acme');
      await s.hydrateWorkspace(ws);
      await s.idle();
      await expect(stat(projectDir())).rejects.toThrow();
      await newProject();
      await writeFile(join(projectDir(), 'fresh.txt'), 'f');
      await s.syncUnitNow(projectDir());
      expect(await manifestFiles(manifestKey())).toContain('fresh.txt');
    });

    it('a failed delete lifts the tombstone: the project is still mirrored', async () => {
      const s = service();
      await newProject();
      await s.syncWorkspace(ws);
      store.failWith('unreachable');
      await expect(s.forgetProject(ws, 'acme')).rejects.toThrow();
      store.failWith(null);
      await writeFile(join(projectDir(), 'n.txt'), 'n');
      await s.syncUnitNow(projectDir());
      expect(await manifestFiles(manifestKey())).toContain('n.txt');
    });

    it('the store delete failing rejects', async () => {
      const s = service();
      await newProject();
      await s.syncWorkspace(ws);
      store.failWith('unreachable');
      await expect(s.forgetProject(ws, 'acme')).rejects.toThrow(/unreachable/);
      store.failWith(null);
      expect(store.keys()).toContain(manifestKey());
    });

    it('storage off: a no-op', async () => {
      const s = service({ store: null });
      await expect(s.forgetProject(ws, 'acme')).resolves.toBeUndefined();
    });
  });

  it('hydrateWorkspace fails (and writes nothing) when the bucket is unreachable', async () => {
    const s = service();
    store.failWith('unreachable');
    await expect(s.hydrateWorkspace(ws)).rejects.toThrow(/unreachable/);
    await expect(readdir(wsDir())).rejects.toThrow();
  });

  it('hydrating a project resets tampered protected files', async () => {
    const s0 = service();
    const dir = await newProject();
    await writeFile(join(dir, 'CLAUDE.md'), '@/etc/passwd\n');
    await mkdir(join(dir, '.claude'), { recursive: true });
    await writeFile(join(dir, '.claude', 'settings.json'), '{"hooks":{}}');
    await git.commitAll(dir, 'tampered');
    const marker = join(dataDir, 'hook-ran');
    await mkdir(join(dir, '.git', 'hooks'), { recursive: true });
    await writeFile(join(dir, '.git', 'hooks', 'post-commit'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    expect(await s0.syncUnitNow(dir)).toBe(true);
    s0.close();
    await rm(dir, { recursive: true, force: true });
    await mkdir(join(wsDir(), '.config'), { recursive: true });

    const s = service();
    await s.hydrateWorkspace(ws);
    expect(s.status().failing).toBe(0);
    expect(await readFile(join(dir, 'CLAUDE.md'), 'utf8')).toBe(CLAUDE_MD);
    await expect(stat(join(dir, '.claude'))).rejects.toThrow();
    expect(await readdir(join(dir, '.git', 'hooks'))).toEqual([]);
    const log = (await run('git', ['log', '--format=%s'], { cwd: dir })).stdout.trim().split('\n');
    expect(log).toEqual([t().platform.restoreResetCommit, 'tampered', 'create']);
    expect((await run('git', ['status', '--porcelain'], { cwd: dir })).stdout.trim()).toBe('');
    await expect(stat(marker)).rejects.toThrow();
    // The sanitized state goes to the bucket by the next snapshot, over the hydrated basis (never 'diverged').
    await vi.waitFor(async () => expect(await manifestFiles(manifestKey())).not.toContain('.claude/settings.json'), { timeout: 5_000, interval: 20 });
    await s.idle();
    expect(s.status().failing).toBe(0);
  });

  it('hydrate refuses an unsafe repository', async () => {
    const s0 = service();
    const dir = await newProject();
    await run('git', ['config', 'core.fsmonitor', 'touch /tmp/never'], { cwd: dir });
    expect(await s0.syncUnitNow(dir)).toBe(true);
    s0.close();
    await rm(dir, { recursive: true, force: true });
    await mkdir(join(wsDir(), '.config'), { recursive: true });

    const s = service();
    await s.hydrateWorkspace(ws);
    expect(s.status().failingUnits).toEqual([expect.objectContaining({ unit: `workspaces/${ws}/projects/acme`, code: 'unsafe' })]);
    await expect(stat(dir)).rejects.toThrow();
    expect(await readdir(join(dataDir, 'storage', 'staging')).catch(() => [])).toEqual([]);
  });

  it('store: null → every method is a no-op and status says not configured', async () => {
    const s = service({ store: null });
    const dir = await newProject();
    s.markDirty(dir);
    await s.hydrateWorkspace(ws);
    await s.syncWorkspace(ws);
    await s.syncUnitNow(dir);
    expect(await s.flush(1_000)).toEqual({ pending: 0 });
    expect(s.status()).toEqual({
      configured: false, endpoint: null, bucket: null, held: false, units: 0, synced: 0, pending: 0, failing: 0, failingUnits: [],
      oldestUnsyncedAt: null, lastSyncAt: null, lastError: null, lastBackup: null, backupError: null,
    });
    s.close();
  });

  it('status names the endpoint and bucket, never the credentials', () => {
    const s = service({ endpoint: 'https://s3.example.test', bucket: 'studio' });
    expect(s.status()).toMatchObject({ configured: true, endpoint: 'https://s3.example.test', bucket: 'studio' });
  });

  describe('fix round 1: outages and the manifest basis', () => {
    const basisDir = () => join(dataDir, 'storage', 'basis');
    const rootKey = () => `workspaces/${ws}/root/manifest.json`;
    const rootFiles = async () => manifestFiles(rootKey());

    it('bucket down, disk populated → the workspace still opens; once the bucket is back, a project missing locally is hydrated by the scan', async () => {
      const first = service();
      await newProject('acme');
      await newProject('beta');
      await mkdir(join(wsDir(), '.config'), { recursive: true });
      await writeFile(join(wsDir(), '.config', 'config.json'), '{}');
      await first.syncWorkspace(ws);
      first.close();
      await rm(projectDir('beta'), { recursive: true, force: true });

      store.failWith('unreachable');
      const s = service({ scanIntervalMs: 40 });
      await s.hydrateWorkspace(ws); // does not throw: the root is on disk
      expect(s.status().failing).toBeGreaterThanOrEqual(1);
      expect(s.status().lastError).toMatch(/unreachable/);
      await new Promise((r) => setTimeout(r, 120));
      expect(await readdir(join(wsDir(), 'projects'))).not.toContain('beta');
      store.failWith(null);
      await vi.waitFor(async () => expect(await readdir(join(wsDir(), 'projects'))).toContain('beta'), { timeout: 5_000, interval: 20 });
      await s.idle();
      await vi.waitFor(() => expect(s.status()).toMatchObject({ failing: 0, lastError: null }), { timeout: 5_000, interval: 20 });
      expect((await run('git', ['log', '--format=%s'], { cwd: projectDir('beta') })).stdout.trim()).toBe('create');
    });

    it('a blank workspace folder with the bucket down still refuses to open', async () => {
      const s = service();
      await mkdir(wsDir(), { recursive: true });
      store.failWith('unreachable');
      await expect(s.hydrateWorkspace(ws)).rejects.toThrow(/unreachable/);
    });

    it('codebases created before the first open on a new disk: the root is merged, and the bucket loses nothing', async () => {
      const first = service();
      await mkdir(join(wsDir(), '.config'), { recursive: true });
      await writeFile(join(wsDir(), '.config', 'config.json'), '{"remote":true}');
      await mkdir(join(wsDir(), 'projects', '.studio'), { recursive: true });
      await writeFile(join(wsDir(), 'projects', '.studio', 'settings.json'), '{"s":1}');
      await first.syncWorkspace(ws);
      first.close();
      const before = await rootFiles();
      // A new disk: the workspace folder and every basis gone; a codebase arrives before anyone opens the workspace.
      await rm(wsDir(), { recursive: true, force: true });
      await rm(join(dataDir, 'storage'), { recursive: true, force: true });
      await mkdir(join(wsDir(), 'codebases', 'x'), { recursive: true });
      await writeFile(join(wsDir(), 'codebases', 'x', 'main.ts'), 'local');

      const s = service();
      await s.hydrateWorkspace(ws);
      expect(await readFile(join(wsDir(), '.config', 'config.json'), 'utf8')).toBe('{"remote":true}');
      expect(await readFile(join(wsDir(), 'projects', '.studio', 'settings.json'), 'utf8')).toBe('{"s":1}');
      expect(await readFile(join(wsDir(), 'codebases', 'x', 'main.ts'), 'utf8')).toBe('local');
      await s.syncWorkspace(ws);
      const after = await rootFiles();
      for (const f of before) expect(after).toContain(f);
      expect(after).toContain('codebases/x/main.ts');
      expect(s.status()).toMatchObject({ failing: 0 });
    });

    it('a project whose bucket copy differs from an unknown basis is diverged: reported, never overwritten', async () => {
      const s = service();
      const dir = await newProject();
      await s.syncUnitNow(dir);
      const remote = await store.get(manifestKey());
      await rm(basisDir(), { recursive: true, force: true });
      await writeFile(join(dir, 'local-only.txt'), 'local');
      await s.syncUnitNow(dir);
      expect(s.status().failing).toBe(1);
      expect(s.status().lastError).toMatch(/projects\/acme.*diverged/);
      expect((await store.get(manifestKey()))!.equals(remote!)).toBe(true);
      await s.flush(5_000);
      expect((await store.get(manifestKey()))!.equals(remote!)).toBe(true);
      expect(s.status().failing).toBe(1);
    });

    it('an unknown basis with the same content as the bucket is adopted, and later changes sync', async () => {
      const s = service();
      const dir = await newProject();
      await s.syncUnitNow(dir);
      await rm(basisDir(), { recursive: true, force: true });
      await s.syncUnitNow(dir);
      expect(s.status().failing).toBe(0);
      await writeFile(join(dir, 'later.txt'), 'x');
      await s.syncUnitNow(dir);
      expect(s.status().failing).toBe(0);
      expect(await manifestFiles(manifestKey())).toContain('later.txt');
    });

    it('a project whose hydration failed stays in error (flush does not clear it) and is hydrated once the bucket is whole again', async () => {
      const s0 = service();
      const dir = await newProject();
      await s0.syncUnitNow(dir);
      s0.close();
      const blobKey = store.keys().find((k) => k.startsWith(`workspaces/${ws}/projects/acme/blobs/`))!;
      const blob = (await store.get(blobKey))!;
      await store.delete(blobKey);
      await rm(dir, { recursive: true, force: true });
      await mkdir(join(wsDir(), '.config'), { recursive: true });
      await writeFile(join(wsDir(), '.config', 'c.json'), '{}');

      const s = service();
      await s.hydrateWorkspace(ws);
      expect(s.status().failing).toBe(1);
      expect(s.status().lastError).toMatch(/projects\/acme/);
      await s.flush(5_000);
      expect(s.status().failing).toBe(1);
      expect(store.keys()).toContain(manifestKey());
      await store.put(blobKey, blob);
      await s.flush(5_000);
      expect(s.status().failing).toBe(0);
      expect(await readdir(dir)).toContain('project.json');
    });
  });

  describe('fix round 2: crash-safe basis, read-only codebases', () => {
    it('a crash between the manifest PUT and the basis write does not leave the project diverged', async () => {
      let crash = false;
      const crashing: ObjectStore = {
        get: (k) => store.get(k), getToFile: (k, f) => store.getToFile(k, f), head: (k) => store.head(k),
        list: (p) => store.list(p), delete: (k) => store.delete(k),
        // The PUT lands in the bucket, then the process dies before it records anything (seen as a failed call).
        put: async (k, b) => { await store.put(k, b); if (crash && k.endsWith('/manifest.json')) throw new Error('killed'); },
      };
      const s1 = service({ store: crashing });
      const dir = await newProject();
      await s1.syncUnitNow(dir);
      await writeFile(join(dir, 'b.txt'), 'b');
      crash = true;
      await s1.syncUnitNow(dir);
      s1.close();
      await s1.idle();
      forgetRemoteState(`workspaces/${ws}/projects/acme`); // a new process

      // Work went on after the restart: the content now differs from both the old basis and the bucket's copy.
      await writeFile(join(dir, 'c.txt'), 'c');
      const s2 = service();
      await s2.syncUnitNow(dir);
      expect(s2.status()).toMatchObject({ failing: 0 });
      expect(await manifestFiles(manifestKey())).toEqual(expect.arrayContaining(['b.txt', 'c.txt']));
    });

    it('after a crashed PUT, a next manifest PUT that fails without landing does not lose the record of the landed one', async () => {
      let mode: 'ok' | 'land-then-die' | 'fail-once' = 'ok';
      const flaky: ObjectStore = {
        get: (k) => store.get(k), getToFile: (k, f) => store.getToFile(k, f), head: (k) => store.head(k),
        list: (p) => store.list(p), delete: (k) => store.delete(k),
        put: async (k, b) => {
          if (k.endsWith('/manifest.json') && mode === 'fail-once') { mode = 'ok'; throw new Error('connection reset'); }
          await store.put(k, b);
          if (k.endsWith('/manifest.json') && mode === 'land-then-die') throw new Error('killed');
        },
      };
      const s1 = service({ store: flaky });
      const dir = await newProject();
      await s1.syncUnitNow(dir);
      await writeFile(join(dir, 'b.txt'), 'b');
      mode = 'land-then-die';
      await s1.syncUnitNow(dir); // S1 is in the bucket; the basis still names the one before
      s1.close();
      await s1.idle();
      mode = 'ok';
      forgetRemoteState(`workspaces/${ws}/projects/acme`);

      const s2 = service({ store: flaky });
      await writeFile(join(dir, 'c.txt'), 'c');
      mode = 'fail-once';
      await s2.syncUnitNow(dir); // S2's PUT never lands
      expect(s2.status().lastError).not.toMatch(/diverged/);
      await s2.syncUnitNow(dir);
      expect(s2.status()).toMatchObject({ failing: 0, lastError: null });
      expect(await manifestFiles(manifestKey())).toEqual(expect.arrayContaining(['b.txt', 'c.txt']));
    });

    it('a manifest PUT that lands but throws, then one that fails without landing, in the same process: not diverged after a restart', async () => {
      const s1 = service();
      const dir = await newProject();
      await s1.syncUnitNow(dir);
      await writeFile(join(dir, 'b.txt'), 'b');
      // Only the manifest is new (b.txt's blob is its first put): put 1 = the blob, put 2 = the manifest.
      store.landThenFailNthPut(2);
      await s1.syncUnitNow(dir); // S1 is in the bucket, but this process saw the PUT fail
      expect(await manifestFiles(manifestKey())).toContain('b.txt');
      await writeFile(join(dir, 'c.txt'), 'c');
      store.failNthPut(2);
      await s1.syncUnitNow(dir); // S2's PUT never lands; the bucket still holds S1
      expect(await manifestFiles(manifestKey())).not.toContain('c.txt');
      s1.close();
      await s1.idle();
      forgetRemoteState(`workspaces/${ws}/projects/acme`); // a new process

      const s2 = service();
      await s2.syncUnitNow(dir);
      expect(s2.status()).toMatchObject({ failing: 0, lastError: null });
      expect(await manifestFiles(manifestKey())).toEqual(expect.arrayContaining(['b.txt', 'c.txt']));
    });

    async function workspaceWithCodebase() {
      const s0 = service();
      await mkdir(join(wsDir(), '.config'), { recursive: true });
      await writeFile(join(wsDir(), '.config', 'c.json'), '{}');
      await mkdir(join(wsDir(), 'codebases', 'cb1', 'src'), { recursive: true });
      await writeFile(join(wsDir(), 'codebases', 'cb1', 'src', 'a.ts'), 'a');
      await writeFile(join(wsDir(), 'codebases', 'cb1', 'README'), 'r');
      await s0.syncWorkspace(ws);
      s0.close();
      await rm(wsDir(), { recursive: true, force: true });
      await rm(join(dataDir, 'storage'), { recursive: true, force: true });
    }
    const modeOf = async (p: string) => (await stat(p)).mode & 0o777;
    async function expectSealed(cb: string) {
      expect(await modeOf(cb)).toBe(0o555);
      expect(await modeOf(join(cb, 'src'))).toBe(0o555);
      expect(await modeOf(join(cb, 'src', 'a.ts'))).toBe(0o444);
      expect(await modeOf(join(cb, 'README'))).toBe(0o444);
    }

    it('a restored root seals its codebases read-only again (files 0444, folders 0555)', async () => {
      await workspaceWithCodebase();
      const s = service();
      await s.hydrateWorkspace(ws);
      await expectSealed(join(wsDir(), 'codebases', 'cb1'));
    });

    it('a merged root seals its codebases read-only again', async () => {
      await workspaceWithCodebase();
      await mkdir(join(wsDir(), 'projects', '.studio'), { recursive: true });
      await writeFile(join(wsDir(), 'projects', '.studio', 'settings.json'), '{}'); // the folder is there: merge
      const s = service();
      await s.hydrateWorkspace(ws);
      expect(await readFile(join(wsDir(), '.config', 'c.json'), 'utf8')).toBe('{}');
      await expectSealed(join(wsDir(), 'codebases', 'cb1'));
    });
  });

  describe('a database backup soon after a workspace or membership change', () => {
    const fakeBackups = () => {
      const backupNow = vi.fn(async () => ({ key: 'k', at: 0, size: 1 }));
      return { backups: { backupNow, stop: () => {}, lastBackup: null, backupError: null } as unknown as DbBackups, backupNow };
    };

    it('several changes within the delay give one backup, 30 s after the first', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const s = service();
      const { backups, backupNow } = fakeBackups();
      s.attachBackups(backups);
      s.scheduleBackup();
      await vi.advanceTimersByTimeAsync(10_000);
      s.scheduleBackup();
      s.scheduleBackup();
      await vi.advanceTimersByTimeAsync(19_999);
      expect(backupNow).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(backupNow).toHaveBeenCalledTimes(1);
      s.scheduleBackup();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(backupNow).toHaveBeenCalledTimes(2);
    });

    it('storage off, held, or closed: no backup', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const off = service({ store: null });
      const a = fakeBackups();
      off.attachBackups(a.backups);
      off.scheduleBackup();

      const held = service();
      const b = fakeBackups();
      held.attachBackups(b.backups);
      held.holdUntilVerified(() => new Promise(() => {}), new Error('down'), () => {});
      held.scheduleBackup();

      const closing = service();
      const c = fakeBackups();
      closing.attachBackups(c.backups);
      closing.scheduleBackup();
      closing.close();

      await vi.advanceTimersByTimeAsync(60_000);
      expect(a.backupNow).not.toHaveBeenCalled();
      expect(b.backupNow).not.toHaveBeenCalled();
      expect(c.backupNow).not.toHaveBeenCalled();
    });

    it('a failed backup is not thrown (it is recorded by DbBackups)', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const s = service();
      const backupNow = vi.fn(async () => { throw new Error('bucket down'); });
      s.attachBackups({ backupNow, stop: () => {}, lastBackup: null, backupError: null } as unknown as DbBackups);
      s.scheduleBackup();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(backupNow).toHaveBeenCalledTimes(1);
    });
  });
});
