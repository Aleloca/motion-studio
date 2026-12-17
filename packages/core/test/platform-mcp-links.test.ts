// @vitest-environment node
/**
 * Remote MCP, Task 6 (spec §5.7, §5.8): files from the person's computer and downloads from a link.
 * - `upload_link` answers `<origin>/u/<token>` (15 minutes, one person, one project, one scope): a small page with a file
 *   picker, and a multipart `POST` (from that page or `curl -F`, no cookie) that goes through the core's asset upload route
 *   as the person (its limits: 200 MiB a file, 50 files). `upload_status` lists what arrived.
 * - `import_from_url` stores a file already online (safe fetch: no private address), registered like an upload.
 * - `signDownload` signs `<origin>/d/<ws>.<project>.<download>/<name|zip>?e=&s=`: the core's download route streams it with
 *   an internal actor, audited `export.downloaded` via mcp.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { messages } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { DownloadArea } from '../src/creatives/download-area.ts';
import { Git } from '../src/git.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { totpCode } from '../src/platform/crypto.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { mcpMayReach } from '../src/platform/mcp/allow-list.ts';
import { McpConnections } from '../src/platform/mcp/connections.ts';
import { downloadLink, signDownload } from '../src/platform/mcp/links.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import type { Transport } from '../src/providers/safe-fetch.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const REDIRECT = 'http://127.0.0.1:5123/callback';
const CLIENT_ID = 'https://claude.ai/oauth/claude-code-client-metadata';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const MIN = 60_000;

let dir: string;
let app: FastifyInstance;
let p: PlatformDb;
let acc: Accounts;
let wss: Workspaces;
let conns: McpConnections;
let origin: string;
let clock: number;
/** What the stub site serves, by URL (`fetched` records every URL the transport was asked for). */
let site: Map<string, { body: Buffer; type: string }>;
let fetched: string[];
const clients: Client[] = [];

/** The stub network: public names resolve to a public address, `intranet.test` to a private one. */
const lookup = async (host: string) => [{ address: host === 'intranet.test' ? '10.0.0.7' : '93.184.216.34', family: 4 as const }];
const transport: Transport = async (url, _init, resolve) => {
  await resolve(url.hostname);
  fetched.push(url.href);
  const f = site.get(url.href);
  return f ? new Response(new Uint8Array(f.body), { status: 200, headers: { 'content-type': f.type } }) : new Response('no', { status: 404 });
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-mcp-links-'));
  clock = Date.now();
  site = new Map();
  fetched = [];
  const key = randomBytes(32);
  p = openPlatformDb(dir);
  // The test's clock, as the platform's: the second factor's codes are computed and checked at the same time.
  acc = new Accounts(p, key, () => clock);
  wss = new Workspaces(p, dir);
  conns = new McpConnections(p, () => clock);
  const host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key, now: () => clock,
    baseDeps: {
      git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
      sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
      importHttp: { transport, lookup },
    },
  });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: () => {}, now: () => clock });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  origin = `http://127.0.0.1:${address.port}`;
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await app?.close();
  try { p.close(); } catch { /* the app closed it */ }
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
async function person(name: string) {
  const email = `p${++n}@x.test`;
  const { token: invite } = acc.createInvite({ email, isAdmin: false, createdBy: null });
  const user = (await acc.acceptInvite(invite, { name, password: PW })).user;
  const { secret } = acc.beginTotp(user.id);
  acc.confirmTotp(user.id, totpCode(secret, Math.floor(clock / 30_000)));
  const verifier = randomBytes(32).toString('base64url');
  const code = conns.createCode({
    userId: user.id, clientId: CLIENT_ID, clientName: 'Claude', codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
    redirectUri: REDIRECT, resource: `${origin}/mcp`,
  });
  const pair = conns.exchangeCode({ code, codeVerifier: verifier, redirectUri: REDIRECT, clientId: CLIENT_ID });
  if (!pair) throw new Error('no token');
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: `10.9.0.${n}` });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const totp = await app.inject({ method: 'POST', url: '/api/auth/totp', headers: { cookie }, payload: { code: totpCode(secret, Math.floor(clock / 30_000) + 1) } });
  expect(totp.statusCode, totp.body).toBe(200);
  return { user, token: pair.access_token, cookie };
}

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(client);
  return client;
}

