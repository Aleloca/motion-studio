// @vitest-environment node
/**
 * Service API phase 1, Task 8 (spec §7): the core's purge function on its own (no platform): git checks, the journal's
 * resume, and the bucket helpers that delete old object versions.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DownloadArea } from '../src/creatives/download-area.ts';
import { Git } from '../src/git.ts';
import { LibraryStore } from '../src/library/library-store.ts';
import { NoMediaTools } from '../src/media/media-tools.ts';
import { pendingPurges, purge, type PurgeDeps, type PurgeStep, type PurgeTarget } from '../src/purge/purge.ts';
import { purgeUnreferencedBlobs } from '../src/platform/storage/blob-gc.ts';
import { deleteForGood, type ObjectInfo, type ObjectStore } from '../src/platform/storage/object-store.ts';
import { S3ObjectStore } from '../src/platform/storage/s3-object-store.ts';
import { WorkspaceStore } from '../src/workspace-store.ts';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000020000000308060000009d74667a0000000d4944415478da63f8cfc0f01f0005000201a0d3d6c40000000049454e44ae426082', 'hex');
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const G = ['-c', 'user.name=T', '-c', 'user.email=t@x.test', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ms-purge-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** A project (people's, not automatic) with the picture as asset `patient.png`. */
async function project(git: Git) {
  const ws = await WorkspaceStore.open(join(root, 'projects'), git, { create: true });
  const { slug } = await ws.createProject({ name: 'Acme' });
  const dir = ws.projectDir(slug);
  writeFileSync(join(dir, 'assets', 'patient.png'), PNG);
  await new LibraryStore(dir, NoMediaTools).registerAssets([{ file: 'patient.png', origin: 'upload' }]);
  return { slug, dir };
}

function depsFor(dir: string, git: Git, over: Partial<PurgeDeps> = {}): PurgeDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls, projectDir: dir, journalDir: join(root, 'journals'), git, downloads: new DownloadArea(join(root, 'downloads')), storage: null,
    trashDir: join(root, 'trash'), purgeProjectTrash: async () => 0, sessionRoots: async () => [join(root, 'claude', 'projects')], keepDuplicate: () => false, sessionIdsOf: async () => [],
    cancelJobs: async (t) => { calls.push(`cancel:${t.kind}`); },
    forgetRecords: async (t) => { calls.push(`records:${t.kind}`); },
    onPurged: async (t) => { calls.push(`purged:${t.kind}`); },
    ...over,
  };
}

const oidOf = (b: Buffer) => execFileSync('git', ['hash-object', '--stdin'], { input: b }).toString().trim();
const hasObject = (dir: string, oid: string) => { try { execFileSync('git', ['cat-file', '-e', oid], { cwd: dir, stdio: 'pipe' }); return true; } catch { return false; } };

