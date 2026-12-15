// @vitest-environment node
/**
 * Server phase 3, Task 7: acceptance. The whole server, through HTTP only, on data dir A: an admin (the ADMIN_EMAIL invite),
 * a workspace, a project, a version commit, a 5 MB file under `creatives/x/outputs/v1/`, an imported zip; close. Then an
 * empty data dir B with the same bucket and the same SECRET_KEY: the admin signs in, opens the workspace, and finds both
 * projects, the same git history, the outputs file byte for byte, and A's audit rows.
 *
 * Runs on `MemoryObjectStore` always, and on a real S3 server when MS_TEST_S3_ENDPOINT is set (`scripts/minio-test.sh up`;
 * the script's fixed test credentials). The S3 run keeps to its own random prefix of the shared test bucket and deletes it.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuditEntry } from '@motion-studio/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { Git } from '../src/git.ts';
import { startPlatformServer } from '../src/platform/main.ts';
import type { ObjectStore } from '../src/platform/storage/object-store.ts';
import { S3ObjectStore } from '../src/platform/storage/s3-object-store.ts';
import type { S3Config } from '../src/platform/storage/s3-config.ts';
import { WorkspaceStore } from '../src/workspace-store.ts';
import { MemoryObjectStore } from './helpers/memory-object-store.ts';
import { entriesOf, makeZip } from './helpers/zip-writer.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const ADMIN = 'boss@example.test';

const ENDPOINT = process.env.MS_TEST_S3_ENDPOINT;
const S3: S3Config = { endpoint: ENDPOINT ?? '', bucket: 'ms-test', accessKey: 'ms-test-access', secretKey: 'ms-test-secret-key', region: 'us-east-1', pathStyle: true };

/** `inner` seen through `prefix`: one test run gets a bucket of its own inside the shared test bucket. */
function prefixed(inner: ObjectStore, prefix: string): ObjectStore {
  return {
    put: (key, body) => inner.put(prefix + key, body),
    get: (key) => inner.get(prefix + key),
    getToFile: (key, file) => inner.getToFile(prefix + key, file),
    head: (key) => inner.head(prefix + key),
    delete: (key) => inner.delete(prefix + key),
    async *list(p) {
      for await (const o of inner.list(prefix + p)) yield { ...o, key: o.key.slice(prefix.length) };
    },
  };
}

interface Harness { name: string; make(): { store: ObjectStore; cleanup(): Promise<void> } }
const harnesses: Harness[] = [{ name: 'MemoryObjectStore', make: () => ({ store: new MemoryObjectStore(), cleanup: async () => {} }) }];
if (ENDPOINT) {
  harnesses.push({
    name: 'S3ObjectStore (MinIO)',
    make: () => {
      const inner = new S3ObjectStore(S3);
      const prefix = `e2e-${randomBytes(6).toString('hex')}/`;
      return {
        store: prefixed(inner, prefix),
        cleanup: async () => { for await (const o of inner.list(prefix)) await inner.delete(o.key); },
      };
    },
  });
}

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

// No auto maintenance after the test's own commits: git >= 2.54 detaches it, and its `.git/objects/maintenance.lock` would
// come and go while the folder is zipped or scanned.
const NO_AUTO_MAINTENANCE = ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];
const gitLog = (dir: string) => execFileSync('git', ['log', '--format=%H %s'], { cwd: dir, stdio: 'pipe' }).toString().trim();