type ToolResult = { isError?: boolean; content: Array<{ type: string; text?: string }> };
const call = async (c: Client, name: string, args: Record<string, unknown>) => (await c.callTool({ name, arguments: args })) as ToolResult;
const text = (r: ToolResult) => r.content.filter((x) => x.type === 'text').map((x) => x.text).join('\n');
/** The JSON object a tool answered after its sentence. */
function jsonOf<T>(r: ToolResult): T {
  expect(r.isError, text(r)).toBeFalsy();
  return JSON.parse(/\{[^]*\}/.exec(text(r))![0]) as T;
}

/** Mia (member) and Vic (viewer) in workspace A, which has the projects acme and other. */
async function setup() {
  const mia = await person('Mia');
  const vic = await person('Vic');
  const ws = wss.create('A', mia.user.id);
  wss.setMember(ws.id, mia.user.id, 'member', { isServerAdmin: true });
  wss.setMember(ws.id, vic.user.id, 'viewer', { isServerAdmin: true });
  const ui = (method: 'GET' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url: `/api/w/${ws.id}${url}`, headers: { cookie: mia.cookie }, ...(payload ? { payload } : {}) });
  expect((await ui('POST', '/projects', { name: 'Acme' })).statusCode).toBeLessThan(300);
  expect((await ui('POST', '/projects', { name: 'Other' })).statusCode).toBeLessThan(300);
  const m = await connect(mia.token);
  const v = await connect(vic.token);
  const assets = async (project = 'acme') => ((await ui('GET', `/projects/${project}/assets`)).json() as { assets: Array<{ file: string; origin: string; sourceUrl: string | null; referenceFor?: string[] }> }).assets;
  return { mia, vic, ws, ui, m, v, assets };
}

/** A multipart body of `count` small PNGs, as `curl -F` or a browser would send it. */
function form(count: number, stem = 'shot'): FormData {
  const f = new FormData();
  for (let i = 0; i < count; i++) f.append('file', new Blob([PNG], { type: 'image/png' }), `${stem}-${i + 1}.png`);
  return f;
}

const tokenOf = (url: string) => new URL(url).pathname.split('/')[2]!;

