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
import WebSocket from 'ws';
import type { ServerMessage } from '@motion-studio/shared';
import { scaledSize, type JobSummary } from '@motion-studio/shared';
import { noteCoreTemp } from '../src/core-temps.ts';
import { parseStudioBlock } from '../src/creatives/prompt.ts';
import { Git } from '../src/git.ts';
import type { JobQueue } from '../src/jobs/job-queue.ts';
import { LibraryStore } from '../src/library/library-store.ts';
import { NoMediaTools } from '../src/media/media-tools.ts';
import type { PurgeStep } from '../src/purge/purge.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { ServerJobGate } from '../src/platform/server-job-gate.ts';
import { StorageService } from '../src/platform/storage/storage-service.ts';
import { ServiceClients } from '../src/platform/svc/clients.ts';
import { serverTrashMove } from '../src/platform/server-trash.ts';
import { CreativeSideStateStore } from '../src/creatives/creative-side-state.ts';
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
/** A step a purge waits after until `resumePurge()` (the test acts while the purge runs). */
let pauseAt: PurgeStep | null = null;
let resumePurge: () => void = () => {};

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
    webhooks: { sweepMs: 250 }, purgeRetryBaseMs: 300,
    purgeAfterStep: async (step) => {
      if (step === pauseAt) { pauseAt = null; await new Promise<void>((ok) => { resumePurge = ok; }); }
      if (step === crashAt) { crashAt = null; throw new Error(`crash after ${step}`); }
    },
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
  pauseAt = null;
  compositionInputs = {};
  withPicture = true;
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
/** Inputs a composition takes beside the picture (by file name inside its `assets/`): `null` means no picture at all. */
let compositionInputs: Record<string, Buffer> = {};
let withPicture = true;
const finishWithCopies = (run: ControlledRun) => {
  const block = parseStudioBlock(run.req.prompt)!;
  for (const f of block.formats) {
    const d = join(run.req.cwd, f.compositionDir!);
    mkdirSync(join(d, 'assets'), { recursive: true });
    if (withPicture) writeFileSync(join(d, 'assets', 'photo.png'), PNG);
    for (const [name, bytes] of Object.entries(compositionInputs)) writeFileSync(join(d, 'assets', name), bytes);
    writeFileSync(join(d, 'composition.json'), JSON.stringify({ $schema: 'motion-studio/composition@1', width: f.width, height: f.height, fps: 30, duration: 0, background: '#112233', fonts: [], scenes: [], tracks: [] }));
    const creativeDir = d.slice(0, d.lastIndexOf(`${'/'}outputs${'/'}`));
    mkdirSync(join(creativeDir, 'work'), { recursive: true });
    if (withPicture) writeFileSync(join(creativeDir, 'work', 'picture-copy.png'), PNG);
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


/** A transcript of an agent session, as Claude Code keeps it for --resume: the picture it read, as base64. */
function fakeSession(account: string, folder: string, id: string, cwd: string): string {
  const d = join(dir, 'claude-accounts', account, 'projects', folder);
  mkdirSync(d, { recursive: true });
  const file = join(d, `${id}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: 'user', sessionId: id, cwd, message: { content: [{ type: 'image', source: { type: 'base64', data: PNG.toString('base64') } }] } })}\n`);
  return file;
}
const sessionFolderOf = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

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
    expect(again.json().error.code).toBe('external-ref-taken');
    expect(again.json().error.message).toMatch(/purged/);
    const exp = await A('POST', `/creatives/${creativeId}/export`, { versionId: `${creativeId}.v1` });
    expect(exp.statusCode, exp.body).toBe(409);
    expect(exp.json().error.code).toBe('asset-purged');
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

  it('I2: the asset\'s file removed by hand: its recorded hash still purges every copy (outputs, downloads)', async () => {
    const s = await setup();
    const { A, assetId, projectDir } = await makeAll(s, 'gone', { export: true });
    const meta = JSON.parse((p.db.prepare('SELECT meta FROM service_objects WHERE public_id = ?').get(assetId) as { meta: string }).meta) as { sha256: string };
    expect(meta.sha256).toBe(PNG_SHA);
    rmSync(join(projectDir, 'assets', internalOf(assetId)));
    expect(filesWith(projectDir, PNG_SHA).length).toBeGreaterThan(0);
    expect(downloadsOf(s.ws)).toHaveLength(1);
    const del = await A('DELETE', `/assets/${assetId}`);
    expect(del.statusCode, del.body).toBe(200);
    expect(filesWith(projectDir, PNG_SHA)).toEqual([]);
    expect(downloadsOf(s.ws)).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('M4: a failed purge is tried again by the sweep, without a restart or another DELETE', async () => {
    const s = await setup();
    const { A, assetId, projectDir } = await makeAll(s, 'retry');
    crashAt = 'remove-outputs';
    expect((await A('DELETE', `/assets/${assetId}`)).statusCode).toBe(500);
    // The sweep (every 250 ms here) runs it again once its backoff (300 ms here) is over.
    await vi.waitFor(() => expect(outboxOf(s.clientId).filter((e) => e.type === 'asset.purged')).toHaveLength(1), { timeout: 20_000, interval: 200 });
    expect(filesWith(projectDir, PNG_SHA)).toEqual([]);
    expect(readdirSync(join(dir, 'purges', s.ws)).filter((f) => f.startsWith('purge-'))).toEqual([]);
    expect((await A('DELETE', `/assets/${assetId}`)).statusCode).toBe(410);
    expect(errors.map(String).join('\n')).toContain('purge step remove-outputs failed');
    errors = [];
  });

  it('a purge resumes after a restart', async () => {
    const s = await setup();
    const { A, assetId, projectDir } = await makeAll(s, 'one');
    crashAt = 'remove-copies';
    const del = await A('DELETE', `/assets/${assetId}`);
    expect(del.statusCode).toBe(500);
    expect(errors.map(String).join('\n')).toContain('purge step remove-copies failed');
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
    const reused = await A('POST', '/projects', { externalRef: 'p-one', name: 'Again' });
    expect(reused.statusCode).toBe(409);
    expect(reused.json().error.code).toBe('external-ref-taken');
    // The bucket's next look at the workspace finds no project to bring back.
    await storage.syncWorkspace(s.ws);
    expect(store.keys().filter((k) => k.startsWith(prefix))).toEqual([]);
    expect(errors).toEqual([]);
  });

  /** Every text the platform keeps of the workspace: audit, agent runs, usage, service objects. */
  const recordsOf = (ws: string): string => JSON.stringify([
    p.db.prepare('SELECT target, details_json FROM audit_log WHERE workspace_id = ?').all(ws),
    p.db.prepare('SELECT project, creative, error FROM agent_runs WHERE workspace_id = ?').all(ws),
    p.db.prepare('SELECT project FROM workspace_usage WHERE workspace_id = ?').all(ws),
    p.db.prepare('SELECT project_slug, internal_id FROM service_objects WHERE workspace_id = ?').all(ws),
    p.db.prepare('SELECT body FROM svc_outbox WHERE client_id IN (SELECT client_id FROM service_objects WHERE workspace_id = ?)').all(ws),
  ]);
  /** Records of the project as the core writes them: an agent command quoting the brief, a run, a cost. */
  const seedRecords = (ws: string, slug: string, creative: string, asset: string) => {
    p.db.prepare("INSERT INTO audit_log (at, actor_type, actor_label, workspace_id, action, target, details_json) VALUES (?, 'agent', 'Claude', ?, 'agent.tool', ?, ?)")
      .run(Date.now(), ws, `${slug}/${creative}`, JSON.stringify({ jobId: 'j1', tool: 'Bash', command: `cp assets/${asset} creatives/${creative}/work/ # Mario Rossi` }));
    p.db.prepare("INSERT INTO audit_log (at, actor_type, actor_label, workspace_id, action, target, details_json) VALUES (?, 'user', 'x', ?, 'core.request', '/api/projects/:slug', ?)")
      .run(Date.now(), ws, JSON.stringify({ params: { slug, c: creative } }));
    p.db.prepare("INSERT INTO agent_runs (id, job_id, workspace_id, project, creative, kind, started_at) VALUES (?, 'j1', ?, ?, ?, 'turn', ?)")
      .run(`run-${slug}-${creative}`, ws, slug, creative, Date.now());
    p.db.prepare("INSERT INTO workspace_usage (workspace_id, month, provider, cost_usd, kind, project, at) VALUES (?, '2026-12', 'openai', 0.1, 'image', ?, ?)")
      .run(ws, slug, Date.now());
    // A delivered export event of the client: its download link names the project.
    const clientId = (p.db.prepare("SELECT client_id AS c FROM service_objects WHERE workspace_id = ? AND kind = 'project'").get(ws) as { c: string }).c;
    p.db.prepare('INSERT INTO svc_outbox (event_id, client_id, type, body, created_at, attempts, next_at, delivered_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)')
      .run(`ev-${slug}-${creative}`, clientId, 'job.done', JSON.stringify({ files: [{ url: `https://x/d/${ws}.${slug}.abc/instagram-image-4x5.png` }] }), Date.now(), Date.now(), Date.now());
    // Another project's line holding the same asset name: never touched.
    p.db.prepare("INSERT INTO audit_log (at, actor_type, actor_label, workspace_id, action, target, details_json) VALUES (?, 'user', 'x', ?, 'asset.added', 'someone-else', ?)")
      .run(Date.now(), ws, JSON.stringify({ project: 'someone-else', file: asset }));
  };

  it('a project purge leaves ids, never its names, in the audit, runs, usage and the bucket mirror\'s cache', async () => {
    const s = await setup();
    const { A, projectId, assetId, creativeId } = await makeAll(s, 'names');
    const slug = slugOf(projectId);
    const creative = internalOf(creativeId);
    const asset = internalOf(assetId);
    seedRecords(s.ws, slug, creative, asset);
    // The bucket mirror's stat cache of the project (written by its snapshots): it lists the project's file names.
    const cache = join(dir, 'storage', 'cache', s.ws, 'projects', `${slug}.json`);
    mkdirSync(dirname(cache), { recursive: true });
    writeFileSync(cache, JSON.stringify({ [`creatives/${creative}/creative.json`]: { size: 1 } }));
    expect((await A('DELETE', `/projects/${projectId}`)).statusCode).toBe(200);
    const after = recordsOf(s.ws);
    expect(after).not.toContain(slug);
    expect(after).not.toContain(creative);
    expect(after).not.toContain('Mario Rossi');
    expect(after).toContain(projectId);
    expect(after).toContain(creativeId);
    // The other project's line keeps the name it had.
    expect(p.db.prepare("SELECT details_json AS d FROM audit_log WHERE target = 'someone-else'").get()).toEqual({ d: JSON.stringify({ project: 'someone-else', file: asset }) });
    expect(existsSync(cache)).toBe(false);
    expect(errors).toEqual([]);
  });

  it('a creative purge replaces its name and drops its agent commands; the live project keeps its own', async () => {
    const s = await setup();
    const { A, projectId, assetId, creativeId } = await makeAll(s, 'cnames');
    const slug = slugOf(projectId);
    const creative = internalOf(creativeId);
    seedRecords(s.ws, slug, creative, internalOf(assetId));
    expect((await A('DELETE', `/creatives/${creativeId}`)).statusCode).toBe(200);
    const after = recordsOf(s.ws);
    expect(after).not.toContain(creative);
    expect(after).not.toContain('Mario Rossi');
    expect(after).toContain(`${slug}/${creativeId}`);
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
  it('M6: a revoke whose jobs are slow to stop still answers 200 (the key is revoked), saying the jobs are still stopping', async () => {
    const s = await setup();
    const A = svcOf(s.key);
    const projectId = (await A('POST', '/projects', { externalRef: 'p-s', name: 'Slow' })).json().projectId as string;
    const made = await A('POST', `/projects/${projectId}/creatives`, { externalRef: 'c-s', kind: 'single', brief: 'A poster' });
    expect(made.statusCode, made.body).toBe(201);
    await runner.next(0);
    vi.spyOn(host, 'cancelJobs').mockRejectedValueOnce(new Error('1 job(s) did not end within 120 s of their cancel'));
    const revoke = await app.inject({ method: 'DELETE', url: `/api/w/${s.ws}/service-clients/${s.clientId}`, headers: { cookie: s.cookie } });
    expect(revoke.statusCode, revoke.body).toBe(200);
    expect(revoke.json()).toEqual({ ok: true, jobsStillStopping: true });
    expect((await A('GET', '/ping')).statusCode).toBe(401);
    expect(errors.map(String).join('\n')).toContain('did not end');
    errors = [];
  });

  it('every copy of the renders that used the asset goes too: review copies, other downloads, the trash; and the agents\' sessions', async () => {
    const s = await setup();
    const { A, projectId, assetId, creativeId, projectDir } = await makeAll(s, 'one', { export: true });
    const cdir = join(projectDir, 'creatives', internalOf(creativeId));
    const render = readdirSync(join(cdir, 'outputs', 'v1')).find((f) => f.endsWith('.png'))!;
    const renderBytes = readFileSync(join(cdir, 'outputs', 'v1', render));
    // A review round's copy (other folder, same bytes), a download of another export, the trash (a copy of each).
    mkdirSync(join(cdir, 'outputs', 'review', 'round-1'), { recursive: true });
    writeFileSync(join(cdir, 'outputs', 'review', 'round-1', 'post.png'), renderBytes);
    const other = join(dir, 'downloads', s.ws, 'abcdef0123456789');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'meta.json'), JSON.stringify({ project: 'elsewhere', createdAt: Date.now() }));
    writeFileSync(join(other, 'copy.png'), renderBytes);
    const trashed = join(dir, 'trash', s.ws, '2026-12-01-0123abcd');
    mkdirSync(trashed, { recursive: true });
    writeFileSync(join(trashed, 'old-render.png'), renderBytes);
    writeFileSync(join(trashed, 'old-asset.png'), PNG);
    writeFileSync(join(trashed, 'unrelated.png'), randomBytes(32));
    // Sessions: one in the project's folder, one whose lines ran in the project (another folder name), one elsewhere.
    const inFolder = fakeSession('acc-1', sessionFolderOf(projectDir), '11111111-aaaa-4bbb-8ccc-000000000001', projectDir);
    const byCwd = fakeSession('acc-2', 'sandbox-path', '11111111-aaaa-4bbb-8ccc-000000000002', `${projectDir}/creatives`);
    const unrelated = fakeSession('acc-1', '-elsewhere', '11111111-aaaa-4bbb-8ccc-000000000003', '/elsewhere');
    await storage.syncWorkspace(s.ws);

    expect((await A('DELETE', `/assets/${assetId}`)).statusCode).toBe(200);
    expect(filesWith(projectDir, sha(renderBytes))).toEqual([]);
    expect(existsSync(other)).toBe(false);
    expect(filesWith(join(dir, 'trash'), PNG_SHA)).toEqual([]);
    expect(filesWith(join(dir, 'trash'), sha(renderBytes))).toEqual([]);
    expect(existsSync(join(trashed, 'unrelated.png'))).toBe(true);
    expect(existsSync(inFolder)).toBe(false);
    expect(existsSync(byCwd)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
    const prefix = `workspaces/${s.ws}/projects/${slugOf(projectId)}/`;
    expect(blobKeys(prefix).filter((k) => k.endsWith(sha(renderBytes)))).toEqual([]);
    // The purged row keeps no file name the client gave.
    expect(JSON.stringify(p.db.prepare('SELECT * FROM service_objects WHERE public_id = ?').get(assetId))).not.toContain('patient');
    expect(errors).toEqual([]);
  });

  it('a duplicate in the library goes, unless it is another live asset of the client (kept, and the event says so)', async () => {
    const s = await setup();
    const { A, projectId, assetId, projectDir } = await makeAll(s, 'one');
    // The client's second asset with the same bytes, and a copy the agent registered in the library.
    const up = multipart({ externalRef: 'a-twin' }, { name: 'twin.png', type: 'image/png', bytes: PNG });
    const twin = await app.inject({ method: 'POST', url: `/api/svc/v1/projects/${projectId}/assets`, headers: { authorization: `Bearer ${s.key}`, ...up.headers }, payload: up.payload });
    expect(twin.statusCode, twin.body).toBe(201);
    writeFileSync(join(projectDir, 'assets', 'agent-copy.png'), PNG);
    expect((await A('DELETE', `/assets/${assetId}`)).statusCode).toBe(200);
    expect(filesWith(projectDir, PNG_SHA).map((f) => basename(f))).toEqual([internalOf(twin.json().assetId as string)]);
    expect(outboxOf(s.clientId).find((e) => e.type === 'asset.purged')).toMatchObject({ assetId, keptDuplicates: 1 });
    expect((await A('GET', `/projects/${projectId}/assets`)).json().assets.map((a: { assetId: string }) => a.assetId)).toEqual([twin.json().assetId]);
  });

  it('while a purge runs, nothing writes into the project: a person\'s change answers 409', async () => {
    const s = await setup();
    const { A, projectId, assetId } = await makeAll(s, 'one');
    const slug = slugOf(projectId);
    pauseAt = 'remove-copies';
    const del = A('DELETE', `/assets/${assetId}`);
    await vi.waitFor(() => expect(pauseAt).toBeNull());
    const write = await app.inject({ method: 'PUT', url: `/api/w/${s.ws}/projects/${slug}`, headers: { cookie: s.cookie }, payload: { description: 'x' } });
    expect(write.statusCode, write.body).toBe(409);
    expect(write.json().code).toBe('project-purging');
    expect((await app.inject({ method: 'GET', url: `/api/w/${s.ws}/projects/${slug}`, headers: { cookie: s.cookie } })).statusCode).toBe(200);
    const turn = await A('POST', `/projects/${projectId}/creatives`, { externalRef: 'c-late', kind: 'single', brief: 'Late' });
    expect(turn.statusCode).toBe(409);
    resumePurge();
    expect((await del).statusCode).toBe(200);
    expect((await app.inject({ method: 'PUT', url: `/api/w/${s.ws}/projects/${slug}`, headers: { cookie: s.cookie }, payload: { description: 'x' } })).statusCode).not.toBe(409);
  });

  it('a creative purge removes its agent sessions; a project purge removes the trash that came from it', async () => {
    const s = await setup();
    const { A, projectId, creativeId, projectDir } = await makeAll(s, 'one');
    const cdir = join(projectDir, 'creatives', internalOf(creativeId));
    const ids = (JSON.parse(readFileSync(join(cdir, 'versions.json'), 'utf8')).versions as Array<{ sessionId: string | null }>).map((v) => v.sessionId).filter((x): x is string => !!x);
    expect(ids.length).toBeGreaterThan(0);
    const mine = fakeSession('acc-1', 'some-folder', ids[0]!, '/sandbox/project');
    const other = fakeSession('acc-1', 'some-folder', '22222222-aaaa-4bbb-8ccc-000000000009', '/sandbox/project');
    expect((await A('DELETE', `/creatives/${creativeId}`)).statusCode).toBe(200);
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(other)).toBe(true);
    // Something of the project went to the trash earlier (a removed file): the project's purge takes it.
    writeFileSync(join(projectDir, 'brand', 'old.txt'), 'old');
    const trashed = await serverTrashMove(dir, s.ws, join(projectDir, 'brand', 'old.txt'));
    const foreign = join(dir, 'trash', s.ws, '2026-12-01-89abcdef');
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, 'keep.txt'), 'other');
    expect((await A('DELETE', `/projects/${projectId}`)).statusCode).toBe(200);
    expect(existsSync(trashed)).toBe(false);
    expect(existsSync(foreign)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(errors).toEqual([]);
  });
  it('only the renders are hunted: a brand logo, a font and another client photo the composition also used stay everywhere', async () => {
    const s = await setup();
    const A = svcOf(s.key);
    const LOGO = Buffer.concat([PNG, Buffer.from('logo')]);
    const FONT = randomBytes(256);
    const OTHER = Buffer.concat([PNG, Buffer.from('another client photo')]);
    const projectId = (await A('POST', '/projects', { externalRef: 'p-in', name: 'Inputs' })).json().projectId as string;
    const projectDir = projectDirOf(s.ws, projectId);
    mkdirSync(join(projectDir, 'brand'), { recursive: true });
    writeFileSync(join(projectDir, 'brand', 'logo.png'), LOGO);
    const add = async (ref: string, name: string, bytes: Buffer) => {
      const up = multipart({ externalRef: ref }, { name, type: 'image/png', bytes });
      const r = await app.inject({ method: 'POST', url: `/api/svc/v1/projects/${projectId}/assets`, headers: { authorization: `Bearer ${s.key}`, ...up.headers }, payload: up.payload });
      expect(r.statusCode, r.body).toBe(201);
      return r.json().assetId as string;
    };
    const assetId = await add('a-pic', 'patient.png', PNG);
    const otherId = await add('a-other', 'other.png', OTHER);
    // A creative whose composition takes the picture, the logo, the font and the other photo; another one without the picture.
    compositionInputs = { 'logo.png': LOGO, 'font.woff2': FONT, 'other.png': OTHER };
    const one = await A('POST', `/projects/${projectId}/creatives`, { externalRef: 'c-1', kind: 'single', brief: 'Poster', assetIds: [assetId, otherId] });
    finishWithCopies(await runner.next(runner.runs.length));
    expect(await settled(A, one.json().jobId as string)).toMatchObject({ status: 'done' });
    withPicture = false;
    const two = await A('POST', `/projects/${projectId}/creatives`, { externalRef: 'c-2', kind: 'single', brief: 'Banner', assetIds: [otherId] });
    finishWithCopies(await runner.next(runner.runs.length));
    expect(await settled(A, two.json().jobId as string)).toMatchObject({ status: 'done' });
    // Another project's download sharing the font.
    const otherDownload = join(dir, 'downloads', s.ws, '0123456789abcdef');
    mkdirSync(otherDownload, { recursive: true });
    writeFileSync(join(otherDownload, 'meta.json'), JSON.stringify({ project: 'elsewhere', createdAt: Date.now() }));
    writeFileSync(join(otherDownload, 'font.woff2'), FONT);

    expect((await A('DELETE', `/assets/${assetId}`)).statusCode).toBe(200);
    expect(filesWith(projectDir, PNG_SHA)).toEqual([]);
    expect(existsSync(join(projectDir, 'brand', 'logo.png'))).toBe(true);
    expect(existsSync(join(projectDir, 'assets', internalOf(otherId)))).toBe(true);
    expect((await A('GET', `/projects/${projectId}/assets`)).json().assets.map((a: { assetId: string }) => a.assetId)).toEqual([otherId]);
    const twoDir = join(projectDir, 'creatives', internalOf(two.json().creativeId as string));
    expect(filesWith(twoDir, sha(LOGO)).length).toBeGreaterThan(0);
    expect(filesWith(twoDir, sha(FONT)).length).toBeGreaterThan(0);
    expect(filesWith(twoDir, sha(OTHER)).length).toBeGreaterThan(0);
    expect(existsSync(join(otherDownload, 'font.woff2'))).toBe(true);
    expect(errors).toEqual([]);
  });

  it('a creative purge removes the sessions known only to the side state and the run records (a stopped turn)', async () => {
    const s = await setup();
    const { A, projectId, creativeId, projectDir } = await makeAll(s, 'one');
    const slug = internalOf(creativeId);
    const stopped = '33333333-aaaa-4bbb-8ccc-000000000001';
    const failed = '33333333-aaaa-4bbb-8ccc-000000000002';
    const file = (await new CreativeSideStateStore(join(dir, 'workspaces', s.ws, '.config')).fileFor(projectDir, slug))!;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ stoppedSession: { sessionId: stopped, at: new Date().toISOString(), jobId: 'x' } }));
    p.db.prepare('INSERT INTO agent_runs (id, job_id, workspace_id, project, creative, kind, session_id, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('run-x', 'job-x', s.ws, slugOf(projectId), slug, 'creative', failed, Date.now());
    const a = fakeSession('acc-1', 'x', stopped, '/sandbox/p');
    const b = fakeSession('acc-1', 'x', failed, '/sandbox/p');
    expect((await A('DELETE', `/creatives/${creativeId}`)).statusCode).toBe(200);
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it('while a purge runs no job of the project starts, whoever enqueues it, and nothing is written after the outputs go', async () => {
    const s = await setup();
    const { A, assetId, creativeId, projectDir } = await makeAll(s, 'one');
    const cdir = join(projectDir, 'creatives', internalOf(creativeId));
    const turnKey = coreQueue!.list().find((j) => j.kind === 'creative')!.key;
    pauseAt = 'remove-outputs';
    const del = A('DELETE', `/assets/${assetId}`);
    await vi.waitFor(() => expect(pauseAt).toBeNull());
    // A settle hook or an auto-run enqueueing a render of the version: refused at the queue, its run never called.
    let ran = false;
    const late = coreQueue!.enqueue({
      key: `render:${turnKey.slice('creative:'.length)}:v1`, kind: 'render', lane: 'render', label: 'late',
      run: async () => { ran = true; mkdirSync(join(cdir, 'outputs', 'v1'), { recursive: true }); writeFileSync(join(cdir, 'outputs', 'v1', 'late.png'), PNG); },
    });
    // A job with no failure hook ends cancelled, cleaning up as before its start (an automatic turn's would fail, saying why).
    await vi.waitFor(() => expect(coreQueue!.list().find((j) => j.id === late.id)?.state).toBe('cancelled'));
    const redirect = await app.inject({ method: 'POST', url: `/api/w/${s.ws}/jobs/${late.id}/redirect`, headers: { cookie: s.cookie }, payload: { clientId: 'c', text: 'x' } });
    expect(redirect.statusCode, redirect.body).toBe(409);
    resumePurge();
    expect((await del).statusCode).toBe(200);
    expect(ran).toBe(false);
    expect(existsSync(join(cdir, 'outputs', 'v1'))).toBe(false);
    expect(filesWith(projectDir, PNG_SHA)).toEqual([]);
    // Released: the project's jobs start again.
    const after = coreQueue!.enqueue({ key: `${turnKey}:after`, kind: 'render', lane: 'render', label: 'after', run: async () => {} });
    await vi.waitFor(() => expect(coreQueue!.list().find((j) => j.id === after.id)?.state).toBe('succeeded'));
  });
  it('an identity creative\'s vector output (a verbatim copy of the brand logo) is never hunted: the logo stays everywhere', async () => {
    const s = await setup();
    const { A, projectId, creativeId, projectDir } = await makeAll(s, 'one');
    const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="#123456"/></svg>');
    writeFileSync(join(projectDir, 'brand', 'logo.svg'), SVG);
    // The identity render writes the composition's input SVG verbatim into outputs/v1/<format>/ (render-jobs, identity-set).
    const cdir = join(projectDir, 'creatives', internalOf(creativeId));
    const format = readdirSync(join(cdir, 'outputs', 'v1', 'compositions'))[0]!;
    writeFileSync(join(cdir, 'outputs', 'v1', 'compositions', format, 'assets', 'logo.svg'), SVG);
    mkdirSync(join(cdir, 'outputs', 'v1', format), { recursive: true });
    writeFileSync(join(cdir, 'outputs', 'v1', format, 'logo.svg'), SVG);
    // The same SVG as a library asset of the client, and in another project's download.
    const up = multipart({ externalRef: 'a-logo' }, { name: 'logo.svg', type: 'image/svg+xml', bytes: SVG });
    const logo = await app.inject({ method: 'POST', url: `/api/svc/v1/projects/${projectId}/assets`, headers: { authorization: `Bearer ${s.key}`, ...up.headers }, payload: up.payload });
    expect(logo.statusCode, logo.body).toBe(201);
    const other = join(dir, 'downloads', s.ws, 'fedcba9876543210');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'meta.json'), JSON.stringify({ project: 'elsewhere', createdAt: Date.now() }));
    writeFileSync(join(other, 'logo.svg'), SVG);

    expect((await A('DELETE', `/creatives/${creativeId}`)).statusCode).toBe(200);
    expect(existsSync(cdir)).toBe(false);
    expect(existsSync(join(projectDir, 'brand', 'logo.svg'))).toBe(true);
    expect(existsSync(join(projectDir, 'assets', internalOf(logo.json().assetId as string)))).toBe(true);
    expect((await A('GET', `/projects/${projectId}/assets`)).json().assets.map((a: { assetId: string }) => a.assetId)).toContain(logo.json().assetId);
    expect(existsSync(join(other, 'logo.svg'))).toBe(true);
    expect(errors).toEqual([]);
  });

  it('an asset purge takes a render of the affected version the agent registered in the library, with its entry', async () => {
    const s = await setup();
    const { A, projectId, assetId, creativeId, projectDir } = await makeAll(s, 'one', { export: true });
    const cdir = join(projectDir, 'creatives', internalOf(creativeId));
    const renderBytes = readFileSync(join(cdir, 'outputs', 'v1', readdirSync(join(cdir, 'outputs', 'v1')).find((f) => f.endsWith('.png'))!));
    writeFileSync(join(projectDir, 'assets', 'registered-render.png'), renderBytes);
    await new LibraryStore(projectDir, NoMediaTools).registerAssets([{ file: 'registered-render.png', origin: 'generated' }]);
    expect((await new LibraryStore(projectDir, NoMediaTools).listAssets()).map((a) => a.file)).toContain('registered-render.png');

    expect((await A('DELETE', `/assets/${assetId}`)).statusCode).toBe(200);
    expect(filesWith(projectDir, sha(renderBytes))).toEqual([]);
    expect((await new LibraryStore(projectDir, NoMediaTools).listAssets()).map((a) => a.file)).not.toContain('registered-render.png');
    expect((await A('GET', `/projects/${projectId}/assets`)).json().assets).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('an asset purge takes a render of the affected version another creative\'s composition reused as an input', async () => {
    const s = await setup();
    const { A, projectId, assetId, creativeId, projectDir } = await makeAll(s, 'one', { export: true });
    const cdir = join(projectDir, 'creatives', internalOf(creativeId));
    const renderBytes = readFileSync(join(cdir, 'outputs', 'v1', readdirSync(join(cdir, 'outputs', 'v1')).find((f) => f.endsWith('.png'))!));
    withPicture = false;
    compositionInputs = { 'previous-render.png': renderBytes };
    const two = await A('POST', `/projects/${projectId}/creatives`, { externalRef: 'c-two', kind: 'single', brief: 'Banner' });
    expect(two.statusCode, two.body).toBe(201);
    finishWithCopies(await runner.next(runner.runs.length));
    expect(await settled(A, two.json().jobId as string)).toMatchObject({ status: 'done' });
    const twoDir = join(projectDir, 'creatives', internalOf(two.json().creativeId as string));
    expect(filesWith(join(twoDir, 'outputs', 'v1', 'compositions'), sha(renderBytes)).length).toBeGreaterThan(0);

    expect((await A('DELETE', `/assets/${assetId}`)).statusCode).toBe(200);
    expect(filesWith(projectDir, sha(renderBytes))).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('an asset purge follows the versions derived from an affected render (its inputs only), and leaves a version sharing only a passthrough', async () => {
    const s = await setup();
    const { A, projectId, assetId, creativeId, projectDir } = await makeAll(s, 'one', { export: true });
    const prefix = `workspaces/${s.ws}/projects/${slugOf(projectId)}/`;
    const firstRender = (cdir: string) => readFileSync(join(cdir, 'outputs', 'v1', readdirSync(join(cdir, 'outputs', 'v1')).find((f) => f.endsWith('.png'))!));
    const aDir = join(projectDir, 'creatives', internalOf(creativeId));
    const R1 = firstRender(aDir);
    // The affected v1 also passes the brand logo SVG through verbatim (an identity output).
    const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="6" height="6" fill="#abcdef"/></svg>');
    writeFileSync(join(projectDir, 'brand', 'logo.svg'), SVG);
    const aFormat = readdirSync(join(aDir, 'outputs', 'v1', 'compositions'))[0]!;
    writeFileSync(join(aDir, 'outputs', 'v1', 'compositions', aFormat, 'assets', 'logo.svg'), SVG);
    mkdirSync(join(aDir, 'outputs', 'v1', aFormat), { recursive: true });
    writeFileSync(join(aDir, 'outputs', 'v1', aFormat, 'logo.svg'), SVG);
    // Creative B's v1 embeds R1 in its composition: its render R2 re-composites the purged pixels.
    withPicture = false;
    compositionInputs = { 'r1.png': R1 };
    const b = await A('POST', `/projects/${projectId}/creatives`, { externalRef: 'c-b', kind: 'single', brief: 'Derived' });
    finishWithCopies(await runner.next(runner.runs.length));
    expect(await settled(A, b.json().jobId as string)).toMatchObject({ status: 'done' });
    const bId = b.json().creativeId as string;
    const bExport = await A('POST', `/creatives/${bId}/export`, { versionId: `${bId}.v1` });
    expect(await settled(A, bExport.json().jobId as string)).toMatchObject({ status: 'done' });
    const bDir = join(projectDir, 'creatives', internalOf(bId));
    const R2 = firstRender(bDir);
    mkdirSync(join(bDir, 'outputs', 'review', 'round-1'), { recursive: true });
    writeFileSync(join(bDir, 'outputs', 'review', 'round-1', 'post.png'), R2);
    expect(filesWith(join(dir, 'downloads'), sha(R2)).length).toBeGreaterThan(0);
    // Creative C shares only the logo SVG (an input, passed through verbatim): unrelated.
    compositionInputs = { 'logo.svg': SVG };
    const c = await A('POST', `/projects/${projectId}/creatives`, { externalRef: 'c-c', kind: 'single', brief: 'Logo' });
    finishWithCopies(await runner.next(runner.runs.length));
    expect(await settled(A, c.json().jobId as string)).toMatchObject({ status: 'done' });
    const cDir = join(projectDir, 'creatives', internalOf(c.json().creativeId as string));
    const cFormat = readdirSync(join(cDir, 'outputs', 'v1', 'compositions'))[0]!;
    mkdirSync(join(cDir, 'outputs', 'v1', cFormat), { recursive: true });
    writeFileSync(join(cDir, 'outputs', 'v1', cFormat, 'logo.svg'), SVG);
    await storage.syncWorkspace(s.ws);
    expect(blobKeys(prefix)).toContain(`${prefix}blobs/${sha(R2)}`);

    expect((await A('DELETE', `/assets/${assetId}`)).statusCode).toBe(200);
    expect(filesWith(projectDir, sha(R1))).toEqual([]);
    expect(filesWith(projectDir, sha(R2))).toEqual([]);
    expect(filesWith(join(dir, 'downloads'), sha(R2))).toEqual([]);
    expect(blobKeys(prefix).filter((k) => k.endsWith(sha(R2)))).toEqual([]);
    expect(existsSync(join(bDir, 'outputs', 'v1'))).toBe(false);
    expect(JSON.parse(readFileSync(join(bDir, 'versions.json'), 'utf8')).versions[0]).toMatchObject({ n: 1, assetRemoved: true });
    // C is untouched: its outputs, its passthrough and the brand logo stay; it is not marked.
    expect(existsSync(join(cDir, 'outputs', 'v1', cFormat, 'logo.svg'))).toBe(true);
    expect(JSON.parse(readFileSync(join(cDir, 'versions.json'), 'utf8')).versions[0].assetRemoved).toBeUndefined();
    expect(existsSync(join(projectDir, 'brand', 'logo.svg'))).toBe(true);
    expect(errors).toEqual([]);
  });

  it('a live asset of the client that was a copy of a hunted render is purged with the target, with its own event', async () => {
    const s = await setup();
    const { A, projectId, assetId, creativeId, projectDir } = await makeAll(s, 'one', { export: true });
    const cdir = join(projectDir, 'creatives', internalOf(creativeId));
    const R1 = readFileSync(join(cdir, 'outputs', 'v1', readdirSync(join(cdir, 'outputs', 'v1')).find((f) => f.endsWith('.png'))!));
    // The client uploaded the export of the affected version back as an asset.
    const up = multipart({ externalRef: 'a-export' }, { name: 'export.png', type: 'image/png', bytes: R1 });
    const added = await app.inject({ method: 'POST', url: `/api/svc/v1/projects/${projectId}/assets`, headers: { authorization: `Bearer ${s.key}`, ...up.headers }, payload: up.payload });
    expect(added.statusCode, added.body).toBe(201);
    const ghostId = added.json().assetId as string;

    expect((await A('DELETE', `/assets/${assetId}`)).statusCode).toBe(200);
    expect(filesWith(projectDir, sha(R1))).toEqual([]);
    expect((await A('GET', `/projects/${projectId}/assets`)).json().assets).toEqual([]);
    expect((await A('DELETE', `/assets/${ghostId}`)).statusCode).toBe(410);
    const events = outboxOf(s.clientId).filter((e) => e.type === 'asset.purged');
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ assetId, projectId, externalRef: 'a-one' }),
      expect.objectContaining({ assetId: ghostId, projectId, externalRef: 'a-export' }),
    ]));
    expect(events).toHaveLength(2);
    expect(JSON.stringify(p.db.prepare('SELECT * FROM service_objects WHERE public_id = ?').get(ghostId))).not.toContain('export.png');
    expect(errors).toEqual([]);
  });

  it('an asset purge keeps a render that passes one of its own version\'s inputs through verbatim (an identity logo SVG)', async () => {
    const s = await setup();
    const { A, projectId, assetId, creativeId, projectDir } = await makeAll(s, 'one');
    const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="8" height="8" fill="#654321"/></svg>');
    writeFileSync(join(projectDir, 'brand', 'logo.svg'), SVG);
    // The affected version (it used the picture) also takes the brand logo; its identity output is that SVG, verbatim.
    const cdir = join(projectDir, 'creatives', internalOf(creativeId));
    const format = readdirSync(join(cdir, 'outputs', 'v1', 'compositions'))[0]!;
    writeFileSync(join(cdir, 'outputs', 'v1', 'compositions', format, 'assets', 'logo.svg'), SVG);
    mkdirSync(join(cdir, 'outputs', 'v1', format), { recursive: true });
    writeFileSync(join(cdir, 'outputs', 'v1', format, 'logo.svg'), SVG);
    const up = multipart({ externalRef: 'a-logo' }, { name: 'logo.svg', type: 'image/svg+xml', bytes: SVG });
    const logo = await app.inject({ method: 'POST', url: `/api/svc/v1/projects/${projectId}/assets`, headers: { authorization: `Bearer ${s.key}`, ...up.headers }, payload: up.payload });
    expect(logo.statusCode, logo.body).toBe(201);
    const other = join(dir, 'downloads', s.ws, 'fedcba9876543211');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'meta.json'), JSON.stringify({ project: 'elsewhere', createdAt: Date.now() }));
    writeFileSync(join(other, 'logo.svg'), SVG);

    expect((await A('DELETE', `/assets/${assetId}`)).statusCode).toBe(200);
    expect(filesWith(projectDir, PNG_SHA)).toEqual([]);
    expect(existsSync(join(cdir, 'outputs', 'v1'))).toBe(false);
    expect(existsSync(join(projectDir, 'brand', 'logo.svg'))).toBe(true);
    expect(existsSync(join(projectDir, 'assets', internalOf(logo.json().assetId as string)))).toBe(true);
    expect((await A('GET', `/projects/${projectId}/assets`)).json().assets.map((a: { assetId: string }) => a.assetId)).toEqual([logo.json().assetId]);
    expect(existsSync(join(other, 'logo.svg'))).toBe(true);
    expect(errors).toEqual([]);
  });

  it('a project purge leaves another project\'s trashed copies of a shared font and of a library file', async () => {
    const s = await setup();
    const FONT = randomBytes(300);
    compositionInputs = { 'font.woff2': FONT };
    const { A, projectId, projectDir } = await makeAll(s, 'one');
    writeFileSync(join(projectDir, 'assets', 'stock.jpg'), Buffer.concat([PNG, Buffer.from('stock')]));
    const trashed = join(dir, 'trash', s.ws, '2026-12-02-0123abcd');
    mkdirSync(trashed, { recursive: true });
    writeFileSync(join(trashed, '.from-project.json'), JSON.stringify({ project: 'other-project' }));
    writeFileSync(join(trashed, 'font.woff2'), FONT);
    writeFileSync(join(trashed, 'stock.jpg'), Buffer.concat([PNG, Buffer.from('stock')]));
    expect((await A('DELETE', `/projects/${projectId}`)).statusCode).toBe(200);
    expect(existsSync(projectDir)).toBe(false);
    expect(existsSync(join(trashed, 'font.woff2'))).toBe(true);
    expect(existsSync(join(trashed, 'stock.jpg'))).toBe(true);
    expect(errors).toEqual([]);
  });
});

