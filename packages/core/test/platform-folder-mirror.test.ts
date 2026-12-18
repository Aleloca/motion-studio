import { createHash } from 'node:crypto';
import { rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  forgetRemoteState, hydrateMissing, hydrateUnit, MirrorError, projectExclude, rootExclude, snapshotUnit, type MirrorUnit,
} from '../src/platform/storage/folder-mirror.ts';
import { MemoryObjectStore } from './helpers/memory-object-store.ts';

let base: string;
let n = 0;
beforeEach(async () => { base = await mkdtemp(join(tmpdir(), 'ms-mirror-')); });
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

/** A fresh unit (own prefix, so the per-process remote cache never leaks between tests). */
function unit(dir = join(base, 'src'), exclude = projectExclude): MirrorUnit {
  n += 1;
  return { prefix: `workspaces/w${n}-${Date.now()}/projects/p`, dir, exclude, cacheFile: join(base, `cache-${n}.json`) };
}
async function put(dir: string, rel: string, body: string | Buffer, mode?: number): Promise<void> {
  const file = join(dir, rel);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, body);
  if (mode !== undefined) await chmod(file, mode);
}
const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
async function manifestOf(store: MemoryObjectStore, prefix: string) {
  const buf = await store.get(`${prefix}/manifest.json`);
  return buf ? JSON.parse(buf.toString('utf8')) as { schema: string; createdAt: string; files: { path: string; sha256: string; size: number; exec: boolean }[]; links: { path: string; target: string }[]; dirs: string[] } : null;
}
/** Every entry under `dir`: relative path → description (content, exec bit, link target, or empty dir). */
async function describeTree(dir: string, rel = ''): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const entries = await readdir(join(dir, rel), { withFileTypes: true });
  if (entries.length === 0 && rel) out[rel] = 'dir';
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    const st = await lstat(join(dir, r));
    if (st.isSymbolicLink()) out[r] = `link:${await readlink(join(dir, r))}`;
    else if (st.isDirectory()) Object.assign(out, await describeTree(dir, r));
    else out[r] = `file:${(st.mode & 0o111) ? 'x' : '-'}:${(await readFile(join(dir, r))).toString('base64')}`;
  }
  return out;
}
const exists = (p: string) => lstat(p).then(() => true, () => false);