describe('upload links', { timeout: 60_000 }, () => {
  it('the routes are allow-listed', () => {
    expect(mcpMayReach('POST', '/api/w/x/projects/p/upload-links')).toBe(true);
    expect(mcpMayReach('GET', '/api/w/x/projects/p/upload-links/t')).toBe(true);
    expect(mcpMayReach('POST', '/api/w/x/projects/p/assets/import-url')).toBe(true);
    expect(mcpMayReach('POST', '/api/w/x/projects/p/assets')).toBe(true);
    expect(mcpMayReach('DELETE', '/api/w/x/projects/p/upload-links/t')).toBe(false);
    expect(mcpMayReach('POST', '/api/w/x/projects/p/references')).toBe(false);
  });

  it('the answer has the whole step to allow this server in claude.ai, ready to pass on', async () => {
    const { ws, m } = await setup();
    const t = text(await call(m, 'upload_link', { workspace: ws.id, project: 'acme' }));
    for (const part of ['https://claude.ai/settings/capabilities', 'code execution', 'network egress', 'additional allowed domains', `add ${new URL(origin).hostname} `,
      'without https://', 'Team and Enterprise', 'organization owner', 'Organization settings → Capabilities', 'pick the file']) expect(t).toContain(part);
    expect(t).not.toContain('studio.example.com');
  });

  it('a result that names the scope says Assets or references, never library', async () => {
    const { ws, m } = await setup();
    site.set('https://cdn.example.com/a.png', { body: PNG, type: 'image/png' });
    for (const [scope, name] of [['library', 'Assets'], ['reference', 'references']] as const) {
      for (const [tool, args] of [['upload_link', {}], ['import_from_url', { url: 'https://cdn.example.com/a.png' }]] as const) {
        const r = await call(m, tool, { workspace: ws.id, project: 'acme', scope, ...args });
        expect(r.isError, text(r)).toBeFalsy();
        expect(text(r).split('\n')[0], `${tool} ${scope}`).toContain(name);
        expect(text(r), `${tool} ${scope}`).not.toMatch(/librar/i);
      }
    }
  });

  it('upload link: browser page renders; multipart POST stores two files in the library; status lists them', async () => {
    const { ws, m, assets } = await setup();
    const link = jsonOf<{ url: string; expiresAt: string }>(await call(m, 'upload_link', { workspace: ws.id, project: 'acme', scope: 'library' }));
    expect(link.url).toMatch(new RegExp(`^${origin}/u/[A-Za-z0-9_-]{43}$`));
    expect(Date.parse(link.expiresAt)).toBe(clock + 15 * MIN);
    // Only the token's hash is stored.
    const rows = p.db.prepare('SELECT * FROM upload_links').all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(tokenOf(link.url));

    const page = await fetch(link.url);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toMatch(/^text\/html/);
    expect(page.headers.get('set-cookie')).toBeNull();
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.headers.get('x-content-type-options')).toBe('nosniff');
    const csp = String(page.headers.get('content-security-policy'));
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'self'");
    const html = await page.text();
    expect(html).toContain('type="file"');
    expect(html).toContain('multiple');
    expect(html).toContain('enctype="multipart/form-data"');

    // The page's form, as a browser posts it (same origin, asks for HTML back).
    const posted = await fetch(link.url, { method: 'POST', body: form(2), headers: { origin, accept: 'text/html' } });
    expect(posted.status, await posted.clone().text()).toBe(201);
    expect(posted.headers.get('content-type')).toMatch(/^text\/html/);
    expect(await posted.text()).toContain('shot-2.png');
    expect((await assets()).map((a) => a.file).sort()).toEqual(['shot-1.png', 'shot-2.png']);
    expect((await assets()).every((a) => a.origin === 'upload' && a.referenceFor === undefined)).toBe(true);

    const status = jsonOf<{ files: Array<{ name: string; size: number; path: string }> }>(await call(m, 'upload_status', { workspace: ws.id, project: 'acme', link: link.url }));
    expect(status.files).toEqual([
      { name: 'shot-1.png', size: PNG.length, path: 'assets/shot-1.png' },
      { name: 'shot-2.png', size: PNG.length, path: 'assets/shot-2.png' },
    ]);
    // Committed and audited as the person's Claude.
    const audit = new AuditLog(p).query({}).entries.filter((e) => e.action === 'core.request' && e.workspaceId === ws.id);
    const upload = audit.find((e) => (e.details as { method?: string }).method === 'POST' && e.target === '/api/projects/:slug/assets');
    expect(upload?.client).toBe('mcp');
    expect(upload?.actorLabel).toContain('Claude');
  });

  it('upload link works with curl -F (multipart, no cookie), and the reference scope marks the files', async () => {
    const { ws, m, assets } = await setup();
    const link = jsonOf<{ url: string }>(await call(m, 'upload_link', { workspace: ws.id, project: 'acme', scope: 'reference' }));
    const res = await app.inject({ method: 'POST', url: new URL(link.url).pathname, payload: form(1, 'ref'), headers: { 'user-agent': 'curl/8.7.1', accept: '*/*' } });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.json()).toEqual({ files: [{ name: 'ref-1.png', size: PNG.length, path: 'assets/ref-1.png' }] });
    // A reference only: not among the library's files, but stored in assets/ with its marker.
    expect(await assets()).toEqual([]);
    expect(existsSync(join(dir, 'workspaces', ws.id, 'projects', 'acme', 'assets', 'ref-1.png'))).toBe(true);
  });

  it('upload link refuses after 15 minutes, for another project, and above 50 files', async () => {
    const { ws, m, v, assets } = await setup();
    const link = jsonOf<{ url: string }>(await call(m, 'upload_link', { workspace: ws.id, project: 'acme', scope: 'library' }));
    const path = new URL(link.url).pathname;

    // 51 files in one go: the upload's own limit, nothing stored.
    const many = await app.inject({ method: 'POST', url: path, payload: form(51) });
    expect(many.statusCode, many.body).toBe(413);
    expect(await assets()).toEqual([]);
    const left = readdirSync(join(dir, 'workspaces', ws.id, 'projects', 'acme', 'assets')).filter((f) => f !== 'assets.json' && f !== '.gitkeep');
    expect(left).toEqual([]);

    // The link is bound to acme: its status is not another project's, nor another person's.
    const other = await call(m, 'upload_status', { workspace: ws.id, project: 'other', link: link.url });
    expect(other.isError).toBe(true);
    expect([messages('en').errors.notFound, messages('it').errors.notFound]).toContain(text(other));

    // A viewer gets the UI's refusal.
    const viewer = await call(v, 'upload_link', { workspace: ws.id, project: 'acme', scope: 'library' });
    expect(viewer.isError).toBe(true);
    expect([messages('en').platform.roleTooLow, messages('it').platform.roleTooLow]).toContain(text(viewer));

    // An unknown token.
    expect((await app.inject({ method: 'GET', url: `/u/${'x'.repeat(43)}` })).statusCode).toBe(404);

    // 15 minutes later: the page and the POST are refused, nothing stored.
    clock += 15 * MIN + 1;
    const page = await app.inject({ method: 'GET', url: path });
    expect(page.statusCode).toBe(410);
    const late = await app.inject({ method: 'POST', url: path, payload: form(1) });
    expect(late.statusCode).toBe(410);
    expect(late.json().code).toBe('upload-link-expired');
    expect(await assets()).toEqual([]);
  });

  it('a link stops taking files once it has received 50', async () => {
    const { ws, m } = await setup();
    const link = jsonOf<{ url: string }>(await call(m, 'upload_link', { workspace: ws.id, project: 'acme', scope: 'library' }));
    const path = new URL(link.url).pathname;
    expect((await app.inject({ method: 'POST', url: path, payload: form(50) })).statusCode).toBe(201);
    const more = await app.inject({ method: 'POST', url: path, payload: form(1, 'extra') });
    expect(more.statusCode).toBe(413);
    expect(more.json().code).toBe('upload-link-full');
  });

  it('a link never holds more than 50 files: 49 then 2 is refused whole, then 1 fits', async () => {
    const { ws, m, assets } = await setup();
    const link = jsonOf<{ url: string }>(await call(m, 'upload_link', { workspace: ws.id, project: 'acme', scope: 'library' }));
    const path = new URL(link.url).pathname;
    expect((await app.inject({ method: 'POST', url: path, payload: form(49) })).statusCode).toBe(201);
    const two = await app.inject({ method: 'POST', url: path, payload: form(2, 'extra') });
    expect(two.statusCode, two.body).toBe(413);
    expect((await assets()).length).toBe(49);
    expect((await app.inject({ method: 'POST', url: path, payload: form(1, 'last') })).statusCode).toBe(201);
    expect((await assets()).length).toBe(50);
    expect((await app.inject({ method: 'POST', url: path, payload: form(1, 'over') })).json().code).toBe('upload-link-full');
  });

  it('two uploads at once on one link never take it past 50 files', async () => {
    const { ws, m, assets } = await setup();
    const link = jsonOf<{ url: string }>(await call(m, 'upload_link', { workspace: ws.id, project: 'acme', scope: 'library' }));
    const path = new URL(link.url).pathname;
    const [a, b] = await Promise.all([
      app.inject({ method: 'POST', url: path, payload: form(30, 'a') }),
      app.inject({ method: 'POST', url: path, payload: form(30, 'b') }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 413]);
    expect((await assets()).length).toBe(30);
    const status = jsonOf<{ files: unknown[] }>(await call(m, 'upload_status', { workspace: ws.id, project: 'acme', link: link.url }));
    expect(status.files).toHaveLength(30);
  });

  it('the upload-link route is for the MCP only', async () => {
    const { ws, ui } = await setup();
    expect((await ui('POST', '/projects/acme/upload-links', { scope: 'library' })).statusCode).toBe(404);
  });
});

