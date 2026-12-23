// @vitest-environment node
/**
 * Service API phase 1, Task 8 (spec §7): true deletion through the façade. A runner the test drives (never a real Claude)
 * makes the creatives and copies the client's picture into its composition and work folders; a fake render engine writes the
 * renders; the export lands in the download area; the bucket is an in-memory object store. After a purge, no file of the
 * project, no download and no blob holds the picture's bytes.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scaledSize, type JobSummary } from '@motion-studio/shared';
import { noteCoreTemp } from '../src/core-temps.ts';
import { parseStudioBlock } from '../src/creatives/prompt.ts';
import { Git } from '../src/git.ts';
import type { JobQueue } from '../src/jobs/job-queue.ts';
import { NoMediaTools } from '../src/media/media-tools.ts';
import type { PurgeStep } from '../src/purge/purge.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { ServerJobGate } from '../src/platform/server-job-gate.ts';
import { StorageService } from '../src/platform/storage/storage-service.ts';
import { ServiceClients } from '../src/platform/svc/clients.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import type { RenderCompositionOptions, RenderEngine, RenderResult } from '../src/render/renderer.ts';
import { ControlledRunner, type ControlledRun } from './helpers/controlled-runner.ts';
import { MemoryObjectStore } from './helpers/memory-object-store.ts';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 30_000 });

const PW = 'correct horse battery';
/** The client's picture (a patient's, say): its bytes must be nowhere after the purge. */
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000020000000308060000009d74667a0000000d4944415478da63f8cfc0f01f0005000201a0d3d6c40000000049454e44ae426082', 'hex');
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const PNG_SHA = sha(PNG);

let dir: string;
let key: Buffer;
let p: PlatformDb;
let app: FastifyInstance;
let host: WorkspaceHost;
let runner: ControlledRunner;
let store: MemoryObjectStore;
let storage: StorageService;
let coreQueue: JobQueue | null;
let errors: unknown[];
let n = 0;
/** A step that throws once, as a crash there would (the purge's journal keeps what was done). */
let crashAt: PurgeStep | null;

const fakeEngine = {
  info: async () => ({ kind: 'injected' }),
  provider: async () => { throw new Error('not used'); },
  frames: async () => ({ frames: [], errors: [] }),
  render: async (o: Omit<RenderCompositionOptions, 'provider'>): Promise<RenderResult> => {
    const still = !(o.composition.duration > 0);
    const temp = join(dirname(o.out), `.${basename(o.out)}.render-${randomBytes(6).toString('hex')}.tmp`);
    noteCoreTemp(temp);
    const size = still ? { width: o.composition.width, height: o.composition.height } : scaledSize(o.composition, o.short);
    const body = `PNG render of ${o.format.id} ${randomBytes(32).toString('hex')}`;
    await writeFile(temp, body);
    await rename(temp, o.out);
    return { file: o.out, sha256: sha(Buffer.from(body)), ...size, durationSec: still ? null : o.composition.duration, frames: 1, encoder: null, audio: false, warnings: [] };
  },
} as unknown as RenderEngine;