describe('folder mirror: snapshot and hydrate', () => {
  it('round-trips nested files, an empty dir, an exec script, a relative symlink and a 0-byte file', async () => {
    const store = new MemoryObjectStore();
    const u = unit();
    await put(u.dir, 'project.json', '{"name":"x"}');
    await put(u.dir, 'a/b/c.txt', 'deep');
    await put(u.dir, 'a/b/same.txt', 'deep');
    await put(u.dir, 'bin/run.sh', '#!/bin/sh\necho hi\n', 0o755);
    await put(u.dir, 'empty.bin', '');
    await mkdir(join(u.dir, 'void/inner'), { recursive: true });
    await symlink('../a/b/c.txt', join(u.dir, 'bin/c-link'));
    await symlink('a', join(u.dir, 'dir-link'));

    const r = await snapshotUnit(store, u);
    expect(r).toMatchObject({ changed: true, uploaded: 4 });
    expect(r.bytes).toBe(Buffer.byteLength('{"name":"x"}') + 4 + Buffer.byteLength('#!/bin/sh\necho hi\n'));
    const m = await manifestOf(store, u.prefix);
    expect(m!.schema).toBe('motion-studio/mirror@1');
    expect(m!.files.map((f) => f.path)).toEqual(['a/b/c.txt', 'a/b/same.txt', 'bin/run.sh', 'empty.bin', 'project.json']);
    expect(m!.files.find((f) => f.path === 'bin/run.sh')).toMatchObject({ exec: true, sha256: sha('#!/bin/sh\necho hi\n') });
    expect(m!.links).toEqual([{ path: 'bin/c-link', target: '../a/b/c.txt' }, { path: 'dir-link', target: 'a' }]);
    expect(m!.dirs).toEqual(['void/inner']);

    const target = join(base, 'restored', 'p');
    expect(await hydrateUnit(store, { prefix: u.prefix, dir: target }, join(base, 'staging'))).toBe('hydrated');
    expect(await describeTree(target)).toEqual(await describeTree(u.dir));
    expect(await readdir(join(base, 'staging'))).toEqual([]);
  });

  it('hydrate reports no-manifest when the unit was never mirrored, and writes nothing', async () => {
    const store = new MemoryObjectStore();
    const target = join(base, 'restored');
    expect(await hydrateUnit(store, { prefix: 'workspaces/none/root', dir: target }, join(base, 'staging'))).toBe('no-manifest');
    expect(await exists(target)).toBe(false);
  });

  it('leaves out caches and dependencies but keeps outputs', async () => {
    const store = new MemoryObjectStore();
    const u = unit();
    await put(u.dir, 'project.json', '{}');
    await put(u.dir, 'node_modules/x', 'dep');
    await put(u.dir, 'packages/a/node_modules/y', 'dep');
    await put(u.dir, '.venv/bin/python', 'py');
    await put(u.dir, '.cache/z', 'c');
    await put(u.dir, 'creatives/a/work/tmp/y', 'tmp');
    await put(u.dir, 'creatives/a/work/keep.txt', 'keep');
    await put(u.dir, '.studio/cache/h', 'h');
    await put(u.dir, '.studio/state.json', 's');
    await put(u.dir, 'render.tmp', 't');
    await put(u.dir, 'creatives/a/.video.mp4.part', 'p');
    await put(u.dir, '.git/index.lock', 'l');
    await put(u.dir, '.git/refs/heads/main.lock', 'l');
    await put(u.dir, '.git/HEAD', 'ref: refs/heads/main\n');
    await put(u.dir, 'creatives/a/outputs/v1/x.mp4', 'video');

    await snapshotUnit(store, u);
    const paths = (await manifestOf(store, u.prefix))!.files.map((f) => f.path);
    expect(paths).toEqual(['.git/HEAD', '.studio/state.json', 'creatives/a/outputs/v1/x.mp4', 'creatives/a/work/keep.txt', 'project.json']);
  });

  it('the root unit also leaves out project folders and tmp/', () => {
    expect(rootExclude('projects/my-film', true)).toBe(true);
    expect(rootExclude('projects/Not_A_Slug', true)).toBe(false);
    expect(rootExclude('projects/readme.md', false)).toBe(false);
    expect(rootExclude('tmp', true)).toBe(true);
    expect(rootExclude('settings.json', false)).toBe(false);
    expect(rootExclude('brand/node_modules', true)).toBe(true);
    expect(projectExclude('tmp', true)).toBe(false);
    // Decision 2244: Claude's drafts are not mirrored; the rest of .studio is.
    expect(projectExclude('.studio/drafts', true)).toBe(true);
    expect(projectExclude('.studio/other', true)).toBe(false);
  });

  it('a second snapshot with no change uploads nothing and makes no put at all', async () => {
    const store = new MemoryObjectStore();
    const u = unit();
    await put(u.dir, 'a.txt', 'a');
    await put(u.dir, 'b/c.txt', 'c');
    await snapshotUnit(store, u);
    const before = store.puts;
    expect(await snapshotUnit(store, u)).toMatchObject({ uploaded: 0, bytes: 0, changed: false });
    expect(store.puts).toBe(before);
  });

  it('after a restart (fresh remote state), an unchanged folder still makes no put', async () => {
    const store = new MemoryObjectStore();
    const u = unit();
    await put(u.dir, 'a.txt', 'a');
    await snapshotUnit(store, u);
    forgetRemoteState(u.prefix);
    const before = store.puts;
    expect(await snapshotUnit(store, u)).toMatchObject({ uploaded: 0, bytes: 0, changed: false });
    expect(store.puts).toBe(before);
  });

  it('one changed file uploads only its blob', async () => {
    const store = new MemoryObjectStore();
    const u = unit();
    await put(u.dir, 'a.txt', 'a');
    await put(u.dir, 'b.txt', 'b');
    await put(u.dir, 'c.txt', 'c');
    await snapshotUnit(store, u);
    const keysBefore = store.keys();
    await put(u.dir, 'b.txt', 'b, edited');
    expect(await snapshotUnit(store, u)).toMatchObject({ uploaded: 1, bytes: 9, changed: true });
    expect(store.keys().filter((k) => !keysBefore.includes(k))).toEqual([`${u.prefix}/blobs/${sha('b, edited')}`]);
    expect((await manifestOf(store, u.prefix))!.files.find((f) => f.path === 'b.txt')!.sha256).toBe(sha('b, edited'));
  });

  it('a corrupt hash cache is ignored', async () => {
    const store = new MemoryObjectStore();
    const u = unit();
    await put(u.dir, 'a.txt', 'a');
    const hourAgo = new Date(Date.now() - 3600_000);
    await utimes(join(u.dir, 'a.txt'), hourAgo, hourAgo);
    await writeFile(u.cacheFile, '{not json');
    expect((await snapshotUnit(store, u)).changed).toBe(true);
    expect(JSON.parse(await readFile(u.cacheFile, 'utf8'))).toMatchObject({ 'a.txt': { size: 1, sha256: sha('a') } });
  });

  it('trusts the hash cache while size, mtime and inode match', async () => {
    const store = new MemoryObjectStore();
    const u = unit();
    const file = join(u.dir, 'a.txt');
    await put(u.dir, 'a.txt', 'aaaa');
    const hourAgo = new Date(Date.now() - 3600_000);
    await utimes(file, hourAgo, hourAgo);
    await snapshotUnit(store, u);
    await writeFile(file, 'bbbb'); // same size, same inode, mtime put back: only the cache can tell it apart
    await utimes(file, hourAgo, hourAgo);
    expect((await snapshotUnit(store, u)).changed).toBe(false);
  });

  it('streams a large file and round-trips it', async () => {
    const store = new MemoryObjectStore();
    const u = unit();
    const big = Buffer.alloc(9 * 1024 * 1024, 7);
    await put(u.dir, 'outputs/big.mp4', big);
    expect(await snapshotUnit(store, u)).toMatchObject({ uploaded: 1, bytes: big.length, changed: true });
    const target = join(base, 'restored');
    await hydrateUnit(store, { prefix: u.prefix, dir: target }, join(base, 'staging'));
    expect((await readFile(join(target, 'outputs/big.mp4'))).equals(big)).toBe(true);
  });

  it('a large file replaced by a link mid-snapshot is never followed', async () => {
    // Every body the bucket ever received, even one deleted afterwards.
    class Spy extends MemoryObjectStore {
      readonly received: Buffer[] = [];
      override async put(key: string, body: Parameters<MemoryObjectStore['put']>[1]): Promise<void> {
        await super.put(key, body);
        this.received.push((await this.get(key))!);
      }
    }
    const store = new Spy();
    const secret = join(base, 'outside-secret.bin');
    const secretBody = Buffer.alloc(9 * 1024 * 1024 + 5, 9); // over the buffer limit, like the original
    await writeFile(secret, secretBody);
    const base0 = unit();
    const big = Buffer.alloc(9 * 1024 * 1024, 7);
    await put(base0.dir, 'outputs/big.mp4', big);
    await put(base0.dir, 'a.txt', 'a');
    // `exclude` runs right after the walk's lstat of the file: swap it for a link to a file outside the unit there.
    const u: MirrorUnit = {
      ...base0,
      exclude: (rel, isDir) => {
        if (rel === 'outputs/big.mp4') {
          rmSync(join(base0.dir, rel));
          symlinkSync(secret, join(base0.dir, rel));
        }
        return projectExclude(rel, isDir);
      },
    };
    const outcome = await snapshotUnit(store, u).then(() => 'ok', (err: unknown) => err);
    for (const body of store.received) expect(body.equals(secretBody), 'the link target reached the bucket').toBe(false);
    if (outcome === 'ok') {
      const m = (await manifestOf(store, u.prefix))!;
      const entry = m.files.find((f) => f.path === 'outputs/big.mp4');
      if (entry) expect(entry.sha256).toBe(sha(big));
    }
  });

  it('manifest never names a missing blob: a failing upload leaves the old manifest as it was', async () => {
    const store = new MemoryObjectStore();
    const u = unit();
    await put(u.dir, 'a.txt', 'a');
    await snapshotUnit(store, u);
    const old = (await store.get(`${u.prefix}/manifest.json`))!;
    for (const f of ['n1', 'n2', 'n3', 'n4']) await put(u.dir, `${f}.txt`, f);
    store.failNthPut(3);
    await expect(snapshotUnit(store, u)).rejects.toThrow();
    expect((await store.get(`${u.prefix}/manifest.json`))!.equals(old)).toBe(true);
    for (const f of (await manifestOf(store, u.prefix))!.files) expect(store.keys()).toContain(`${u.prefix}/blobs/${f.sha256}`);

    // The next round completes, and its manifest names only blobs that are there.
    expect((await snapshotUnit(store, u)).changed).toBe(true);
    const m = (await manifestOf(store, u.prefix))!;
    expect(m.files).toHaveLength(5);
    for (const f of m.files) expect(store.keys()).toContain(`${u.prefix}/blobs/${f.sha256}`);
  });

  it('refuses a missing or empty folder with MirrorError("empty"), without any put', async () => {
    const store = new MemoryObjectStore();
    const missing = unit(join(base, 'nope'));
    await expect(snapshotUnit(store, missing)).rejects.toMatchObject({ name: 'MirrorError', code: 'empty' });
    const empty = unit(join(base, 'empty'));
    await mkdir(join(empty.dir, 'only/dirs'), { recursive: true });
    await put(empty.dir, 'node_modules/x', 'excluded');
    await expect(snapshotUnit(store, empty)).rejects.toBeInstanceOf(MirrorError);
    await expect(snapshotUnit(store, empty)).rejects.toMatchObject({ code: 'empty' });
    expect(store.puts).toBe(0);
  });

  it('a subfolder removed (or replaced by a file) while the walk reaches it is skipped, not a failed snapshot', async () => {
    const store = new MemoryObjectStore();
    const base0 = unit();
    await put(base0.dir, 'keep.txt', 'kept');
    await put(base0.dir, 'gone/a.txt', 'a');
    await put(base0.dir, 'swapped/b.txt', 'b');
    // `exclude` runs between the walk's lstat and its readdir of that folder: remove it right there.
    const u: MirrorUnit = {
      ...base0,
      exclude: (rel, isDir) => {
        if (isDir && rel === 'gone') rmSync(join(base0.dir, 'gone'), { recursive: true, force: true });
        if (isDir && rel === 'swapped') { rmSync(join(base0.dir, 'swapped'), { recursive: true, force: true }); writeFileSync(join(base0.dir, 'swapped'), 'now a file'); }
        return projectExclude(rel, isDir);
      },
    };
    expect((await snapshotUnit(store, u)).changed).toBe(true);
    const m = await manifestOf(store, u.prefix);
    expect(m!.files.map((f) => f.path)).toEqual(['keep.txt']);
  });
});