describe('import_from_url', { timeout: 60_000 }, () => {
  it('import_from_url refuses private addresses and stores a public file', async () => {
    const { ws, m, v, assets } = await setup();
    site.set('https://cdn.example.com/media/logo%20final.png', { body: PNG, type: 'image/png' });
    for (const url of ['http://127.0.0.1/a.png', 'http://intranet.test/a.png', 'http://[::1]/a.png', 'file:///etc/passwd']) {
      const r = await call(m, 'import_from_url', { workspace: ws.id, project: 'acme', url, scope: 'library' });
      expect(r.isError, url).toBe(true);
    }
    expect(fetched).toEqual([]);
    expect(await assets()).toEqual([]);

    const r = jsonOf<{ asset: { file: string; origin: string; sourceUrl: string } }>(
      await call(m, 'import_from_url', { workspace: ws.id, project: 'acme', url: 'https://cdn.example.com/media/logo%20final.png', scope: 'library' }),
    );
    expect(r.asset.file).toBe('logo-final.png');
    expect(r.asset.origin).toBe('website');
    expect(r.asset.sourceUrl).toBe('https://cdn.example.com/media/logo%20final.png');
    expect((await assets()).map((a) => a.file)).toEqual(['logo-final.png']);

    // A viewer gets the UI's refusal.
    const viewer = await call(v, 'import_from_url', { workspace: ws.id, project: 'acme', url: 'https://cdn.example.com/media/logo%20final.png', scope: 'library' });
    expect(viewer.isError).toBe(true);
    // The route policy's own refusal (in the core's language).
    expect([messages('en').platform.roleTooLow, messages('it').platform.roleTooLow]).toContain(text(viewer));
    expect(fetched).toEqual(['https://cdn.example.com/media/logo%20final.png']);
  });
});

