// @vitest-environment node
/**
 * Service API phase 1, Task 3 (spec §3–§4): automatic projects through the façade (`POST /projects`, brand, assets): the
 * ownership of every id, idempotency by externalRef, https-only URLs through the core's safe fetch, uploads, and no media in git.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git } from '../src/git.ts';
import { NoMediaTools } from '../src/media/media-tools.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { ServiceClients } from '../src/platform/svc/clients.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { UPLOAD_LIMITS } from '../src/library/upload.ts';
import type { Transport } from '../src/providers/safe-fetch.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000020000000308060000009d74667a0000000d4944415478da63f8cfc0f01f0005000201a0d3d6c40000000049454e44ae426082', 'hex');

let dir: string;
let key: Buffer;
let p: PlatformDb;
let app: FastifyInstance;
let site: Map<string, { body: Buffer | (() => Response); type: string }>;
let n = 0;

const lookup = async (host: string) => [{ address: host === 'intranet.test' ? '10.0.0.7' : '93.184.216.34', family: 4 as const }];
const transport: Transport = async (url, _init, resolve) => {
  await resolve(url.hostname);
  const f = site.get(url.href);
  if (!f) return new Response('no', { status: 404 });
  if (typeof f.body === 'function') return f.body();
  return new Response(new Uint8Array(f.body), { status: 200, headers: { 'content-type': f.type } });
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-svc-projects-'));
  key = randomBytes(32);
  site = new Map();
});
afterEach(async () => {
  await app?.close();
  p?.close();
  app = undefined as never;
  p = undefined as never;
  rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  p = openPlatformDb(dir);
  const host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key,
    baseDeps: {
      git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
      sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [], media: NoMediaTools,
      importHttp: { transport, lookup },
      fontsHttp: { fetch: async () => new Response('no', { status: 404 }) },
    },
  });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: () => {} });
  const acc = new Accounts(p, key);
  const { token } = acc.createInvite({ email: `u${++n}@x.test`, isAdmin: true, createdBy: null });
  const user = (await acc.acceptInvite(token, { name: 'N', password: PW })).user;
  const ws = new Workspaces(p, dir).create('A', user.id).id;
  const clients = new ServiceClients(p.db, key);
  const a = clients.create(ws, 'Trion', user.id, null);
  const b = clients.create(ws, 'Other', user.id, null);
  const svc = (k: string) => (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method, url: `/api/svc/v1${url}`, headers: { authorization: `Bearer ${k}`, ...headers }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: user.email, password: PW } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const slugOf = (publicId: string) => (p.db.prepare('SELECT project_slug FROM service_objects WHERE public_id = ?').get(publicId) as { project_slug: string }).project_slug;
  const projectDir = (publicId: string) => join(dir, 'workspaces', ws, 'projects', slugOf(publicId));
  return { ws, a, b, A: svc(a.key), B: svc(b.key), cookie, projectDir, slugOf };
}

const multipart = (fields: Record<string, string>, file?: { name: string; type: string; bytes: Buffer }) => {
  const boundary = `----t${randomBytes(6).toString('hex')}`;
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  if (file) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`), file.bytes, Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
};

describe('projects', () => {
  it('POST /projects is idempotent by externalRef: the second call answers 200 with the same id and the first name', async () => {
    const { A, B, ws } = await setup();
    const first = await A('POST', '/projects', { externalRef: 'site-1', name: 'First name' });
    expect(first.statusCode, first.body).toBe(201);
    const id = first.json().projectId as string;
    expect(id).toMatch(/^p_[A-Za-z0-9_-]{22}$/);
    const second = await A('POST', '/projects', { externalRef: 'site-1', name: 'Another name' });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ projectId: id, name: 'First name', externalRef: 'site-1' });
    // Another client's reference is its own, and its project is invisible to the first.
    const other = await B('POST', '/projects', { externalRef: 'site-1', name: 'Theirs' });
    expect(other.statusCode).toBe(201);
    expect(other.json().projectId).not.toBe(id);
    expect((await B('GET', `/projects/${id}`)).statusCode).toBe(404);
    expect((await A('GET', `/projects/${id}`)).json()).toMatchObject({ projectId: id, name: 'First name' });
    expect((await A('GET', '/projects/p_nope')).statusCode).toBe(404);
    const list = (await app.inject({ method: 'GET', url: `/api/w/${ws}/projects`, headers: { authorization: 'Bearer x' } })).statusCode;
    expect(list).toBe(401);
  });

  it('concurrent calls with one externalRef make one project', async () => {
    const { A } = await setup();
    const res = await Promise.all([1, 2, 3].map(() => A('POST', '/projects', { externalRef: 'same', name: 'N' })));
    expect(new Set(res.map((r) => r.json().projectId)).size).toBe(1);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 200, 201]);
  });

  it('refuses a bad body and an externalRef over 200 characters', async () => {
    const { A } = await setup();
    expect((await A('POST', '/projects', { externalRef: 'x'.repeat(201), name: 'N' })).statusCode).toBe(400);
    expect((await A('POST', '/projects', { externalRef: 'x' })).statusCode).toBe(400);
    expect((await A('POST', '/projects', { externalRef: 'x'.repeat(200), name: 'N' })).statusCode).toBe(201);
  });

  it('the project is automatic and keeps media out of git', async () => {
    const { A, projectDir } = await setup();
    const id = (await A('POST', '/projects', { externalRef: 'g', name: 'Git test' })).json().projectId as string;
    const root = projectDir(id);
    for (const f of ['assets/a.png', 'creatives/x/work/b.JPG', 'brand/c.pdf', 'assets/d.Mp4', 'brand/e.woff2', 'assets/notes.txt', 'brand/notes.txt']) {
      mkdirSync(dirname(join(root, f)), { recursive: true });
      writeFileSync(join(root, f), 'x');
    }
    execFileSync('git', ['add', '-A'], { cwd: root });
    const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n');
    expect(tracked).toContain('project.json');
    expect(tracked).toContain('brand/notes.txt');
    // The library is never versioned in an automatic project, not even its text.
    expect(tracked).not.toContain('assets/notes.txt');
    for (const f of ['assets/a.png', 'creatives/x/work/b.JPG', 'brand/c.pdf', 'assets/d.Mp4', 'brand/e.woff2']) expect(tracked, f).not.toContain(f);
  });
});

describe('brand', () => {
  it('PUT brand writes colors, fonts and tone; an unknown logoAssetId is 404', async () => {
    const { A, B } = await setup();
    const id = (await A('POST', '/projects', { externalRef: 'b', name: 'Brand' })).json().projectId as string;
    const ok = await A('PUT', `/projects/${id}/brand`, {
      colors: [{ name: 'Ink', hex: '#112233' }, { hex: '#ff8800' }], fonts: [{ family: 'Inter', role: 'body' }], tone: 'Warm and direct',
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ colors: [{ name: 'Ink', hex: '#112233' }, { name: '#FF8800', hex: '#FF8800' }], tone: 'Warm and direct', fonts: [{ family: 'Inter', role: 'body', fetched: false }] });
    expect((await A('PUT', `/projects/${id}/brand`, { colors: [], fonts: [], logoAssetId: 'a_unknownunknownunknown00' })).statusCode).toBe(404);
    expect((await A('PUT', `/projects/${id}/brand`, { colors: [{ hex: 'red' }], fonts: [] })).statusCode).toBe(400);
    // Another client's project, and an asset of another client as the logo.
    expect((await B('PUT', `/projects/${id}/brand`, { colors: [], fonts: [] })).statusCode).toBe(404);
    site.set('https://cdn.example.com/logo.png', { body: PNG, type: 'image/png' });
    const asset = await A('POST', `/projects/${id}/assets`, { url: 'https://cdn.example.com/logo.png', externalRef: 'logo' });
    const bId = (await B('POST', '/projects', { externalRef: 'b', name: 'B' })).json().projectId as string;
    expect((await B('PUT', `/projects/${bId}/brand`, { colors: [], fonts: [], logoAssetId: asset.json().assetId })).statusCode).toBe(404);
    const withLogo = await A('PUT', `/projects/${id}/brand`, { colors: [], fonts: [], logoAssetId: asset.json().assetId });
    expect(withLogo.statusCode, withLogo.body).toBe(200);
    expect(withLogo.json().logoAssetId).toBe(asset.json().assetId);
  });
});

describe('assets', () => {
  it('POST assets from a URL: the fake https site serves a PNG', async () => {
    const { A, B } = await setup();
    const id = (await A('POST', '/projects', { externalRef: 'a', name: 'Assets' })).json().projectId as string;
    site.set('https://cdn.example.com/pic.png', { body: PNG, type: 'image/png' });
    const res = await A('POST', `/projects/${id}/assets`, { url: 'https://cdn.example.com/pic.png', externalRef: 'pic-1', fileName: 'renamed.png' });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ assetId: expect.stringMatching(/^a_/), kind: 'image', externalRef: 'pic-1' });
    // A repeat of the externalRef answers the same asset.
    const again = await A('POST', `/projects/${id}/assets`, { url: 'https://cdn.example.com/pic.png', externalRef: 'pic-1' });
    expect(again.statusCode).toBe(200);
    expect(again.json().assetId).toBe(res.json().assetId);
    // The same externalRef in another project is taken for good.
    const other = (await A('POST', '/projects', { externalRef: 'a-other', name: 'Other' })).json().projectId as string;
    const elsewhere = await A('POST', `/projects/${other}/assets`, { url: 'https://cdn.example.com/pic.png', externalRef: 'pic-1' });
    expect(elsewhere.statusCode).toBe(409);
    expect(elsewhere.json().error.code).toBe('external-ref-taken');
    const listed = await A('GET', `/projects/${id}/assets?externalRef=pic-1`);
    expect(listed.json().assets).toHaveLength(1);
    expect((await A('GET', `/projects/${id}/assets?externalRef=nope`)).json().assets).toEqual([]);
    expect((await A('GET', `/projects/${id}/assets`)).json().assets).toHaveLength(1);
    expect((await B('GET', `/projects/${id}/assets`)).statusCode).toBe(404);
    expect((await B('POST', `/projects/${id}/assets`, { url: 'https://cdn.example.com/pic.png', externalRef: 'x' })).statusCode).toBe(404);
  });

  it('refuses http, a private address, a bad body and a file over 200 MB with 400 invalid-request', async () => {
    const { A } = await setup();
    const id = (await A('POST', '/projects', { externalRef: 'a2', name: 'Assets' })).json().projectId as string;
    for (const url of ['http://127.0.0.1/x.png', 'http://cdn.example.com/x.png', 'https://intranet.test/x.png', 'https://127.0.0.1/x.png', 'ftp://x/y.png', 'nonsense']) {
      const res = await A('POST', `/projects/${id}/assets`, { url, externalRef: `r-${url}` });
      expect(res.statusCode, url).toBe(400);
      expect(res.json().error.code, url).toBe('invalid-request');
    }
    expect((await A('POST', `/projects/${id}/assets`, { url: 'https://cdn.example.com/x.png' })).statusCode).toBe(400);
    const big = UPLOAD_LIMITS.fileSize + 1;
    site.set('https://cdn.example.com/big.mp4', { type: 'video/mp4', body: () => new Response(new Uint8Array(big), { status: 200, headers: { 'content-type': 'video/mp4' } }) });
    const res = await A('POST', `/projects/${id}/assets`, { url: 'https://cdn.example.com/big.mp4', externalRef: 'big' });
    expect(res.statusCode, res.body.slice(0, 200)).toBe(400);
    expect(res.json().error.code).toBe('invalid-request');
    expect((await A('GET', `/projects/${id}/assets`)).json().assets).toEqual([]);
  });

  it('POST assets multipart stores the file and answers the same shape', async () => {
    const { A, projectDir } = await setup();
    const id = (await A('POST', '/projects', { externalRef: 'm', name: 'Upload' })).json().projectId as string;
    const body = multipart({ externalRef: 'up-1' }, { name: 'shot.png', type: 'image/png', bytes: PNG });
    const res = await A('POST', `/projects/${id}/assets`, body.payload as never, body.headers);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ assetId: expect.stringMatching(/^a_/), kind: 'image', externalRef: 'up-1' });
    expect(execFileSync('ls', [join(projectDir(id), 'assets')], { encoding: 'utf8' })).toContain('shot.png');
    const again = multipart({ externalRef: 'up-1' }, { name: 'shot.png', type: 'image/png', bytes: PNG });
    expect((await A('POST', `/projects/${id}/assets`, again.payload as never, again.headers)).statusCode).toBe(200);
    const noRef = multipart({}, { name: 'a.png', type: 'image/png', bytes: PNG });
    expect((await A('POST', `/projects/${id}/assets`, noRef.payload as never, noRef.headers)).statusCode).toBe(400);
    const noFile = multipart({ externalRef: 'z' });
    expect((await A('POST', `/projects/${id}/assets`, noFile.payload as never, noFile.headers)).statusCode).toBe(400);
    // Final review I5: staged in a temp file, passed on as a stream; no temp file is left, after a refusal neither.
    expect(readFileSync(join(projectDir(id), 'assets', 'shot.png')).equals(PNG)).toBe(true);
    const staging = join(dir, 'tmp', 'svc-uploads');
    expect(existsSync(staging) ? readdirSync(staging) : []).toEqual([]);
  });

  it('I5: one upload per client and two per server at once (429 rate-limited); a big file arrives whole', async () => {
    const { A, B, ws, projectDir } = await setup();
    const C = (() => {
      const k = new ServiceClients(p.db, key).create(ws, 'Third', (p.db.prepare('SELECT id FROM users LIMIT 1').get() as { id: string }).id, null).key;
      return (method: 'POST', url: string, payload: unknown, headers: Record<string, string>) =>
        app.inject({ method, url: `/api/svc/v1${url}`, headers: { authorization: `Bearer ${k}`, ...headers }, payload: payload as never });
    })();
    const ids = await Promise.all([A, B].map(async (who, i) => (await who('POST', '/projects', { externalRef: `u${i}`, name: `U${i}` })).json().projectId as string));
    const cId = (await C('POST', '/projects', { externalRef: 'u2', name: 'U2' }, {})).json().projectId as string;
    const bytes = Buffer.concat([PNG, randomBytes(8 * 1024 * 1024)]);
    const up = (ref: string) => multipart({ externalRef: ref }, { name: `${ref}.png`, type: 'image/png', bytes });
    // The same client twice at once: one waits its turn (429).
    const same = await Promise.all([up('s1'), up('s2')].map((b) => A('POST', `/projects/${ids[0]}/assets`, b.payload as never, b.headers)));
    expect(same.map((r) => r.statusCode).sort()).toEqual([201, 429]);
    const refused = same.find((r) => r.statusCode === 429)!;
    expect(refused.json().error.code).toBe('rate-limited');
    expect(refused.headers['retry-after']).toBeDefined();
    // Three clients at once: the server takes two.
    const [t1, t2, t3] = [up('t1'), up('t2'), up('t3')];
    const three = await Promise.all([
      A('POST', `/projects/${ids[0]}/assets`, t1.payload as never, t1.headers),
      B('POST', `/projects/${ids[1]}/assets`, t2.payload as never, t2.headers),
      C('POST', `/projects/${cId}/assets`, t3.payload, t3.headers),
    ].map(async (r) => (await r).statusCode));
    expect(three.filter((c) => c === 201)).toHaveLength(2);
    expect(three.filter((c) => c === 429)).toHaveLength(1);
    // Freed once done: the next one goes through, byte for byte.
    const next = up('n1');
    expect((await A('POST', `/projects/${ids[0]}/assets`, next.payload as never, next.headers)).statusCode).toBe(201);
    expect(readFileSync(join(projectDir(ids[0]!), 'assets', 'n1.png')).equals(bytes)).toBe(true);
    const staging = join(dir, 'tmp', 'svc-uploads');
    expect(existsSync(staging) ? readdirSync(staging) : []).toEqual([]);
  });
});