describe('folder mirror: hostile or broken buckets', () => {
  const prefix = 'workspaces/w/projects/evil';
  async function plant(store: MemoryObjectStore, files: { path: string; body: string; exec?: boolean }[], links: { path: string; target: string }[] = [], dirs: string[] = []) {
    for (const f of files) await store.put(`${prefix}/blobs/${sha(f.body)}`, Buffer.from(f.body));
    const manifest = {
      schema: 'motion-studio/mirror@1', createdAt: new Date().toISOString(),
      files: files.map((f) => ({ path: f.path, sha256: sha(f.body), size: Buffer.byteLength(f.body), exec: f.exec ?? false })), links, dirs,
    };
    await store.put(`${prefix}/manifest.json`, Buffer.from(JSON.stringify(manifest)));
  }

  for (const bad of ['../x', 'a/../../x', '/etc/passwd', 'a//b', 'a\\b', 'a/\0/b', '', 'a/./b']) {
    it(`refuses a file path ${JSON.stringify(bad)}; nothing is written outside staging and the target stays absent`, async () => {
      const store = new MemoryObjectStore();
      await plant(store, [{ path: 'ok.txt', body: 'ok' }, { path: bad, body: 'pwned' }]);
      const target = join(base, 'ws', 'projects', 'evil');
      await expect(hydrateUnit(store, { prefix, dir: target }, join(base, 'ws', 'staging'))).rejects.toMatchObject({ name: 'MirrorError' });
      expect(await exists(target)).toBe(false);
      expect(await exists(join(base, 'x'))).toBe(false);
      expect(await exists(join(base, 'ws', 'x'))).toBe(false);
      expect(await readdir(join(base, 'ws', 'staging')).catch(() => [])).toEqual([]);
    });
  }

  it('skips (and logs) links that are absolute or lead outside the unit, keeps the rest', async () => {
    const store = new MemoryObjectStore();
    await plant(store, [{ path: 'a/f.txt', body: 'f' }], [
      { path: 'etc', target: '/etc' },
      { path: 'up', target: '../../' },
      { path: 'a/up', target: '../..' },
      { path: 'self', target: '.' },
      { path: 'escape', target: 'self/..' },
      { path: 'a/ok', target: 'f.txt' },
    ]);
    const target = join(base, 'restored');
    const lines: string[] = [];
    expect(await hydrateUnit(store, { prefix, dir: target }, join(base, 'staging'), { log: (l) => lines.push(l) })).toBe('hydrated');
    const tree = await describeTree(target);
    expect(tree['a/ok']).toBe('link:f.txt');
    expect(tree['self']).toBe('link:.');
    for (const gone of ['etc', 'up', 'a/up', 'escape']) expect(tree[gone]).toBeUndefined();
    expect(lines.join('\n')).toMatch(/etc/);
    expect(lines.join('\n')).toMatch(/escape/);
  });

  it('refuses entries under a link in the manifest (a chain of links cannot reach outside staging)', async () => {
    const store = new MemoryObjectStore();
    await plant(store, [{ path: 'f.txt', body: 'f' }], [
      { path: 'self', target: '.' },
      { path: 'esc', target: 'self/..' },
      { path: 'esc/self', target: '.' },
      { path: 'esc/up', target: 'self/..' },
      { path: 'esc/up/newdir/planted', target: 'anything' },
    ]);
    const ws = join(base, 'ws');
    const target = join(ws, 'projects', 'evil');
    const stagingRoot = join(ws, 'staging');
    await expect(hydrateUnit(store, { prefix, dir: target }, stagingRoot, { log: () => {} })).rejects.toMatchObject({ code: 'bad-manifest' });
    expect(await exists(target)).toBe(false);
    expect(await readdir(stagingRoot).catch(() => [])).toEqual([]);
    expect((await readdir(ws).catch(() => [] as string[])).filter((e) => e !== 'staging')).toEqual([]);
    expect((await readdir(base)).filter((e) => e !== 'ws')).toEqual([]);
  });

  it('never creates anything through a link, even one named with different case', async () => {
    const store = new MemoryObjectStore();
    await plant(store, [{ path: 'f.txt', body: 'f' }], [
      { path: 'self', target: '.' },
      { path: 'A', target: 'self/..' },
      { path: 'B', target: 'A/..' },
      { path: 'b/newdir/deeper/x', target: 'y' },
    ]);
    const ws = join(base, 'ws');
    const target = join(ws, 'projects', 'evil');
    const stagingRoot = join(ws, 'staging');
    await hydrateUnit(store, { prefix, dir: target }, stagingRoot, { log: () => {} }).then(
      // A case-sensitive filesystem has a real `b/`: the hydrate may succeed, inside the folder.
      async () => { expect(await readFile(join(target, 'f.txt'), 'utf8')).toBe('f'); await rm(target, { recursive: true }); },
      (err: unknown) => { expect(err).toMatchObject({ code: 'bad-manifest' }); },
    );
    expect(await exists(target)).toBe(false);
    expect(await readdir(stagingRoot).catch(() => [])).toEqual([]);
    expect((await readdir(ws)).filter((e) => e !== 'projects' && e !== 'staging')).toEqual([]);
    expect((await readdir(base)).filter((e) => e !== 'ws')).toEqual([]);
  });

  it('refuses a file under a link path', async () => {
    const store = new MemoryObjectStore();
    await plant(store, [{ path: 'l/x.txt', body: 'x' }], [{ path: 'l', target: 'sub' }]);
    const target = join(base, 'restored');
    await expect(hydrateUnit(store, { prefix, dir: target }, join(base, 'staging'))).rejects.toMatchObject({ code: 'bad-manifest' });
    expect(await exists(target)).toBe(false);
  });

  it('never writes a file through a link', async () => {
    const store = new MemoryObjectStore();
    await mkdir(join(base, 'outside'));
    await plant(store, [{ path: 'l/pwn.txt', body: 'pwned' }], [{ path: 'l', target: '../outside' }]);
    const target = join(base, 'restored');
    await hydrateUnit(store, { prefix, dir: target }, join(base, 'staging'), { log: () => {} }).catch(() => 'failed');
    expect(await readdir(join(base, 'outside'))).toEqual([]);
  });

  it('a corrupted blob fails the hydrate, removes the staging folder and leaves the target absent', async () => {
    const store = new MemoryObjectStore();
    await plant(store, [{ path: 'a.txt', body: 'a' }, { path: 'b.txt', body: 'b' }]);
    await store.put(`${prefix}/blobs/${sha('b')}`, Buffer.from('tampered'));
    const target = join(base, 'restored');
    await expect(hydrateUnit(store, { prefix, dir: target }, join(base, 'staging'))).rejects.toMatchObject({ name: 'MirrorError' });
    expect(await exists(target)).toBe(false);
    expect(await readdir(join(base, 'staging'))).toEqual([]);
  });

  it('a missing blob fails the hydrate the same way', async () => {
    const store = new MemoryObjectStore();
    await plant(store, [{ path: 'a.txt', body: 'a' }]);
    await store.delete(`${prefix}/blobs/${sha('a')}`);
    const target = join(base, 'restored');
    await expect(hydrateUnit(store, { prefix, dir: target }, join(base, 'staging'))).rejects.toMatchObject({ name: 'MirrorError' });
    expect(await exists(target)).toBe(false);
  });

  it('an existing non-empty folder is refused with MirrorError("exists") and left untouched', async () => {
    const store = new MemoryObjectStore();
    await plant(store, [{ path: 'a.txt', body: 'from bucket' }]);
    const target = join(base, 'restored');
    await put(target, 'a.txt', 'local');
    await expect(hydrateUnit(store, { prefix, dir: target }, join(base, 'staging'))).rejects.toMatchObject({ code: 'exists' });
    expect(await describeTree(target)).toEqual({ 'a.txt': `file:-:${Buffer.from('local').toString('base64')}` });
  });

  it('an existing empty folder is filled', async () => {
    const store = new MemoryObjectStore();
    await plant(store, [{ path: 'a.txt', body: 'from bucket' }]);
    const target = join(base, 'restored');
    await mkdir(target);
    expect(await hydrateUnit(store, { prefix, dir: target }, join(base, 'staging'))).toBe('hydrated');
    expect(await readFile(join(target, 'a.txt'), 'utf8')).toBe('from bucket');
  });

  it('a manifest that is not a mirror manifest is refused', async () => {
    const store = new MemoryObjectStore();
    await store.put(`${prefix}/manifest.json`, Buffer.from('{"schema":"something-else"}'));
    await expect(hydrateUnit(store, { prefix, dir: join(base, 'r') }, join(base, 'staging'))).rejects.toMatchObject({ code: 'bad-manifest' });
  });
});