describe('purge (core)', () => {
  it('purge-incomplete when the bytes are in git', async () => {
    const git = new Git();
    const { slug, dir } = await project(git);
    // A people's project whose history has the picture (committed by hand: nothing stops it outside automatic projects).
    execFileSync('git', [...G, 'add', '-f', 'assets/patient.png'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', [...G, 'commit', '-q', '-m', 'picture'], { cwd: dir, stdio: 'pipe' });
    const deps = depsFor(dir, git);
    const target: PurgeTarget = { kind: 'asset', projectSlug: slug, id: 'patient.png' };
    await expect(purge(deps, target)).rejects.toMatchObject({ apiCode: 'purge-incomplete' });
    // Never claimed done: no purged mark, the journal keeps the failure (tried again later).
    expect(deps.calls).not.toContain('purged:asset');
    const [journal] = await pendingPurges(deps.journalDir);
    expect(journal).toMatchObject({ target: { kind: 'asset', projectSlug: slug }, error: { code: 'purge-incomplete' } });
    // The file's name left the journal once the file was removed.
    expect(JSON.stringify(journal)).not.toContain('patient');
    expect(journal!.done).not.toContain('git-check');
    expect(hasObject(dir, oidOf(PNG))).toBe(true);
  });

  it('I2: the asset file already gone, its recorded hash still hunts the copies (project, trash, downloads)', async () => {
    const git = new Git();
    const { slug, dir } = await project(git);
    rmSync(join(dir, 'assets', 'patient.png'));
    mkdirSync(join(dir, 'creatives'), { recursive: true });
    writeFileSync(join(dir, 'references-copy.png'), PNG);
    mkdirSync(join(root, 'trash', 'old'), { recursive: true });
    writeFileSync(join(root, 'trash', 'old', 'p.png'), PNG);
    const dl = join(root, 'downloads', '0123456789abcdef');
    mkdirSync(dl, { recursive: true });
    writeFileSync(join(dl, 'meta.json'), JSON.stringify({ project: slug, createdAt: Date.now() }));
    writeFileSync(join(dl, 'p.png'), PNG);
    const deps = depsFor(dir, git);
    await purge(deps, { kind: 'asset', projectSlug: slug, id: 'patient.png', sha256: sha(PNG) });
    expect(existsSync(join(dir, 'references-copy.png'))).toBe(false);
    expect(existsSync(join(root, 'trash', 'old', 'p.png'))).toBe(false);
    expect(existsSync(dl)).toBe(false);
    expect(deps.calls).toContain('purged:asset');
  });

  it('I2: the asset file gone and no recorded hash: purge-incomplete, never claimed done', async () => {
    const git = new Git();
    const { slug, dir } = await project(git);
    rmSync(join(dir, 'assets', 'patient.png'));
    const deps = depsFor(dir, git);
    await expect(purge(deps, { kind: 'asset', projectSlug: slug, id: 'patient.png' })).rejects.toMatchObject({ apiCode: 'purge-incomplete' });
    expect(deps.calls).not.toContain('purged:asset');
    expect((await pendingPurges(deps.journalDir))[0]).toMatchObject({ error: { code: 'purge-incomplete' } });
  });

  it('an unreachable copy of the bytes in git (staged once, then unstaged) is pruned', async () => {
    const git = new Git();
    const { slug, dir } = await project(git);
    execFileSync('git', [...G, 'add', '-f', 'assets/patient.png'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', [...G, 'reset', '-q'], { cwd: dir, stdio: 'pipe' });
    expect(hasObject(dir, oidOf(PNG))).toBe(true);
    const deps = depsFor(dir, git);
    const out = await purge(deps, { kind: 'asset', projectSlug: slug, id: 'patient.png' });
    expect(out.removedFiles).toBe(1);
    expect(hasObject(dir, oidOf(PNG))).toBe(false);
    // Cancelled first, and again right before the bucket.
    expect(deps.calls).toEqual(['cancel:asset', 'cancel:asset', 'records:asset', 'purged:asset']);
    expect(await pendingPurges(deps.journalDir)).toEqual([]);
    expect(await new LibraryStore(dir, NoMediaTools).listAssets()).toEqual([]);
  });

  it('a purge cut after a step resumes from its journal and runs each step once', async () => {
    const git = new Git();
    const { slug, dir } = await project(git);
    mkdirSync(join(dir, 'brand', 'copies'), { recursive: true });
    writeFileSync(join(dir, 'brand', 'copies', 'x.png'), PNG);
    const seen: PurgeStep[] = [];
    let crash = true;
    const deps = depsFor(dir, git, {
      afterStep: async (s) => { seen.push(s); if (s === 'remove-copies' && crash) { crash = false; throw new Error('crash'); } },
    });
    await expect(purge(deps, { kind: 'asset', projectSlug: slug, id: 'patient.png' })).rejects.toThrow('purge step remove-copies failed');
    expect(existsSync(join(dir, 'brand', 'copies', 'x.png'))).toBe(false);
    const [journal] = await pendingPurges(deps.journalDir);
    expect(journal!.done).toEqual(['cancel-jobs', 'hash', 'remove-asset', 'remove-copies']);
    expect(journal!.sha256).toBe(sha(PNG));
    // "Restarted": the same purge again, by its id.
    await purge(deps, journal!.target, journal!.id);
    expect(seen.filter((s) => s === 'hash')).toHaveLength(1);
    expect(seen.at(-1)).toBe('purged');
    expect(deps.calls.filter((c) => c === 'purged:asset')).toHaveLength(1);
    expect(readdirSync(deps.journalDir)).toEqual([]);
  });

  it('refuses names that would leave the project', async () => {
    const git = new Git();
    const { slug, dir } = await project(git);
    await expect(purge(depsFor(dir, git), { kind: 'asset', projectSlug: slug, id: '../project.json' })).rejects.toThrow('purge step hash failed');
    await expect(purge(depsFor(dir, git), { kind: 'creative', projectSlug: slug, id: '../../x' })).rejects.toThrow('purge step collect failed');
    await expect(purge(depsFor(dir, git), { kind: 'asset', projectSlug: 'other', id: 'patient.png' })).rejects.toThrow(/not this project/);
    expect(existsSync(join(dir, 'project.json'))).toBe(true);
  });
});

/** A bucket with object versioning: a delete adds a marker, the old bytes stay until their version is deleted. */
class VersionedStore implements ObjectStore {
  readonly versionsOf = new Map<string, Array<{ versionId: string; body: Buffer | null }>>();
  private n = 0;
  private current(key: string) { const v = this.versionsOf.get(key)?.at(-1); return v && v.body ? v.body : null; }
  async put(key: string, body: Buffer | { size: number }) {
    if (!Buffer.isBuffer(body)) throw new Error('buffers only');
    this.versionsOf.set(key, [...(this.versionsOf.get(key) ?? []), { versionId: `v${++this.n}`, body }]);
  }
  async get(key: string) { return this.current(key); }
  async getToFile(): Promise<boolean> { throw new Error('not used'); }
  async head(key: string): Promise<ObjectInfo | null> { const b = this.current(key); return b ? { size: b.length, lastModified: 0 } : null; }
  async *list(prefix: string) {
    for (const key of [...this.versionsOf.keys()].sort()) {
      const b = this.current(key);
      if (key.startsWith(prefix) && b) yield { key, size: b.length, lastModified: 0 };
    }
  }
  async delete(key: string) { if (this.current(key)) this.versionsOf.get(key)!.push({ versionId: `m${++this.n}`, body: null }); }
  async *versions(prefix: string) {
    for (const [key, vs] of [...this.versionsOf.entries()]) if (key.startsWith(prefix)) for (const v of vs) yield { key, versionId: v.versionId };
  }
  async deleteVersion(key: string, versionId: string) {
    const left = (this.versionsOf.get(key) ?? []).filter((v) => v.versionId !== versionId);
    if (left.length) this.versionsOf.set(key, left); else this.versionsOf.delete(key);
  }
}

describe('bucket helpers', () => {
  it('purgeUnreferencedBlobs deletes the blobs no manifest names, with every old version (earlier clean-ups too)', async () => {
    const s = new VersionedStore();
    const prefix = 'workspaces/w/projects/acme';
    const keep = Buffer.from('kept');
    await s.put(`${prefix}/blobs/${sha(keep)}`, keep);
    await s.put(`${prefix}/blobs/${sha(PNG)}`, PNG);
    // A blob an earlier clean-up deleted without its versions: only an old version is left.
    const old = randomBytes(8);
    await s.put(`${prefix}/blobs/${sha(old)}`, old);
    await s.delete(`${prefix}/blobs/${sha(old)}`);
    await s.put(`${prefix}/manifest.json`, Buffer.from(JSON.stringify({ schema: 'motion-studio/mirror@1', createdAt: '', files: [{ path: 'a', sha256: sha(keep), size: 4, exec: false }], links: [], dirs: [] })));
    expect(await purgeUnreferencedBlobs(s, prefix)).toBe(2);
    expect([...s.versionsOf.keys()].sort()).toEqual([`${prefix}/blobs/${sha(keep)}`, `${prefix}/manifest.json`].sort());
  });

  it('purgeUnreferencedBlobs refuses to guess when blobs have no manifest; a unit never mirrored has nothing to purge', async () => {
    const s = new VersionedStore();
    expect(await purgeUnreferencedBlobs(s, 'workspaces/w/projects/none')).toBe(0);
    await s.put(`workspaces/w/projects/x/blobs/${sha(PNG)}`, PNG);
    await expect(purgeUnreferencedBlobs(s, 'workspaces/w/projects/x')).rejects.toThrow(/manifest/);
  });

  it('deleteForGood under a prefix removes every object and version there, and nothing beside it', async () => {
    const s = new VersionedStore();
    await s.put('workspaces/w/projects/acme/manifest.json', Buffer.from('{}'));
    await s.put('workspaces/w/projects/acme/blobs/1', PNG);
    await s.put('workspaces/w/projects/acme/blobs/1', Buffer.from('again'));
    await s.put('workspaces/w/projects/acme-2/blobs/1', PNG);
    await deleteForGood(s, 'workspaces/w/projects/acme/', false);
    expect([...s.versionsOf.keys()]).toEqual(['workspaces/w/projects/acme-2/blobs/1']);
  });

  it('S3ObjectStore lists versions page by page and deletes one by its id', async () => {
    const calls: string[] = [];
    const page = (body: string) => new Response(`<?xml version="1.0"?><ListVersionsResult>${body}</ListVersionsResult>`, { status: 200 });
    const fetchImpl = (async (req: Request) => {
      calls.push(`${req.method} ${req.url}`);
      if (req.method === 'DELETE') return new Response(null, { status: 204 });
      const u = new URL(req.url);
      if (!u.searchParams.has('key-marker')) {
        return page('<IsTruncated>true</IsTruncated><NextKeyMarker>p/b</NextKeyMarker><NextVersionIdMarker>v2</NextVersionIdMarker><Version><Key>p/a</Key><VersionId>v1</VersionId></Version><DeleteMarker><Key>p/b</Key><VersionId>v2</VersionId></DeleteMarker>');
      }
      return page('<IsTruncated>false</IsTruncated><Version><Key>p/b</Key><VersionId>null</VersionId></Version>');
    }) as unknown as typeof fetch;
    const s3 = new S3ObjectStore({ endpoint: 'https://s3.test', bucket: 'b', accessKey: 'a', secretKey: 's', region: 'us-east-1', pathStyle: true }, fetchImpl);
    const got: Array<{ key: string; versionId: string }> = [];
    for await (const v of s3.versions('p/')) got.push(v);
    expect(got).toEqual([{ key: 'p/a', versionId: 'v1' }, { key: 'p/b', versionId: 'v2' }, { key: 'p/b', versionId: 'null' }]);
    expect(calls[1]).toContain('key-marker=p%2Fb');
    expect(calls[1]).toContain('version-id-marker=v2');
    await s3.deleteVersion('p/a', 'v1');
    expect(calls.at(-1)).toBe('DELETE https://s3.test/b/p/a?versionId=v1');
  });
});
