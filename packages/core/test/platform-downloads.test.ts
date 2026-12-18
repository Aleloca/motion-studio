// @vitest-environment node
/**
 * Server phase 6, Task 3: export downloads. An export writes into `<dataDir>/downloads/<ws>/<id>/` (whatever `destination`
 * says), and its files are downloaded from there, one by one or as one stored zip, for 24 h.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportDate, type ExportDownload, type JobSummary } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { DownloadArea, sweepDownloads } from '../src/creatives/download-area.ts';
import { exportVersion } from '../src/creatives/export.ts';
import { Git } from '../src/git.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { readZipDirectory } from '../src/platform/zip-reader.ts';
import { cleanTestDownloads, testDownloads } from './helpers/downloads.ts';

// Review Focus 2: an export over the zip limit is faked through a small fixture, the real `zipSize` stubbed when asked.
const zipLimit = vi.hoisted(() => ({ over: false, streams: 0 }));
vi.mock('../src/zip/zip-writer.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/zip/zip-writer.ts')>();
  return { ...real, zipSize: (entries: Parameters<typeof real.zipSize>[0]) => {
    if (zipLimit.over) throw new real.ZipTooLargeError('bytes');
    return real.zipSize(entries);
  }, zipStream: (entries: Parameters<typeof real.zipStream>[0]) => { zipLimit.streams++; return real.zipStream(entries); } };
});
const { zipSize } = await import('../src/zip/zip-writer.ts');

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const brief = { goal: 'Lancio app', message: '', formats: ['instagram-post-1x1', 'web-banner-300x250'], durationSec: 10, assets: [], notes: '' };
const VIDEO = Buffer.from('fake mp4 bytes '.repeat(200));
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const DAY = 24 * 60 * 60 * 1000;

let dir: string;
let app: FastifyInstance;
let p: PlatformDb;
let clock: number;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ms-downloads-')); clock = Date.now(); zipLimit.over = false; zipLimit.streams = 0; });
afterEach(async () => { await app?.close(); try { p?.close(); } catch { /* the app closed it */ } rmSync(dir, { recursive: true, force: true }); });

async function boot() {
  const key = randomBytes(32);
  p = openPlatformDb(dir);
  const acc = new Accounts(p, key);
  const wss = new Workspaces(p, dir);
  const host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key, now: () => clock,
    baseDeps: { git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [], sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [] },
  });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: () => {} });
  const admin = (await acc.acceptInvite(acc.createInvite({ email: 'a@x.test', isAdmin: true, createdBy: null }).token, { name: 'Boss', password: PW })).user;
  const ws = wss.create('A', admin.id);
  const user = async (email: string, role: 'member' | 'viewer') => {
    const u = (await acc.acceptInvite(acc.createInvite({ email, isAdmin: false, createdBy: null }).token, { name: email, password: PW })).user;
    wss.setMember(ws.id, u.id, role, { isServerAdmin: true });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: '10.3.0.1' });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    return (method: 'GET' | 'HEAD' | 'POST', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
      app.inject({ method, url, payload: payload as object, headers: { cookie, ...headers } });
  };
  const member = await user('ann@x.test', 'member');
  const viewer = await user('vic@x.test', 'viewer');
  const w = `/api/w/${ws.id}`;
  const project = async (name: string, slug: string) => {
    expect((await member('POST', `${w}/projects`, { name })).statusCode).toBeLessThan(300);
    const created = await member('POST', `${w}/projects/${slug}/creatives`, { title: 'Promo Autunno', brief, generate: false });
    expect(created.statusCode, created.body).toBeLessThan(300);
    const c = (created.json() as { slug: string }).slug;
    // A version with two files, as an older (legacy) version records them: exported as they are, nothing rendered.
    const cs = new CreativeStore(join(dir, 'workspaces', ws.id, 'projects', slug));
    mkdirSync(cs.outputsDir(c, 1), { recursive: true });
    writeFileSync(join(cs.outputsDir(c, 1), 'instagram-post-1x1.mp4'), VIDEO);
    writeFileSync(join(cs.outputsDir(c, 1), 'web-banner-300x250.png'), PNG);
    await cs.appendVersion(c, { n: 1, commit: null, sessionId: null, status: 'complete', createdAt: new Date().toISOString(), request: 'v1', problems: [], tools: [], renderCommand: null, basedOn: null,
      outputs: [
        { format: 'instagram-post-1x1', file: 'instagram-post-1x1.mp4', width: 1080, height: 1080, durationSec: 10, verified: true, preview: null },
        { format: 'web-banner-300x250', file: 'web-banner-300x250.png', width: 300, height: 250, durationSec: null, verified: true, preview: null },
      ] });
    return c;
  };
  const slug = await project('Acme', 'acme');
  const exportUrl = `${w}/projects/acme/creatives/${slug}/versions/1/export`;
  const dl = (id: string, rest = '', s = 'acme') => `${w}/projects/${s}/downloads/${id}${rest}`;
  return { ws, w, member, viewer, slug, project, exportUrl, dl, audit: new AuditLog(p) };
}