describe('folder mirror: basis guard', () => {
  it('a manifest is written over a remote one only from the basis it was last synced at; same content adopts it', async () => {
    const store = new MemoryObjectStore();
    const u = unit();
    await put(u.dir, 'a.txt', 'one');
    const first = await snapshotUnit(store, u, { basis: null }); // nothing remote yet: allowed
    expect(first.changed).toBe(true);
    const remote = await store.get(`${u.prefix}/manifest.json`);
    expect(first.manifestSha).toBe(sha(remote!));
    // Same content, unknown basis: nothing written, the remote manifest is reported (the caller adopts it).
    expect(await snapshotUnit(store, u, { basis: null })).toMatchObject({ changed: false, manifestSha: first.manifestSha });
    await put(u.dir, 'a.txt', 'two');
    await expect(snapshotUnit(store, u, { basis: null })).rejects.toMatchObject({ name: 'MirrorError', code: 'diverged' });
    await expect(snapshotUnit(store, u, { basis: 'f'.repeat(64) })).rejects.toMatchObject({ code: 'diverged' });
    expect((await store.get(`${u.prefix}/manifest.json`))!.equals(remote!)).toBe(true);
    const next = await snapshotUnit(store, u, { basis: first.manifestSha });
    expect(next.changed).toBe(true);
    expect(next.manifestSha).toBe(sha((await store.get(`${u.prefix}/manifest.json`))!));
    // Without the option (Task 2 callers), no guard.
    await put(u.dir, 'a.txt', 'three');
    expect((await snapshotUnit(store, u)).changed).toBe(true);
  });

  it('crash safety: the sha about to be written is announced before the PUT, and an announced sha is accepted as basis', async () => {
    const store = new MemoryObjectStore();
    const u = unit();
    await put(u.dir, 'a.txt', 'one');
    const announced: string[] = [];
    const first = await snapshotUnit(store, u, {
      basis: null,
      beforeManifest: async (s) => { expect(await store.get(`${u.prefix}/manifest.json`)).toBeNull(); announced.push(s); },
    });
    expect(announced).toEqual([first.manifestSha]);
    await put(u.dir, 'a.txt', 'two');
    // The basis on disk is stale (a crash after the PUT), but the pending sha matches the bucket: not diverged.
    const next = await snapshotUnit(store, u, { basis: 'f'.repeat(64), alsoAccept: first.manifestSha });
    expect(next.changed).toBe(true);
  });

  it('hydrate announces the manifest sha before the folder appears', async () => {
    const store = new MemoryObjectStore();
    const u = unit();
    await put(u.dir, 'a.txt', 'one');
    const { manifestSha } = await snapshotUnit(store, u);
    const target = join(base, 'h2');
    let seen: string | null = null;
    await hydrateUnit(store, { prefix: u.prefix, dir: target }, join(base, 'staging'), {
      beforeCommit: async (s) => { expect(await exists(target)).toBe(false); seen = s; },
    });
    expect(seen).toBe(manifestSha);
  });

  it('hydrate reports the sha of the manifest it restored', async () => {
    const store = new MemoryObjectStore();
    const u = unit();
    await put(u.dir, 'a.txt', 'one');
    const { manifestSha } = await snapshotUnit(store, u);
    let seen: string | null = null;
    await hydrateUnit(store, { prefix: u.prefix, dir: join(base, 'h') }, join(base, 'staging'), { onManifest: (s) => { seen = s; } });
    expect(seen).toBe(manifestSha);
  });
});