describe('people and a service client\'s project (final review I1)', () => {
  it('members and viewers find nothing; admins read it and stop its jobs, nothing else; people\'s projects are unchanged', async () => {
    const s = await setup();
    const A = svcOf(s.key);
    const projectId = (await A('POST', '/projects', { externalRef: 'p-i1', name: 'Client' })).json().projectId as string;
    const made = await A('POST', `/projects/${projectId}/creatives`, { externalRef: 'c-i1', kind: 'single', brief: 'A poster' });
    expect(made.statusCode, made.body).toBe(201);
    await runner.next(0);
    const job = internalOf(made.json().jobId as string);
    await vi.waitFor(() => expect(coreQueue!.list().find((j) => j.id === job)?.state).toBe('running'), { timeout: 20_000 });
    const slug = slugOf(projectId);
    const creative = internalOf(made.json().creativeId as string);

    const acc = new Accounts(p, key);
    const wss = new Workspaces(p, dir);
    const as = async (role: 'member' | 'viewer') => {
      const email = `${role}${++n}@x.test`;
      const { token } = acc.createInvite({ email, isAdmin: false, createdBy: null });
      const user = (await acc.acceptInvite(token, { name: role, password: PW })).user;
      wss.setMember(s.ws, user.id, role, { isServerAdmin: true });
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: `10.9.0.${n}` });
      const cookie = String(login.headers['set-cookie']).split(';')[0]!;
      return (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
        app.inject({ method, url: `/api/w/${s.ws}${url}`, headers: { cookie }, ...(payload ? { payload } : {}) });
    };
    const admin = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
      app.inject({ method, url: `/api/w/${s.ws}${url}`, headers: { cookie: s.cookie }, ...(payload ? { payload } : {}) });
    const member = await as('member');
    const viewer = await as('viewer');

    // Members and viewers: as if it did not exist (reads, changes, its jobs), and not in their lists.
    for (const [method, url, body] of [
      ['GET', `/projects/${slug}`], ['GET', `/projects/${slug}/creatives`], ['GET', `/projects/${slug}/assets`],
      ['POST', `/projects/${slug}/creatives`, { title: 'X', formats: ['instagram-post-1x1'] }], ['PUT', `/projects/${slug}/brand/kit`, { kit: {} }],
      ['POST', `/projects/${slug}/creatives/${creative}/turns`, { text: 'x' }], ['POST', `/jobs/${job}/cancel`], ['POST', `/jobs/${job}/redirect`, { clientId: 'c', text: 'x' }],
    ] as const) {
      const r = await member(method, url, body as object | undefined);
      expect(r.statusCode, `${method} ${url}: ${r.body}`).toBe(404);
    }
    expect((await viewer('GET', `/projects/${slug}`)).statusCode).toBe(404);
    expect((await viewer('GET', `/projects/${slug}/creatives/${creative}`)).statusCode).toBe(404);
    expect(((await member('GET', '/projects')).json() as Array<{ slug: string }>).map((x) => x.slug)).not.toContain(slug);
    expect(((await viewer('GET', '/recent-creatives?limit=12')).json() as Array<{ project: { slug: string } }>).map((x) => x.project.slug)).not.toContain(slug);

    // Admins: read it; every change refused (the project's, its creatives', its jobs' words), but a cancel goes through.
    expect((await admin('GET', `/projects/${slug}`)).statusCode).toBe(200);
    expect(((await admin('GET', '/projects')).json() as Array<{ slug: string }>).map((x) => x.slug)).toContain(slug);
    for (const [method, url, body] of [
      ['POST', `/projects/${slug}/creatives`, { title: 'X', formats: ['instagram-post-1x1'] }], ['PUT', `/projects/${slug}/brand/kit`, { kit: {} }],
      ['DELETE', `/projects/${slug}`], ['POST', `/projects/${slug}/creatives/${creative}/turns`, { text: 'x' }],
      ['POST', `/jobs/${job}/redirect`, { clientId: 'c', text: 'x' }],
    ] as const) {
      const r = await admin(method, url, body as object | undefined);
      expect(r.statusCode, `${method} ${url}: ${r.body}`).toBe(403);
      expect(r.json().code).toBe('client-project');
    }
    expect(runner.runs).toHaveLength(1);
    const cancel = await admin('POST', `/jobs/${job}/cancel`);
    expect(cancel.statusCode, cancel.body).toBeLessThan(300);
    await vi.waitFor(() => expect(coreQueue!.list().find((j) => j.id === job)?.state).toBe('cancelled'), { timeout: 20_000 });

    // A person's own project: exactly as before for a member.
    const mine = await member('POST', '/projects', { name: 'Mine' });
    expect(mine.statusCode, mine.body).toBeLessThan(300);
    const mineSlug = mine.json().slug as string;
    expect((await member('GET', `/projects/${mineSlug}`)).statusCode).toBe(200);
    const own = await member('POST', `/projects/${mineSlug}/creatives`, { title: 'Mine', generate: false, brief: { goal: 'Launch', message: '', formats: ['instagram-post-1x1'], durationSec: 10, assets: [], notes: '' } });
    expect(own.statusCode, own.body).toBeLessThan(300);
    expect(((await viewer('GET', '/projects')).json() as Array<{ slug: string }>).map((x) => x.slug)).toContain(mineSlug);
    expect(errors).toEqual([]);
  });

  it('R1–R3: people never lock a client\'s project, and hear nothing of it (jobs, events, locks, approvals, usage)', async () => {
    const s = await setup();
    const A = svcOf(s.key);
    const projectId = (await A('POST', '/projects', { externalRef: 'p-r1', name: 'R1 Clinic Zeta' })).json().projectId as string;
    const made = await A('POST', `/projects/${projectId}/creatives`, { externalRef: 'c-r1', kind: 'single', brief: 'A poster' });
    expect(made.statusCode, made.body).toBe(201);
    const slug = slugOf(projectId);
    const creative = internalOf(made.json().creativeId as string);
    const job = internalOf(made.json().jobId as string);
    const acc = new Accounts(p, key);
    const wss = new Workspaces(p, dir);
    const person = async (role: 'member' | 'viewer') => {
      const email = `${role}${++n}@x.test`;
      const { token } = acc.createInvite({ email, isAdmin: false, createdBy: null });
      const user = (await acc.acceptInvite(token, { name: role, password: PW })).user;
      wss.setMember(s.ws, user.id, role, { isServerAdmin: true });
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: `10.9.1.${n}` });
      return String(login.headers['set-cookie']).split(';')[0]!;
    };
    const as = (cookie: string) => (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
      app.inject({ method, url: `/api/w/${s.ws}${url}`, headers: { cookie }, ...(payload ? { payload } : {}) });
    const memberCookie = await person('member');
    const member = as(memberCookie);
    const admin = as(s.cookie);
    const address = app.server.address() as { port: number };
    const messages: ServerMessage[] = [];
    const sock = new WebSocket(`ws://127.0.0.1:${address.port}/api/w/${s.ws}/events`, { headers: { cookie: memberCookie } });
    sock.on('message', (d) => messages.push(JSON.parse(String(d)) as ServerMessage));
    await new Promise<void>((resolve, reject) => { sock.once('open', () => resolve()); sock.once('error', reject); });
    try {
      // R1: a member's lock, heartbeat, takeover, release on the client's creative or brand: 404; an admin's: 403.
      const target = { project: slug, scope: creative };
      for (const [method, url, body] of [
        ['POST', '/locks', target], ['POST', '/locks', { project: slug, scope: '@project' }], ['POST', '/locks/heartbeat', { ...target, active: true }],
        ['POST', '/locks/takeover', target], ['DELETE', '/locks', target],
      ] as const) {
        const r = await member(method, url, body);
        expect(r.statusCode, `${method} ${url}: ${r.body}`).toBe(404);
        const a = await admin(method, url, body);
        expect(a.statusCode, `admin ${method} ${url}: ${a.body}`).toBe(403);
        expect(a.json().code).toBe('client-project');
      }
      // Nothing was locked: the client's turn on it and the purge are not blocked.
      expect((await admin('GET', '/locks')).json()).toEqual([]);
      await runner.next(0);
      await vi.waitFor(() => expect(coreQueue!.list().find((j) => j.id === job)?.state).toBe('running'), { timeout: 20_000 });

      // R2: the member's job list, locks, approvals, usage and socket leave the client's project out; the admin's do not.
      expect(((await member('GET', '/jobs')).json() as JobSummary[]).map((j) => j.id)).not.toContain(job);
      expect(((await admin('GET', '/jobs')).json() as JobSummary[]).map((j) => j.id)).toContain(job);
      expect((await member('GET', '/approvals')).statusCode).toBe(200);
      expect((await member('GET', `/usage?project=${slug}`)).statusCode).toBe(404);
      const usage = await member('GET', '/usage');
      expect(usage.statusCode).toBe(200);
      expect(usage.body).not.toContain(slug);
      const seen = JSON.stringify(messages);
      expect(seen).not.toContain(job);
      expect(seen).not.toContain(`"project":"${slug}"`);
      expect(messages.some((m) => m.type === 'snapshot')).toBe(true);

      // R3: a server admin who is a plain member of the workspace keeps the server admin's reach (the policy role).
      const email = `sa${++n}@x.test`;
      const { token } = acc.createInvite({ email, isAdmin: true, createdBy: null });
      const sa = (await acc.acceptInvite(token, { name: 'SA', password: PW })).user;
      wss.setMember(s.ws, sa.id, 'member', { isServerAdmin: true });
      const saLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: `10.9.2.${n}` });
      const serverAdmin = as(String(saLogin.headers['set-cookie']).split(';')[0]!);
      expect(((await serverAdmin('GET', '/projects')).json() as Array<{ slug: string }>).map((x) => x.slug)).toContain(slug);
      expect(((await serverAdmin('GET', '/jobs')).json() as JobSummary[]).map((j) => j.id)).toContain(job);

      // People's own project: a member locks it, and hears of it, as before.
      const mine = (await member('POST', '/projects', { name: 'Mine' })).json().slug as string;
      const own = await member('POST', `/projects/${mine}/creatives`, { title: 'Mine', generate: false, brief: { goal: 'Launch', message: '', formats: ['instagram-post-1x1'], durationSec: 10, assets: [], notes: '' } });
      expect(own.statusCode, own.body).toBeLessThan(300);
      const ownSlug = own.json().creative?.slug ?? own.json().slug;
      expect((await member('POST', '/locks', { project: mine, scope: ownSlug })).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages.some((m) => m.type === 'lock' && m.project === mine)).toBe(true));
      expect(((await member('GET', '/locks')).json() as Array<{ project: string }>).map((l) => l.project)).toEqual([mine]);
    } finally { sock.close(); }
    expect(errors).toEqual([]);
  });
});