type Answer = { download: ExportDownload; files: Array<{ to: string }> };

describe('export downloads on the platform', () => {
  it('a version export as a member answers a download; its files are served with attachment headers', async () => {
    const { member, exportUrl, dl } = await boot();
    const r = await member('POST', exportUrl, {});
    expect(r.statusCode, r.body).toBe(200);
    const { download } = r.json() as Answer;
    expect(download.id).toMatch(/^[0-9a-f]{16}$/);
    expect(download.files).toEqual(['promo-autunno-instagram-post-1x1-v1.mp4', 'promo-autunno-web-banner-300x250-v1.png']);
    expect(download.expiresAt).toBe(clock + DAY);
    const list = await member('GET', dl(download.id));
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({ id: download.id, expiresAt: download.expiresAt, zipBytes: download.zipBytes,
      files: [{ name: download.files[0], size: VIDEO.length }, { name: download.files[1], size: PNG.length }] });
    const f = await member('GET', dl(download.id, `/files/${encodeURIComponent(download.files[0]!)}`));
    expect(f.statusCode).toBe(200);
    expect(f.rawPayload.equals(VIDEO)).toBe(true);
    expect(f.headers['content-disposition']).toBe(`attachment; filename*=UTF-8''${download.files[0]}`);
    expect(f.headers['x-content-type-options']).toBe('nosniff');
    expect(f.headers['content-security-policy']).toBe('sandbox');
    expect(f.headers['cache-control']).toBe('private, no-store');
    const missing = await member('GET', dl(download.id, '/files/nope.mp4'));
    expect(missing.statusCode).toBe(404);
  });

  it('the zip of a two-file export is served with Content-Length = zipSize', async () => {
    const { member, exportUrl, dl } = await boot();
    const { download } = (await member('POST', exportUrl, {})).json() as Answer;
    const sizes = [{ name: download.files[0]!, size: VIDEO.length }, { name: download.files[1]!, size: PNG.length }];
    expect(download.zipBytes).toBe(zipSize(sizes));
    const z = await member('GET', dl(download.id, '/zip'));
    expect(z.statusCode).toBe(200);
    expect(Number(z.headers['content-length'])).toBe(download.zipBytes);
    expect(z.rawPayload.length).toBe(download.zipBytes);
    expect(z.headers['content-disposition']).toBe(`attachment; filename*=UTF-8''promo-autunno-${exportDate(new Date())}.zip`);
    expect(z.headers['content-type']).toBe('application/zip');
    expect(z.headers['cache-control']).toBe('private, no-store');
    const file = join(dir, 'got.zip');
    writeFileSync(file, z.rawPayload);
    const d = await readZipDirectory(file, { maxBytes: 1 << 20, maxEntries: 10 });
    expect(d.items.map((i) => i.path.join('/'))).toEqual(download.files);
  });

  it('a Range request on a file is 206', async () => {
    const { member, exportUrl, dl } = await boot();
    const { download } = (await member('POST', exportUrl, {})).json() as Answer;
    const r = await member('GET', dl(download.id, `/files/${download.files[0]}`), undefined, { range: 'bytes=5-9' });
    expect(r.statusCode).toBe(206);
    expect(r.headers['content-range']).toBe(`bytes 5-9/${VIDEO.length}`);
    expect(r.rawPayload.equals(VIDEO.subarray(5, 10))).toBe(true);
    expect(r.headers['content-disposition']).toMatch(/^attachment; /);
  });

  it('a name is decoded once: an encoded traversal is 404, an encoded nested name of the download is 200', async () => {
    const { ws, member, exportUrl, dl } = await boot();
    const { download } = (await member('POST', exportUrl, {})).json() as Answer;
    // A store pack writes subfolders: a nested file of the download, listed as `a/b/c.png`.
    const staged = join(dir, 'downloads', ws.id, download.id);
    mkdirSync(join(staged, 'a', 'b'), { recursive: true });
    writeFileSync(join(staged, 'a', 'b', 'c.png'), PNG);
    expect(((await member('GET', dl(download.id))).json() as { files: Array<{ name: string }> }).files.map((f) => f.name)).toContain('a/b/c.png');
    const nested = await member('GET', dl(download.id, '/files/a%2Fb%2Fc.png'));
    expect(nested.statusCode).toBe(200);
    expect(nested.rawPayload.equals(PNG)).toBe(true);
    expect(nested.headers['content-disposition']).toBe(`attachment; filename*=UTF-8''c.png`);
    // `%252F` would be `%2F` again if anything decoded twice: never the nested file.
    expect((await member('GET', dl(download.id, '/files/a%252Fb%252Fc.png'))).statusCode).toBe(404);
    for (const bad of ['..%2Fx', '%2e%2e%2Fmeta.json', 'meta.json', '..%2F..%2F..%2Fplatform.db', `%2e%2e%2F${download.id}%2F${download.files[0]}`]) {
      const r = await member('GET', dl(download.id, `/files/${bad}`));
      expect(r.statusCode, bad).toBe(404);
    }
  });

  it('a file with a long name downloads: no 414 (decision 2245)', async () => {
    const { ws, member, exportUrl, dl } = await boot();
    const { download } = (await member('POST', exportUrl, {})).json() as Answer;
    const name = `${'spot-autunno-instagram-reel-'.repeat(8)}finale.png`;
    writeFileSync(join(dir, 'downloads', ws.id, download.id, name), PNG);
    const r = await member('GET', dl(download.id, `/files/${encodeURIComponent(name)}`));
    expect(r.statusCode).toBe(200);
    expect(r.rawPayload.equals(PNG)).toBe(true);
  });

  it('a range outside the file is 416; HEAD on a file answers its headers only', async () => {
    const { member, exportUrl, dl } = await boot();
    const { download } = (await member('POST', exportUrl, {})).json() as Answer;
    const url = dl(download.id, `/files/${download.files[0]}`);
    const r = await member('GET', url, undefined, { range: `bytes=${VIDEO.length}-` });
    expect(r.statusCode).toBe(416);
    expect(r.headers['content-range']).toBe(`bytes */${VIDEO.length}`);
    const tail = await member('GET', url, undefined, { range: 'bytes=-4' });
    expect(tail.statusCode).toBe(206);
    expect(tail.rawPayload.equals(VIDEO.subarray(VIDEO.length - 4))).toBe(true);
    const head = await member('HEAD', url);
    expect(head.statusCode).toBe(200);
    expect(Number(head.headers['content-length'])).toBe(VIDEO.length);
    expect(head.rawPayload.length).toBe(0);
  });

  it('HEAD on the zip answers its size and never builds the zip', async () => {
    const { member, exportUrl, dl } = await boot();
    const { download } = (await member('POST', exportUrl, {})).json() as Answer;
    const head = await member('HEAD', dl(download.id, '/zip'));
    expect(head.statusCode).toBe(200);
    expect(Number(head.headers['content-length'])).toBe(download.zipBytes);
    expect(head.headers['content-disposition']).toMatch(/\.zip$/);
    expect(head.rawPayload.length).toBe(0);
    expect(zipLimit.streams).toBe(0);
    expect((await member('GET', dl(download.id, '/zip'))).statusCode).toBe(200);
    expect(zipLimit.streams).toBe(1);
  });

  it('destination in the body is ignored', async () => {
    const { ws, member, exportUrl } = await boot();
    const outside = join(dir, 'outside');
    const r = await member('POST', exportUrl, { destination: outside });
    expect(r.statusCode, r.body).toBe(200);
    const { download } = r.json() as Answer;
    expect(existsSync(outside)).toBe(false);
    expect(readdirSync(join(dir, 'downloads', ws.id))).toEqual([download.id]);
    const staged = readdirSync(join(dir, 'downloads', ws.id, download.id)).filter((n) => n !== 'meta.json').sort();
    expect(staged).toEqual(download.files);
  });

  it('an export answer and a finished job\'s info contain no <dataDir> substring (only download-relative names)', async () => {
    const { w, member, slug, exportUrl } = await boot();
    const sync = await member('POST', exportUrl, {});
    expect(sync.statusCode, sync.body).toBe(200);
    expect(sync.body).not.toContain(dir);
    expect(sync.json()).not.toHaveProperty('destination');
    expect((sync.json() as { files: string[] }).files).toEqual((sync.json() as Answer).download.files);
    const started = await member('POST', `${w}/projects/acme/creatives/${slug}/export`, { picks: { 'instagram-post-1x1': 1, 'web-banner-300x250': 1 }, background: true });
    expect(started.statusCode, started.body).toBe(200);
    const id = (started.json() as { job: JobSummary }).job.id;
    let done: JobSummary | undefined;
    for (let i = 0; i < 200 && done?.state !== 'succeeded'; i++) {
      done = ((await member('GET', `${w}/jobs`)).json() as JobSummary[]).find((j) => j.id === id);
      if (done?.state === 'failed') throw new Error(done.error);
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(done?.state).toBe('succeeded');
    // The job's export info (its `key` is every job's own concern: it names the workspace root for all job kinds).
    expect(JSON.stringify(done!.export)).not.toContain(dir);
    expect(done!.export).not.toHaveProperty('destination');
    expect(done!.export!.files).toEqual(done!.export!.download!.files);
  });

  it('a viewer is 403 on export and on download', async () => {
    const { member, viewer, exportUrl, dl } = await boot();
    const refused = await viewer('POST', exportUrl, {});
    expect(refused.statusCode).toBe(403);
    expect(refused.json().code).toBe('role');
    const { download } = (await member('POST', exportUrl, {})).json() as Answer;
    for (const rest of ['', `/files/${download.files[0]}`, '/zip']) {
      const r = await viewer('GET', dl(download.id, rest));
      expect(r.statusCode, rest).toBe(403);
    }
  });

  it("another project's slug on a download id is 404", async () => {
    const { member, exportUrl, dl, project } = await boot();
    await project('Beta', 'beta');
    const { download } = (await member('POST', exportUrl, {})).json() as Answer;
    for (const rest of ['', `/files/${download.files[0]}`, '/zip']) {
      const r = await member('GET', dl(download.id, rest, 'beta'));
      expect(r.statusCode, rest).toBe(404);
      expect(r.json().code).toBe('download-expired');
    }
    expect((await member('GET', dl('0123456789abcdef'))).json().code).toBe('download-expired');
    expect((await member('GET', dl('not-an-id'))).statusCode).toBe(404);
  });

  it('after 24 h (clock) the download is 404 download-expired and the sweep removed it', async () => {
    const { ws, member, exportUrl, dl } = await boot();
    const { download } = (await member('POST', exportUrl, {})).json() as Answer;
    clock += DAY - 1;
    expect((await member('GET', dl(download.id))).statusCode).toBe(200);
    clock += 1;
    for (const rest of ['', `/files/${download.files[0]}`, '/zip']) {
      const r = await member('GET', dl(download.id, rest));
      expect(r.statusCode, rest).toBe(404);
      expect(r.json().code).toBe('download-expired');
      expect(r.json().error).toBe('Il download è scaduto: esporta di nuovo');
    }
    expect(existsSync(join(dir, 'downloads', ws.id, download.id))).toBe(true);
    expect(await sweepDownloads(dir, () => clock)).toBe(1);
    expect(existsSync(join(dir, 'downloads', ws.id, download.id))).toBe(false);
  });

  it('an export over the zip limit answers zipBytes: null', async () => {
    const { member, exportUrl, dl } = await boot();
    zipLimit.over = true;
    const { download } = (await member('POST', exportUrl, {})).json() as Answer;
    expect(download.zipBytes).toBeNull();
    expect((await member('GET', dl(download.id))).json().zipBytes).toBeNull();
    const z = await member('GET', dl(download.id, '/zip'));
    expect(z.statusCode).toBe(409);
    expect(z.json().code).toBe('download-zip-too-large');
    // The files one by one still work.
    expect((await member('GET', dl(download.id, `/files/${download.files[1]}`))).statusCode).toBe(200);
  });

  it('export.created and export.downloaded are in the audit with no token, no path of the server', async () => {
    const { ws, w, member, slug, exportUrl, dl, audit } = await boot();
    const { download } = (await member('POST', exportUrl, {})).json() as Answer;
    // A background export: the job's outcome carries its download, and the job's end writes the audit.
    const started = await member('POST', `${w}/projects/acme/creatives/${slug}/export`, { picks: { 'web-banner-300x250': 1 }, background: true });
    expect(started.statusCode, started.body).toBe(200);
    const jobId = (started.json() as { job: JobSummary }).job.id;
    let job: JobSummary | undefined;
    for (let i = 0; i < 200 && job?.state !== 'succeeded'; i++) {
      job = ((await member('GET', `${w}/jobs`)).json() as JobSummary[]).find((j) => j.id === jobId);
      if (job?.state === 'failed') throw new Error(job.error ?? 'export job failed');
      if (job?.state !== 'succeeded') await new Promise((r) => setTimeout(r, 25));
    }
    const jobDownload = job!.export!.download!;
    expect(jobDownload.files).toEqual(['promo-autunno-web-banner-300x250-v1.png']);
    expect(jobDownload.zipBytes).toBe(zipSize([{ name: jobDownload.files[0]!, size: PNG.length }]));

    expect((await member('GET', dl(download.id, `/files/${download.files[0]}`))).statusCode).toBe(200);
    expect((await member('GET', dl(download.id, '/zip'))).statusCode).toBe(200);
    // A later part of a file (a resumed download) is not a new download; the list is not one either.
    expect((await member('GET', dl(download.id, `/files/${download.files[0]}`), undefined, { range: 'bytes=10-' })).statusCode).toBe(206);
    expect((await member('GET', dl(download.id, `/files/${download.files[0]}`), undefined, { range: 'bytes=0-' })).statusCode).toBe(206);
    await member('GET', dl(download.id));

    const entries = audit.query({}).entries.filter((e) => e.workspaceId === ws.id);
    const created = entries.filter((e) => e.action === 'export.created');
    expect(created).toHaveLength(2);
    expect(created.map((e) => e.actorLabel)).toEqual(['ann@x.test', 'ann@x.test']);
    expect(created.map((e) => e.details)).toEqual(expect.arrayContaining([
      { project: 'acme', creative: slug, download: download.id, files: download.files, bytes: VIDEO.length + PNG.length },
      { project: 'acme', creative: slug, download: jobDownload.id, files: jobDownload.files, bytes: PNG.length },
    ]));
    const downloaded = entries.filter((e) => e.action === 'export.downloaded');
    expect(downloaded.map((e) => e.details)).toEqual(expect.arrayContaining([
      { project: 'acme', download: download.id, file: download.files[0], status: 200 },
      { project: 'acme', download: download.id, file: 'zip', status: 200 },
      { project: 'acme', download: download.id, file: download.files[0], status: 206 },
    ]));
    expect(downloaded).toHaveLength(3);
    const text = JSON.stringify([...created, ...downloaded]);
    expect(text).not.toContain(dir);
    expect(text).not.toContain('downloads/');
    expect(text).not.toMatch(/cookie|token|session/i);
  });

  it('the download folder is outside every mirrored unit', async () => {
    const { ws, member, exportUrl } = await boot();
    const { download } = (await member('POST', exportUrl, {})).json() as Answer;
    const { StorageService } = await import('../src/platform/storage/storage-service.ts');
    const svc = Object.create(StorageService.prototype) as { dataDir: string; units: Map<string, unknown>; forgotten: Set<string>; unitOf(path: string): unknown };
    svc.dataDir = dir; svc.units = new Map(); svc.forgotten = new Set();
    const staged = join(dir, 'downloads', ws.id, download.id);
    expect(existsSync(staged)).toBe(true);
    expect(svc.unitOf(staged)).toBeNull();
    expect(svc.unitOf(join(staged, download.files[0]!))).toBeNull();
    expect(svc.unitOf(join(dir, 'workspaces', ws.id, 'projects', 'acme', 'x'))).not.toBeNull();
  });
});

describe('the download area', () => {
  it('an exported file named meta.json becomes meta-2.json: the download\'s own meta.json is never overwritten', async () => {
    const creativeDir = join(dir, 'creative');
    mkdirSync(join(creativeDir, 'outputs', 'v1'), { recursive: true });
    writeFileSync(join(creativeDir, 'outputs', 'v1', 'f.json'), '{"lottie":true}');
    const area = new DownloadArea(join(dir, 'downloads', 'ws'), () => clock);
    const { id, dir: folder } = area.allocate({ project: 'acme', creative: 'c', title: 'T', date: '2026-12-12' });
    const version = { n: 1, commit: null, sessionId: null, status: 'complete' as const, createdAt: '', request: '', problems: [], tools: [], renderCommand: null, basedOn: null,
      outputs: [{ format: 'f', file: 'f.json', width: 1, height: 1, durationSec: null, verified: true, preview: null }] };
    await exportVersion({ creativeDir, version, destination: folder, slug: 'c', pattern: 'meta' });
    const { download } = await area.finish(id);
    expect(download.files).toEqual(['meta-2.json']);
    expect(readFileSync(join(folder, 'meta-2.json'), 'utf8')).toBe('{"lottie":true}');
    expect(area.info(id)).toMatchObject({ project: 'acme', title: 'T' });
  });

  it('testDownloads() without a root leaves nothing in the OS temp folder once the file is done', async () => {
    const area = testDownloads();
    expect(area.root.startsWith(tmpdir())).toBe(true);
    area.allocate();
    expect(existsSync(area.root)).toBe(true);
    cleanTestDownloads(); // what the helper's afterAll runs
    expect(existsSync(area.root)).toBe(false);
  });
});