describe.each(harnesses)('storage end to end: $name', ({ make }) => {
  it('a server on an empty disk with the same bucket and SECRET_KEY has the projects, history, outputs and audit back', { timeout: 180_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'ms-storage-e2e-'));
    roots.push(root);
    const keyHex = randomBytes(32).toString('hex');
    const { store, cleanup } = make();
    let logs: string[] = [];
    const start = (dataDir: string) => startPlatformServer({
      dataDir, secretKey: keyHex, port: 0, host: '127.0.0.1', insecureCookies: true, adminEmail: ADMIN,
      claudeCommand: [process.execPath, FAKE], systemLocales: [], log: (line) => logs.push(line), objectStore: store,
    });
    const running: Array<{ close(): Promise<void> }> = [];
    try {
      // ---- data dir A ----
      const dirA = join(root, 'a');
      const a = await start(dirA);
      running.push(a);
      const send = async (url: string, method: string, cookie: string | null, body?: unknown) => {
        const res = await fetch(`${a.url}${url}`, {
          method, body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
          headers: { origin: a.url, ...(cookie ? { cookie } : {}), ...(body === undefined || body instanceof FormData ? {} : { 'content-type': 'application/json' }) },
        });
        const text = await res.text();
        expect(res.status, `${method} ${url}: ${text}`).toBeLessThan(300);
        return { res, json: text ? JSON.parse(text) as unknown : null };
      };

      // The first admin, through the invite link printed at start (ADMIN_EMAIL).
      const link = logs.map((l) => /First admin invite: \S+\/invite\/(\S+)/.exec(l)).find(Boolean);
      expect(link, logs.join('\n')).toBeTruthy();
      const accepted = await send(`/api/auth/invite/${link![1]}`, 'POST', null, { name: 'Boss', password: PW });
      const cookieA = String(accepted.res.headers.get('set-cookie')).split(';')[0]!;
      const ws = (await send('/api/admin/workspaces', 'POST', cookieA, { name: 'Studio' })).json as { id: string };
      await send(`/api/w/${ws.id}/projects`, 'POST', cookieA, { name: 'Acme' });
      const acme = join(dirA, 'workspaces', ws.id, 'projects', 'acme');

      // A version commit (the shape the creative turns make: `<title>: v<n>`), then a commit through the server's own git.
      mkdirSync(join(acme, 'creatives', 'x', 'outputs', 'v1'), { recursive: true });
      writeFileSync(join(acme, 'creatives', 'x', 'brief.md'), 'A launch teaser\n');
      execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x.test', 'add', '-A'], { cwd: acme, stdio: 'pipe' });
      execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x.test', ...NO_AUTO_MAINTENANCE, 'commit', '-q', '-m', 'Teaser: v1'], { cwd: acme, stdio: 'pipe' });
      await send(`/api/w/${ws.id}/projects/acme`, 'PUT', cookieA, { description: 'Spring campaign' });
      // 5 MB of delivered work: gitignored, but mirrored.
      const clip = randomBytes(5 * 1024 * 1024);
      writeFileSync(join(acme, 'creatives', 'x', 'outputs', 'v1', 'clip.mp4'), clip);

      // A project made by the local app, imported as a zip.
      const local = join(root, 'local');
      mkdirSync(local);
      const localStore = await WorkspaceStore.open(local, new Git());
      const { slug: localSlug } = await localStore.createProject({ name: 'Legacy' });
      writeFileSync(join(local, localSlug, 'notes.md'), 'my notes\n');
      execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x.test', 'add', '-A'], { cwd: join(local, localSlug), stdio: 'pipe' });
      execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x.test', ...NO_AUTO_MAINTENANCE, 'commit', '-q', '-m', 'second commit'], { cwd: join(local, localSlug), stdio: 'pipe' });
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(makeZip(entriesOf(join(local, localSlug), `${localSlug}/`)))]), 'legacy.zip');
      const imported = (await send(`/api/w/${ws.id}/projects/import`, 'POST', cookieA, form)).json as { slug: string; renamed: boolean };
      expect(imported.renamed).toBe(false);

      const listA = ((await send(`/api/w/${ws.id}/projects`, 'GET', cookieA)).json as Array<{ slug: string }>).map((p) => p.slug).sort();
      expect(listA).toEqual(['acme', imported.slug].sort());
      const logAcme = gitLog(acme);
      expect(logAcme).toMatch(/Teaser: v1/);
      const logImported = gitLog(join(dirA, 'workspaces', ws.id, 'projects', imported.slug));
      const auditA = ((await send('/api/admin/audit?limit=500', 'GET', cookieA)).json as { entries: AuditEntry[] }).entries;
      expect(auditA.map((e) => e.action)).toEqual(expect.arrayContaining(['invite.accepted', 'workspace.created', 'project.imported']));
      await a.close();
      running.pop();

      // ---- an empty data dir B: same bucket, same key ----
      const dirB = join(root, 'b');
      logs = [];
      const b = await start(dirB);
      running.push(b);
      expect(logs.some((l) => /restored from the bucket/i.test(l))).toBe(true);
      expect(logs.some((l) => /First admin invite/.test(l))).toBe(false);
      const login = await fetch(`${b.url}/api/auth/login`, {
        method: 'POST', headers: { 'content-type': 'application/json', origin: b.url }, body: JSON.stringify({ email: ADMIN, password: PW }),
      });
      expect(login.status).toBe(200);
      const cookieB = String(login.headers.get('set-cookie')).split(';')[0]!;
      const get = async <T>(url: string) => {
        const res = await fetch(`${b.url}${url}`, { headers: { cookie: cookieB } });
        expect(res.status, url).toBe(200);
        return (await res.json()) as T;
      };
      const me = await get<{ workspaces: Array<{ id: string }> }>('/api/auth/me');
      expect(me.workspaces.map((w) => w.id)).toEqual([ws.id]);
      // Opening the workspace hydrates it.
      const listB = (await get<Array<{ slug: string; ok: boolean }>>(`/api/w/${ws.id}/projects`));
      expect(listB.map((p) => p.slug).sort()).toEqual(listA);
      expect(listB.every((p) => p.ok)).toBe(true);
      const acmeB = join(dirB, 'workspaces', ws.id, 'projects', 'acme');
      expect(gitLog(acmeB)).toBe(logAcme);
      expect(gitLog(join(dirB, 'workspaces', ws.id, 'projects', imported.slug))).toBe(logImported);
      execFileSync('git', ['fsck', '--strict'], { cwd: acmeB, stdio: 'pipe' });
      expect(readFileSync(join(acmeB, 'creatives', 'x', 'outputs', 'v1', 'clip.mp4')).equals(clip)).toBe(true);
      const auditB = (await get<{ entries: AuditEntry[] }>('/api/admin/audit?limit=500')).entries;
      const ids = new Set(auditB.map((e) => e.id));
      expect(auditA.filter((e) => !ids.has(e.id))).toEqual([]);
      expect(auditB.find((e) => e.action === 'project.imported')?.target).toBe(imported.slug);
      // The Admin card's view: a backup, and every unit in sync.
      const status = await get<{ configured: boolean; lastBackup: { at: number } | null; pending: number; failing: number }>('/api/admin/storage');
      expect(status.configured).toBe(true);
      expect(status.lastBackup).not.toBeNull();
      expect(status.failing).toBe(0);
    } finally {
      for (const s of running) await s.close().catch(() => {});
      await cleanup();
    }
  });
});
