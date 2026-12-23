// @vitest-environment node
/** Server phase 6, Task 2: the server trash of a deleted creative (`<dataDir>/trash/<ws>/<date>-<hex>/<name>`), purged after 30 days. */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AssetEntry } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git } from '../src/git.ts';
import { REFERENCE_MAX_AGE_MS, sweepCreativeReferences } from '../src/library/creative-references.ts';
import { NoMediaTools } from '../src/media/media-tools.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { purgeTrash, purgeTrashOf, serverTrash, serverTrashMove, TRASH_OPS, type TrashOps } from '../src/platform/server-trash.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const brief = { goal: 'Lancio app', message: '', formats: ['instagram-post-1x1'], durationSec: 10, assets: [], notes: '' };

let dir: string;
let app: FastifyInstance;
let host: WorkspaceHost;
let p: PlatformDb;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ms-trash-')); });
afterEach(async () => { await app?.close(); try { p?.close(); } catch { /* the app closed it */ } rmSync(dir, { recursive: true, force: true }); });

async function boot() {
  const key = randomBytes(32);
  p = openPlatformDb(dir);
  const acc = new Accounts(p, key);
  const wss = new Workspaces(p, dir);
  host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key,
    baseDeps: { git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [], sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [] },
  });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: () => {} });
  const admin = (await acc.acceptInvite(acc.createInvite({ email: 'a@x.test', isAdmin: true, createdBy: null }).token, { name: 'Boss', password: PW })).user;
  const ws = wss.create('A', admin.id);
  const ann = (await acc.acceptInvite(acc.createInvite({ email: 'ann@x.test', isAdmin: false, createdBy: null }).token, { name: 'Ann', password: PW })).user;
  wss.setMember(ws.id, ann.id, 'member', { isServerAdmin: true });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: ann.email, password: PW }, remoteAddress: '10.3.0.1' });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const call = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) => app.inject({ method, url, payload: payload as object, headers: { cookie } });
  return { ws, w: `/api/w/${ws.id}`, call };
}