describe('signed downloads', { timeout: 60_000 }, () => {
  async function staged(wsId: string) {
    const area = new DownloadArea(join(dir, 'downloads', wsId), () => clock);
    const VIDEO = Buffer.from('fake mp4 bytes '.repeat(100));
    const { download } = await area.stage({ project: 'acme', creative: 'promo', title: 'Promo', date: '2026-12-17' }, async (d) => {
      writeFileSync(join(d, 'promo-v1.mp4'), VIDEO);
    });
    return { download, VIDEO };
  }

  it('signed download: a valid link streams the file; tampered sig 403; after expiresAt 410; audited via mcp', async () => {
    const { ws } = await setup();
    const { download, VIDEO } = await staged(ws.id);
    const url = downloadLink(origin, ws.id, 'acme', download.id, 'promo-v1.mp4', download.expiresAt);
    expect(url).toMatch(new RegExp(`^${origin}/d/${ws.id}\\.acme\\.${download.id}/promo-v1\\.mp4\\?e=${download.expiresAt}&s=[A-Za-z0-9_-]{43}$`));
    expect(new URL(url).searchParams.get('s')).toBe(signDownload(ws.id, 'acme', download.id, 'promo-v1.mp4', download.expiresAt));

    // No cookie, no session.
    const ok = await fetch(url);
    expect(ok.status).toBe(200);
    expect(Buffer.from(await ok.arrayBuffer())).toEqual(VIDEO);
    expect(ok.headers.get('content-disposition')).toContain('promo-v1.mp4');
    expect(ok.headers.get('set-cookie')).toBeNull();
    expect(ok.headers.get('referrer-policy')).toBe('no-referrer');
    // A range, like the core route.
    const part = await fetch(url, { headers: { range: 'bytes=5-9' } });
    expect(part.status).toBe(206);
    expect(Buffer.from(await part.arrayBuffer())).toEqual(VIDEO.subarray(5, 10));
    // The zip.
    const zip = await fetch(downloadLink(origin, ws.id, 'acme', download.id, 'zip', download.expiresAt));
    expect(zip.status).toBe(200);
    expect(zip.headers.get('content-type')).toBe('application/zip');
    await zip.arrayBuffer();

    // Tampered: another file, another project, another signature.
    const u = new URL(url);
    const sig = u.searchParams.get('s')!;
    const flipped = `${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
    expect((await fetch(`${origin}${u.pathname}?e=${download.expiresAt}&s=${flipped}`)).status).toBe(403);
    expect((await fetch(`${origin}${u.pathname}?e=${download.expiresAt}&s=${sig.startsWith('A') ? 'B' : 'A'}${sig.slice(1)}`)).status).toBe(403);
    expect((await fetch(`${origin}/d/${ws.id}.other.${download.id}/promo-v1.mp4?e=${download.expiresAt}&s=${sig}`)).status).toBe(403);
    expect((await fetch(`${origin}/d/${ws.id}.acme.${download.id}/zip?e=${download.expiresAt}&s=${sig}`)).status).toBe(403);
    expect((await fetch(`${origin}${u.pathname}?e=${download.expiresAt + 1}&s=${sig}`)).status).toBe(403);
    expect((await fetch(`${origin}${u.pathname}`)).status).toBe(403);

    // After expiresAt.
    clock = download.expiresAt + 1;
    const gone = await fetch(url);
    expect(gone.status).toBe(410);

    const entries = new AuditLog(p).query({}).entries.filter((e) => e.action === 'export.downloaded' && e.workspaceId === ws.id);
    expect(entries.map((e) => e.details)).toEqual(expect.arrayContaining([
      { project: 'acme', download: download.id, file: 'promo-v1.mp4', status: 200, via: 'mcp' },
      { project: 'acme', download: download.id, file: 'zip', status: 200, via: 'mcp' },
    ]));
    // A later range is not a new download.
    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.client === 'mcp')).toBe(true);
    expect(JSON.stringify(entries)).not.toContain(sig);
  });

  it('a project slug of 63 characters (the longest) and a 94-character file name still download', async () => {
    const { ws } = await setup();
    // The longest slug SLUG_RE allows (an imported project may have one); the download route checks the download's own.
    const project = `p${'x'.repeat(62)}`;
    const area = new DownloadArea(join(dir, 'downloads', ws.id), () => clock);
    const name = `${'n'.repeat(90)}.mp4`;
    const { download } = await area.stage({ project, creative: 'promo', title: 'Promo', date: '2026-12-17' }, async (d) => {
      writeFileSync(join(d, name), PNG);
    });
    expect(project).toHaveLength(63);
    const r = await fetch(downloadLink(origin, ws.id, project, download.id, name, download.expiresAt));
    expect(r.status).toBe(200);
    expect(Buffer.from(await r.arrayBuffer())).toEqual(PNG);
    const zip = await fetch(downloadLink(origin, ws.id, project, download.id, 'zip', download.expiresAt));
    expect(zip.status).toBe(200);
    await zip.arrayBuffer();
    // A path with more segments is no link.
    const u = new URL(downloadLink(origin, ws.id, project, download.id, name, download.expiresAt));
    expect((await fetch(`${origin}${u.pathname}/extra${u.search}`)).status).toBe(403);
  });

  it('a signed link to a download that is gone answers the core\'s 404', async () => {
    const { ws } = await setup();
    const url = downloadLink(origin, ws.id, 'acme', '0123456789abcdef', 'x.mp4', clock + 60 * MIN);
    const r = await fetch(url);
    expect(r.status).toBe(404);
    expect(((await r.json()) as { code: string }).code).toBe('download-expired');
  });
});