/** Builds the server on `dir` (again after a close: a restart on the same data and bucket). */
async function boot(): Promise<void> {
  runner = new ControlledRunner();
  coreQueue = null;
  p = openPlatformDb(dir);
  const git = new Git();
  storage = new StorageService({ store, dataDir: dir, git, log: () => {}, debounceMs: 3_600_000, scanIntervalMs: 3_600_000, gcIntervalMs: 3_600_000 });
  host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key, jobGate: new ServerJobGate({ store: p }), storage,
    baseDeps: {
      git, runner, doctor: async () => [], sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
      onQueue: (q) => { coreQueue = q; },
      render: fakeEngine, media: NoMediaTools, mcpCommand: [process.execPath, join(dir, 'never-started-mcp.mjs')],
      providerHttp: { fetch: (async () => new Response('no', { status: 404 })) as unknown as typeof fetch, lookup: async () => [{ address: '93.184.216.34', family: 4 as const }] },
      fontsHttp: { fetch: async () => new Response('no', { status: 404 }) },
    },
  });
  app = await buildPlatformApp({
    dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, storage, log: () => {}, logError: (e) => { errors.push(e); },
    purgeAfterStep: async (step) => { if (step === crashAt) { crashAt = null; throw new Error(`crash after ${step}`); } },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
}

async function shutdown(): Promise<void> {
  for (const r of runner.runs) r.end();
  await app?.close();
  p?.close();
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-svc-purge-'));
  key = randomBytes(32);
  store = new MemoryObjectStore();
  errors = [];
  crashAt = null;
  await boot();
});
afterEach(async () => {
  await shutdown();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const multipart = (fields: Record<string, string>, file: { name: string; type: string; bytes: Buffer }) => {
  const boundary = `----t${randomBytes(6).toString('hex')}`;
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`), file.bytes, Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
};

async function setup() {
  const acc = new Accounts(p, key);
  const { token } = acc.createInvite({ email: `u${++n}@x.test`, isAdmin: true, createdBy: null });
  const user = (await acc.acceptInvite(token, { name: 'N', password: PW })).user;
  const ws = new Workspaces(p, dir).create('A', user.id).id;
  const clients = new ServiceClients(p.db, key);
  const made = clients.create(ws, 'Trion', user.id, null);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: user.email, password: PW } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  return { ws, clientId: made.client.id, key: made.key, cookie };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const svcOf = (k: string) => (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method, url: `/api/svc/v1${url}`, headers: { authorization: `Bearer ${k}`, ...headers }, ...(payload !== undefined ? { payload: payload as object } : {}) });
type Who = ReturnType<typeof svcOf>;

const slugOf = (publicId: string) => (p.db.prepare('SELECT project_slug FROM service_objects WHERE public_id = ?').get(publicId) as { project_slug: string }).project_slug;
const internalOf = (publicId: string) => (p.db.prepare('SELECT internal_id FROM service_objects WHERE public_id = ?').get(publicId) as { internal_id: string }).internal_id;
const projectDirOf = (ws: string, projectId: string) => join(dir, 'workspaces', ws, 'projects', slugOf(projectId));

/** Every file under `root` whose bytes hash to `hash` (git's own folder included: its objects are files too). */
function filesWith(root: string, hash: string): string[] {
  const out: string[] = [];
  const visit = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const abs = join(d, e.name);
      if (e.isDirectory()) visit(abs);
      else if (e.isFile() && sha(readFileSync(abs)) === hash) out.push(abs);
    }
  };
  if (existsSync(root)) visit(root);
  return out;
}

const settled = async (who: Who, jobId: string) => {
  let view: Record<string, any> = {};
  await vi.waitFor(async () => {
    const r = await who('GET', `/jobs/${jobId}`);
    expect(r.statusCode, r.body).toBe(200);
    view = r.json();
    expect(['queued', 'running']).not.toContain(view.status);
  }, { timeout: 30_000, interval: 1500 });
  return view;
};

/** The run writes one still composition per format, a copy of the picture in each composition and in the work folder. */
const finishWithCopies = (run: ControlledRun) => {
  const block = parseStudioBlock(run.req.prompt)!;
  for (const f of block.formats) {
    const d = join(run.req.cwd, f.compositionDir!);
    mkdirSync(join(d, 'assets'), { recursive: true });
    writeFileSync(join(d, 'assets', 'photo.png'), PNG);
    writeFileSync(join(d, 'composition.json'), JSON.stringify({ $schema: 'motion-studio/composition@1', width: f.width, height: f.height, fps: 30, duration: 0, background: '#112233', fonts: [], scenes: [], tracks: [] }));
    const creativeDir = d.slice(0, d.lastIndexOf(`${'/'}outputs${'/'}`));
    mkdirSync(join(creativeDir, 'work'), { recursive: true });
    writeFileSync(join(creativeDir, 'work', 'picture-copy.png'), PNG);
  }
  run.emit({ kind: 'usage', live: false, tokens: { input: 10, output: 100, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.01 });
  run.finish({ write: false });
};

async function makeAll(s: Setup, ref: string, opts: { export?: boolean } = {}) {
  const A = svcOf(s.key);
  const projectId = (await A('POST', '/projects', { externalRef: `p-${ref}`, name: `Project ${ref}` })).json().projectId as string;
  const up = multipart({ externalRef: `a-${ref}` }, { name: 'patient.png', type: 'image/png', bytes: PNG });
  const added = await app.inject({ method: 'POST', url: `/api/svc/v1/projects/${projectId}/assets`, headers: { authorization: `Bearer ${s.key}`, ...up.headers }, payload: up.payload });
  expect(added.statusCode, added.body).toBe(201);
  const assetId = added.json().assetId as string;
  const r = await A('POST', `/projects/${projectId}/creatives`, { externalRef: `c-${ref}`, kind: 'single', brief: 'A poster', assetIds: [assetId] });
  expect(r.statusCode, r.body).toBe(201);
  const { creativeId, jobId } = r.json() as { creativeId: string; jobId: string };
  finishWithCopies(await runner.next(runner.runs.length));
  expect(await settled(A, jobId)).toMatchObject({ status: 'done', versionId: `${creativeId}.v1` });
  let exportJob: string | null = null;
  if (opts.export) {
    const started = await A('POST', `/creatives/${creativeId}/export`, { versionId: `${creativeId}.v1` });
    expect(started.statusCode, started.body).toBe(202);
    exportJob = started.json().jobId as string;
    expect(await settled(A, exportJob)).toMatchObject({ status: 'done' });
  }
  return { A, projectId, assetId, creativeId, exportJob, projectDir: projectDirOf(s.ws, projectId) };
}

const downloadsOf = (ws: string) => (existsSync(join(dir, 'downloads', ws)) ? readdirSync(join(dir, 'downloads', ws)).filter((x) => /^[0-9a-f]{16}$/.test(x)) : []);
const outboxOf = (clientId: string) => (p.db.prepare('SELECT type, body FROM svc_outbox WHERE client_id = ? ORDER BY created_at').all(clientId) as Array<{ type: string; body: string }>)
  .map((r) => ({ type: r.type, ...JSON.parse(r.body) as Record<string, unknown> }));
const blobKeys = (prefix: string) => store.keys().filter((k) => k.startsWith(prefix) && k.includes('/blobs/'));

describe('true deletion', () => {
  it('purges every copy, output, download and blob of an asset', async () => {
    const s = await setup();
    const { A, projectId, assetId, creativeId, projectDir } = await makeAll(s, 'one', { export: true });
    const prefix = `workspaces/${s.ws}/projects/${slugOf(projectId)}/`;
    expect(filesWith(projectDir, PNG_SHA).length).toBeGreaterThanOrEqual(3);
    expect(existsSync(join(projectDir, 'creatives', internalOf(creativeId), 'outputs', 'v1'))).toBe(true);
    expect(downloadsOf(s.ws)).toHaveLength(1);
    await storage.syncWorkspace(s.ws);
    expect(blobKeys(prefix)).toContain(`${prefix}blobs/${PNG_SHA}`);

    const del = await A('DELETE', `/assets/${assetId}?purge=true`);
    expect(del.statusCode, del.body).toBe(200);
    expect(del.json()).toEqual({ purged: true });

    // No file of the project holds the bytes (git's objects included), and git has no such blob.
    expect(filesWith(projectDir, PNG_SHA)).toEqual([]);
    const oid = execFileSync('git', ['hash-object', '--stdin'], { input: PNG }).toString().trim();
    expect(() => execFileSync('git', ['cat-file', '-e', oid], { cwd: projectDir, stdio: 'pipe' })).toThrow();
    // The version that used it lost its outputs, and says so; the download of its export is gone; the bucket has no blob.
    const cdir = join(projectDir, 'creatives', internalOf(creativeId));
    expect(existsSync(join(cdir, 'outputs', 'v1'))).toBe(false);
    expect(JSON.parse(readFileSync(join(cdir, 'versions.json'), 'utf8')).versions[0]).toMatchObject({ n: 1, assetRemoved: true });
    expect(downloadsOf(s.ws)).toEqual([]);
    expect(blobKeys(prefix).filter((k) => k.endsWith(PNG_SHA))).toEqual([]);
    for (const k of blobKeys(prefix)) expect(sha((await store.get(k))!)).not.toBe(PNG_SHA);
    // The event, and an audit line with ids only (never the file name the client gave).
    const event = outboxOf(s.clientId).find((e) => e.type === 'asset.purged');
    expect(event).toMatchObject({ type: 'asset.purged', assetId, projectId, externalRef: 'a-one' });
    const audit = p.db.prepare("SELECT target, details_json FROM audit_log WHERE action = 'asset.purged'").all() as Array<{ target: string; details_json: string }>;
    expect(audit).toHaveLength(1);
    expect(audit[0]!.target).toBe(assetId);
    expect(JSON.stringify(audit)).not.toContain('patient');

    // Asked again: purged. Its ref is not reusable. The version cannot be exported again; the project lists no asset.
    expect((await A('DELETE', `/assets/${assetId}`)).json().error.code).toBe('purged');
    expect((await A('DELETE', `/assets/${assetId}`)).statusCode).toBe(410);
    const up = multipart({ externalRef: 'a-one' }, { name: 'again.png', type: 'image/png', bytes: PNG });
    const again = await app.inject({ method: 'POST', url: `/api/svc/v1/projects/${projectId}/assets`, headers: { authorization: `Bearer ${s.key}`, ...up.headers }, payload: up.payload });
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json().error.message).toMatch(/purged/);
    const exp = await A('POST', `/creatives/${creativeId}/export`, { versionId: `${creativeId}.v1` });
    expect(exp.statusCode, exp.body).toBe(409);
    expect((await A('GET', `/projects/${projectId}/assets`)).json().assets).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('a blob another project still uses is kept', async () => {
    const s = await setup();
    const one = await makeAll(s, 'one');
    const two = await makeAll(s, 'two');
    await storage.syncWorkspace(s.ws);
    const prefixTwo = `workspaces/${s.ws}/projects/${slugOf(two.projectId)}/`;
    expect((await one.A('DELETE', `/assets/${one.assetId}`)).statusCode).toBe(200);
    expect(filesWith(one.projectDir, PNG_SHA)).toEqual([]);
    expect(blobKeys(`workspaces/${s.ws}/projects/${slugOf(one.projectId)}/`).filter((k) => k.endsWith(PNG_SHA))).toEqual([]);
    // The other project keeps its asset, its copies and its blob.
    expect(filesWith(two.projectDir, PNG_SHA).length).toBeGreaterThanOrEqual(3);
    expect(store.keys()).toContain(`${prefixTwo}blobs/${PNG_SHA}`);
  });

  it('a purge resumes after a restart', async () => {
    const s = await setup();
    const { A, assetId, projectDir } = await makeAll(s, 'one');
    crashAt = 'remove-copies';
    const del = await A('DELETE', `/assets/${assetId}`);
    expect(del.statusCode).toBe(500);
    expect(errors.map(String).join('\n')).toContain('crash after remove-copies');
    errors = [];
    // Cut after the copies went: the asset answers as live still (nothing claimed done), the journal is kept.
    expect(readdirSync(join(dir, 'purges', s.ws)).filter((f) => f.startsWith('purge-'))).toHaveLength(1);
    await shutdown();
    await boot();
    const B = svcOf(s.key);
    await vi.waitFor(async () => expect((await B('DELETE', `/assets/${assetId}`)).statusCode).toBe(410), { timeout: 30_000, interval: 500 });
    expect(filesWith(projectDir, PNG_SHA)).toEqual([]);
    expect(readdirSync(join(dir, 'purges', s.ws)).filter((f) => f.startsWith('purge-'))).toEqual([]);
    expect(outboxOf(s.clientId).filter((e) => e.type === 'asset.purged')).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it('a project purge leaves no folder, no bucket unit, no trash entry', async () => {
    const s = await setup();
    const { A, projectId, assetId, creativeId, projectDir } = await makeAll(s, 'one', { export: true });
    await storage.syncWorkspace(s.ws);
    const prefix = `workspaces/${s.ws}/projects/${slugOf(projectId)}/`;
    expect(store.keys().some((k) => k.startsWith(prefix))).toBe(true);
    const del = await A('DELETE', `/projects/${projectId}`);
    expect(del.statusCode, del.body).toBe(200);
    expect(existsSync(projectDir)).toBe(false);
    expect(store.keys().filter((k) => k.startsWith(prefix))).toEqual([]);
    expect((p.db.prepare('SELECT COUNT(*) AS n FROM project_trash').get() as { n: number }).n).toBe(0);
    expect(existsSync(join(dir, 'trash')) ? readdirSync(join(dir, 'trash'), { recursive: true }) : []).toEqual([]);
    expect(downloadsOf(s.ws)).toEqual([]);
    for (const id of [projectId, assetId, creativeId]) {
      const kind = id.startsWith('p_') ? 'projects' : id.startsWith('a_') ? 'assets' : 'creatives';
      if (kind !== 'assets') expect((await A('GET', `/${kind}/${id}`)).statusCode, id).toBe(410);
    }
    expect(outboxOf(s.clientId).find((e) => e.type === 'project.purged')).toMatchObject({ projectId, externalRef: 'p-one' });
    expect((await A('POST', '/projects', { externalRef: 'p-one', name: 'Again' })).statusCode).toBe(409);
    // The bucket's next look at the workspace finds no project to bring back.
    await storage.syncWorkspace(s.ws);
    expect(store.keys().filter((k) => k.startsWith(prefix))).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('a creative purge removes its folder, its downloads and its jobs; the library asset stays', async () => {
    const s = await setup();
    const { A, creativeId, exportJob, projectDir } = await makeAll(s, 'one', { export: true });
    const cdir = join(projectDir, 'creatives', internalOf(creativeId));
    // A turn of the creative still running: the purge cancels it before any file goes.
    const turn = await A('POST', `/creatives/${creativeId}/turns`, { instruction: 'Brighter' });
    expect(turn.statusCode, turn.body).toBe(202);
    const run = await runner.next(1);
    await vi.waitFor(() => expect(coreQueue!.list().find((j) => j.id === internalOf(turn.json().jobId as string))?.state).toBe('running'));
    const del = await A('DELETE', `/creatives/${creativeId}`);
    expect(del.statusCode, del.body).toBe(200);
    expect(run.cancelled).toBe(true);
    expect(existsSync(cdir)).toBe(false);
    expect(downloadsOf(s.ws)).toEqual([]);
    expect((await A('GET', `/creatives/${creativeId}`)).statusCode).toBe(410);
    expect((await A('GET', `/jobs/${turn.json().jobId as string}`)).statusCode).toBe(410);
    expect((await A('GET', `/jobs/${exportJob}`)).statusCode).toBe(410);
    expect(outboxOf(s.clientId).find((e) => e.type === 'creative.purged')).toMatchObject({ creativeId, externalRef: 'c-one' });
    // The library asset is the client's own object: it stays.
    expect(filesWith(join(projectDir, 'assets'), PNG_SHA)).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it('revoking a client cancels its running jobs; admins can purge its projects', async () => {
    const s = await setup();
    const A = svcOf(s.key);
    const projectId = (await A('POST', '/projects', { externalRef: 'p-r', name: 'Revoked' })).json().projectId as string;
    const made = await A('POST', `/projects/${projectId}/creatives`, { externalRef: 'c-r', kind: 'single', brief: 'A poster' });
    expect(made.statusCode, made.body).toBe(201);
    await runner.next(0);
    const internal = internalOf(made.json().jobId as string);
    await vi.waitFor(() => expect(coreQueue!.list().find((j) => j.id === internal)?.state).toBe('running'));
    const revoke = await app.inject({ method: 'DELETE', url: `/api/w/${s.ws}/service-clients/${s.clientId}`, headers: { cookie: s.cookie } });
    expect(revoke.statusCode, revoke.body).toBe(200);
    expect(coreQueue!.list().find((j) => j.id === internal)?.state as JobSummary['state']).toBe('cancelled');
    expect(runner.runs[0]!.cancelled).toBe(true);
    // The project stays until an admin purges it.
    const projectDir = projectDirOf(s.ws, projectId);
    expect(existsSync(projectDir)).toBe(true);
    const purge = await app.inject({ method: 'POST', url: `/api/w/${s.ws}/service-clients/${s.clientId}/purge-projects`, headers: { cookie: s.cookie }, payload: {} });
    expect(purge.statusCode, purge.body).toBe(200);
    expect(purge.json()).toEqual({ projects: [{ projectId, status: 'purged' }] });
    expect(existsSync(projectDir)).toBe(false);
    // Asked again (or for that id), it is already purged; another workspace's admin route never reaches it.
    const twice = await app.inject({ method: 'POST', url: `/api/w/${s.ws}/service-clients/${s.clientId}/purge-projects`, headers: { cookie: s.cookie }, payload: { projectIds: [projectId] } });
    expect(twice.json()).toEqual({ projects: [{ projectId, status: 'purged' }] });
    expect((await app.inject({ method: 'POST', url: `/api/w/${s.ws}/service-clients/${s.clientId}/purge-projects`, headers: { cookie: s.cookie }, payload: { projectIds: ['p_nope'] } })).statusCode).toBe(404);
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(errors).toEqual([]);
  });
});