describe('server trash', () => {
  it('deleting a creative on the platform succeeds and the folder is under <dataDir>/trash/<ws>/', async () => {
    const { ws, w, call } = await boot();
    expect((await call('POST', `${w}/projects`, { name: 'Acme' })).statusCode).toBeLessThan(300);
    const created = await call('POST', `${w}/projects/acme/creatives`, { title: 'Promo', brief, generate: false });
    expect(created.statusCode, created.body).toBeLessThan(300);
    const slug = (created.json() as { slug: string }).slug;
    const res = await call('DELETE', `${w}/projects/acme/creatives/${slug}`);
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(existsSync(join(dir, 'workspaces', ws.id, 'projects', 'acme', 'creatives', slug))).toBe(false);
    const dated = readdirSync(join(dir, 'trash', ws.id));
    expect(dated).toHaveLength(1);
    expect(dated[0]).toMatch(/^\d{4}-\d{2}-\d{2}-[0-9a-f]{8}$/);
    // Beside the entry, the marker of the project it came from (a purge of that project takes its trash).
    expect(readdirSync(join(dir, 'trash', ws.id, dated[0]!)).sort()).toEqual(['.from-project.json', slug].sort());
  });

  it('the library reference sweep runs: an abandoned reference goes to the server trash, not to trash-unavailable', async () => {
    const proj = join(dir, 'proj');
    mkdirSync(join(proj, 'assets'), { recursive: true });
    mkdirSync(join(proj, 'creatives'), { recursive: true });
    writeFileSync(join(proj, 'assets', 'ref.png'), 'x');
    const old = new Date(Date.now() - REFERENCE_MAX_AGE_MS - 60_000).toISOString();
    const entry = { file: 'ref.png', kind: 'image', origin: 'upload', sourceUrl: null, description: '', tags: [], width: 1, height: 1, addedAt: old, attribution: null, referenceFor: ['gone'] } satisfies AssetEntry;
    writeFileSync(join(proj, 'assets', 'assets.json'), JSON.stringify({ schemaVersion: 1, assets: [entry] }));
    const swept = await sweepCreativeReferences(proj, NoMediaTools, { trash: serverTrash(dir, 'ws1') });
    expect(swept).toEqual(['ref.png']);
    const [day] = readdirSync(join(dir, 'trash', 'ws1'));
    expect(await readFile(join(dir, 'trash', 'ws1', day!, 'ref.png'), 'utf8')).toBe('x');
  });

  it('purgeTrash removes folders older than 30 days and keeps newer ones', async () => {
    const now = new Date('2026-12-12T10:00:00Z');
    const mk = (name: string) => { mkdirSync(join(dir, 'trash', 'ws1', name, 'item'), { recursive: true }); };
    mk('2026-11-12-aaaaaaaa'); // 30 days: kept
    mk('2026-11-11-bbbbbbbb'); // 31 days: purged
    mk('2026-10-01-cccccccc'); // purged
    mk('2026-12-12-dddddddd');
    expect(await purgeTrash(dir, () => now)).toBe(2);
    expect(readdirSync(join(dir, 'trash', 'ws1')).sort()).toEqual(['2026-11-12-aaaaaaaa', '2026-12-12-dddddddd']);
    expect(await purgeTrash(join(dir, 'nothing'), () => now)).toBe(0);
  });

  it('serverTrashMove returns the dated folder it moved the entry into', async () => {
    mkdirSync(join(dir, 'src', 'promo'), { recursive: true });
    writeFileSync(join(dir, 'src', 'promo', 'f.txt'), 'body');
    const folder = await serverTrashMove(dir, 'ws1', join(dir, 'src', 'promo'), () => new Date('2026-12-12T10:00:00Z'));
    expect(dirname(folder)).toBe(join(dir, 'trash', 'ws1'));
    expect(basename(folder)).toMatch(/^2026-12-12-[0-9a-f]{8}$/);
    expect(await readFile(join(folder, 'promo', 'f.txt'), 'utf8')).toBe('body');
    expect(existsSync(join(dir, 'src', 'promo'))).toBe(false);
  });

  it('a project file is never in the trash without its project marker: a failed marker write moves nothing', async () => {
    const src = join(dir, 'workspaces', 'ws1', 'projects', 'proj', 'brand', 'old.png');
    mkdirSync(dirname(src), { recursive: true });
    writeFileSync(src, 'pixels');
    const failing: TrashOps = { ...TRASH_OPS, writeFile: (async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }) as unknown as TrashOps['writeFile'] };
    await expect(serverTrashMove(dir, 'ws1', src, undefined, failing)).rejects.toThrow('disk full');
    expect(await readFile(src, 'utf8')).toBe('pixels');
    expect(readdirSync(join(dir, 'trash', 'ws1'))).toEqual([]);
    // Written: the marker is there with the entry, and the project's purge takes the folder.
    const folder = await serverTrashMove(dir, 'ws1', src);
    expect(JSON.parse(await readFile(join(folder, '.from-project.json'), 'utf8'))).toEqual({ project: 'proj' });
    expect(await purgeTrashOf(dir, 'ws1', 'proj')).toBe(1);
    expect(existsSync(folder)).toBe(false);
  });

  it("a name already in today's trash folder gets its own dated folder", async () => {
    const now = () => new Date('2026-12-12T23:59:59Z');
    const trash = serverTrash(dir, 'ws1', now);
    for (const body of ['first', 'second']) {
      mkdirSync(join(dir, 'src', 'promo'), { recursive: true });
      writeFileSync(join(dir, 'src', 'promo', 'f.txt'), body);
      await trash(join(dir, 'src', 'promo'));
    }
    const dated = readdirSync(join(dir, 'trash', 'ws1'));
    expect(dated).toHaveLength(2);
    for (const d of dated) expect(d).toMatch(/^2026-12-12-[0-9a-f]{8}$/);
    const bodies = await Promise.all(dated.map((d) => readFile(join(dir, 'trash', 'ws1', d, 'promo', 'f.txt'), 'utf8')));
    expect(bodies.sort()).toEqual(['first', 'second']);
  });

  it('the trash folder is outside every mirrored unit', async () => {
    const { ws } = await boot();
    const { StorageService } = await import('../src/platform/storage/storage-service.ts');
    const svc = Object.create(StorageService.prototype) as { dataDir: string; units: Map<string, unknown>; forgotten: Set<string>; state(w: string, s: string | null): unknown; unitOf(path: string): unknown };
    svc.dataDir = dir; svc.units = new Map(); svc.forgotten = new Set();
    const trashed = join(dir, 'trash', ws.id, '2026-12-12-aaaaaaaa', 'promo');
    expect(svc.unitOf(trashed)).toBeNull();
    expect(svc.unitOf(join(dir, 'workspaces', ws.id, 'projects', 'acme', 'x'))).not.toBeNull();
    // A trash folder placed inside a workspace folder would be mirrored: it is under `<dataDir>/trash`, never there.
    expect(trashed.startsWith(join(dir, 'workspaces'))).toBe(false);
  });

  it('EXDEV: copies then removes the source; a failing copy leaves no dated folder and the source intact', async () => {
    const { rename: realRename, cp: realCp } = await import('node:fs/promises');
    const exdev = async () => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); };
    mkdirSync(join(dir, 'src', 'promo'), { recursive: true });
    writeFileSync(join(dir, 'src', 'promo', 'f.txt'), 'body');
    await serverTrash(dir, 'ws1', undefined, { rename: exdev as typeof realRename, cp: realCp })(join(dir, 'src', 'promo'));
    expect(existsSync(join(dir, 'src', 'promo'))).toBe(false);
    const [d] = readdirSync(join(dir, 'trash', 'ws1'));
    expect(await readFile(join(dir, 'trash', 'ws1', d!, 'promo', 'f.txt'), 'utf8')).toBe('body');

    mkdirSync(join(dir, 'src', 'two'), { recursive: true });
    writeFileSync(join(dir, 'src', 'two', 'f.txt'), 'keep');
    const failCp = (async (_f: unknown, to: string) => { mkdirSync(to, { recursive: true }); throw new Error('disk full'); }) as unknown as typeof realCp;
    await expect(serverTrash(dir, 'ws1', undefined, { rename: exdev as typeof realRename, cp: failCp })(join(dir, 'src', 'two'))).rejects.toThrow('disk full');
    expect(readdirSync(join(dir, 'trash', 'ws1'))).toEqual([d]);
    expect(await readFile(join(dir, 'src', 'two', 'f.txt'), 'utf8')).toBe('keep');
  });

  it('a failed rename (not EXDEV) leaves no empty dated folder; an empty basename is refused', async () => {
    await expect(serverTrash(dir, 'ws1')(join(dir, 'missing'))).rejects.toThrow();
    expect(readdirSync(join(dir, 'trash', 'ws1'))).toEqual([]);
    await expect(serverTrash(dir, 'ws1')('/')).rejects.toThrow();
    await expect(serverTrash(dir, 'ws1')(join(dir, 'x', '..'))).rejects.toThrow();
  });

  it('purgeTrash keeps going when one folder cannot be removed', async () => {
    const now = new Date('2026-12-12T10:00:00Z');
    for (const n of ['2026-01-01-aaaaaaaa', '2026-01-02-bbbbbbbb']) mkdirSync(join(dir, 'trash', 'ws1', n, 'item'), { recursive: true });
    chmodSync(join(dir, 'trash', 'ws1', '2026-01-01-aaaaaaaa'), 0o500);
    try {
      const removed = await purgeTrash(dir, () => now);
      expect(removed).toBeGreaterThanOrEqual(1);
      expect(existsSync(join(dir, 'trash', 'ws1', '2026-01-02-bbbbbbbb'))).toBe(false);
    } finally { chmodSync(join(dir, 'trash', 'ws1', '2026-01-01-aaaaaaaa'), 0o700); }
  });
});