describe('folder mirror: hydrateMissing (merge into a folder that is there)', () => {
  it('adds what the folder lacks, keeps every local file, skips excluded paths, conflicts and links', async () => {
    const store = new MemoryObjectStore();
    const src = unit(join(base, 'src'), rootExclude);
    await put(src.dir, '.config/config.json', 'remote config');
    await put(src.dir, 'projects/.studio/settings.json', 'remote settings');
    await put(src.dir, 'shared.txt', 'remote shared');
    await put(src.dir, 'clash/inner.txt', 'remote clash');
    await put(src.dir, 'bin/run.sh', '#!/bin/sh\n', 0o755);
    await mkdir(join(src.dir, 'void'), { recursive: true });
    await symlink('shared.txt', join(src.dir, 'link'));
    const { manifestSha } = await snapshotUnit(store, src);

    const dst = join(base, 'dst');
    await put(dst, 'codebases/x/file.ts', 'local codebase');
    await put(dst, 'shared.txt', 'local shared');
    await put(dst, 'clash', 'a file where the bucket has a folder');
    const logs: string[] = [];
    expect(await hydrateMissing(store, { prefix: src.prefix, dir: dst, exclude: rootExclude }, join(base, 'staging'), { log: (l) => logs.push(l) })).toBe(manifestSha);
    const tree = await describeTree(dst);
    expect(tree['.config/config.json']).toBe(`file:-:${Buffer.from('remote config').toString('base64')}`);
    expect(tree['projects/.studio/settings.json']).toBeDefined();
    expect(tree['bin/run.sh']).toMatch(/^file:x:/);
    expect(tree['void']).toBe('dir');
    expect(tree['shared.txt']).toBe(`file:-:${Buffer.from('local shared').toString('base64')}`);
    expect(tree['clash']).toBe(`file:-:${Buffer.from('a file where the bucket has a folder').toString('base64')}`);
    expect(tree['codebases/x/file.ts']).toBeDefined();
    expect(tree['link']).toBeUndefined();
    expect(logs.some((l) => l.includes('link'))).toBe(true);
    expect(await readdir(join(base, 'staging'))).toEqual([]);
  });

  it('refuses an unsafe manifest and never writes outside the folder or into an excluded one', async () => {
    const store = new MemoryObjectStore();
    const prefix = 'workspaces/w/root';
    const body = 'pwned';
    await store.put(`${prefix}/blobs/${sha(body)}`, Buffer.from(body));
    const manifest = (path: string) => JSON.stringify({ schema: 'motion-studio/mirror@1', createdAt: '', files: [{ path, sha256: sha(body), size: 5, exec: false }], links: [], dirs: [] });
    const dst = join(base, 'ws', 'root');
    await mkdir(dst, { recursive: true });
    await store.put(`${prefix}/manifest.json`, Buffer.from(manifest('../escape.txt')));
    await expect(hydrateMissing(store, { prefix, dir: dst, exclude: rootExclude }, join(base, 'staging'))).rejects.toMatchObject({ code: 'bad-manifest' });
    expect(await exists(join(base, 'ws', 'escape.txt'))).toBe(false);
    await store.put(`${prefix}/manifest.json`, Buffer.from(manifest('projects/acme/evil.txt')));
    await hydrateMissing(store, { prefix, dir: dst, exclude: rootExclude }, join(base, 'staging'));
    expect(await exists(join(dst, 'projects', 'acme'))).toBe(false);
    // Through a local link: never followed.
    await mkdir(join(base, 'outside'), { recursive: true });
    await symlink(join(base, 'outside'), join(dst, 'sub'));
    await store.put(`${prefix}/manifest.json`, Buffer.from(manifest('sub/evil.txt')));
    await hydrateMissing(store, { prefix, dir: dst, exclude: rootExclude }, join(base, 'staging'));
    expect(await readdir(join(base, 'outside'))).toEqual([]);
  });

  it('no remote manifest → null, nothing written', async () => {
    const store = new MemoryObjectStore();
    const dst = join(base, 'none');
    await mkdir(dst);
    expect(await hydrateMissing(store, { prefix: 'workspaces/none/root', dir: dst, exclude: rootExclude }, join(base, 'staging'))).toBeNull();
    expect(await readdir(dst)).toEqual([]);
  });
});
