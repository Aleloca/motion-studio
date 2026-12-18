// @vitest-environment node
/**
 * Remote MCP, Task 5 (spec §5.6): preview links. `preview_draft` and `preview_version` answer `<origin>/p/<token>`, a page on
 * the platform origin that needs no login and sets no cookie: it hosts the sandboxed runtime iframe of `PREVIEW_ORIGIN` and
 * drives it by postMessage. A draft's session reads the draft folder live (read-only); an unknown or expired token is 404.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COMPOSITION_PLACEHOLDER } from '@motion-studio/composition-runtime/page';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { startCompositionServer, type CompositionServer } from '../src/compositions/composition-server.ts';
import { MAX_LINK_PREVIEW_SESSIONS, MAX_PREVIEW_SESSIONS } from '../src/creatives/previews.ts';
import { Git } from '../src/git.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { totpCode } from '../src/platform/crypto.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { mcpMayReach } from '../src/platform/mcp/allow-list.ts';
import { McpConnections } from '../src/platform/mcp/connections.ts';
import { registerPreviewLinks } from '../src/platform/mcp/links.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const REDIRECT = 'http://127.0.0.1:5123/callback';
const CLIENT_ID = 'https://claude.ai/oauth/claude-code-client-metadata';
const FORMAT = 'instagram-post-1x1';

let dir: string;
let dist: string;
let app: FastifyInstance;
let p: PlatformDb;
let acc: Accounts;
let wss: Workspaces;
let conns: McpConnections;
let origin: string;
let port: number;
let previewOrigin: string;
let comp: Promise<CompositionServer> | null;
const clients: Client[] = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-mcp-preview-'));
  // A stand-in runtime build: its page is the placeholder the composition server fills with the composition.
  dist = join(dir, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'index.html'), `<!doctype html><html><head>${COMPOSITION_PLACEHOLDER}</head><body></body></html>`);
  for (const f of ['runtime.js', 'layer.js', 'preview.js', 'clock.js']) writeFileSync(join(dist, f), '/* */');
  const key = randomBytes(32);
  p = openPlatformDb(dir);
  acc = new Accounts(p, key);
  wss = new Workspaces(p, dir);
  conns = new McpConnections(p, Date.now);
  comp = null;
  const uiOrigins = () => (origin ? [origin] : []);
  const compositionServer = () => (comp ??= startCompositionServer({ uiOrigins, publicOrigin: previewOrigin, distDir: dist }));
  const host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key,
    baseDeps: {
      git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
      sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins, compositionServer,
    },
  });
  app = await buildPlatformApp({
    dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: () => {},
    preview: { origin: () => previewOrigin, server: compositionServer },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  port = address.port;
  origin = `http://127.0.0.1:${port}`;
  previewOrigin = `http://preview.localhost:${port}`;
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await app?.close();
  await (await comp?.catch(() => null))?.close();
  p.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Answer { status: number; headers: IncomingHttpHeaders; body: string }
/** A GET to the platform's port with any `Host` (fetch cannot set one). */
function get(path: string, headers: Record<string, string> = {}, to = port): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: to, path, method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

let n = 0;
async function person(name: string) {
  const email = `p${++n}@x.test`;
  const { token: invite } = acc.createInvite({ email, isAdmin: false, createdBy: null });
  const user = (await acc.acceptInvite(invite, { name, password: PW })).user;
  const { secret } = acc.beginTotp(user.id);
  acc.confirmTotp(user.id, totpCode(secret, Math.floor(Date.now() / 30_000)));
  const verifier = randomBytes(32).toString('base64url');
  const code = conns.createCode({
    userId: user.id, clientId: CLIENT_ID, clientName: 'Claude', codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
    redirectUri: REDIRECT, resource: `${origin}/mcp`,
  });
  const pair = conns.exchangeCode({ code, codeVerifier: verifier, redirectUri: REDIRECT, clientId: CLIENT_ID });
  if (!pair) throw new Error('no token');
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: `10.8.0.${n}` });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const totp = await app.inject({ method: 'POST', url: '/api/auth/totp', headers: { cookie }, payload: { code: totpCode(secret, Math.floor(Date.now() / 30_000) + 1) } });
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

const composition = (fill: string) => JSON.stringify({
  $schema: 'motion-studio/composition@1', width: 1080, height: 1080, fps: 30, duration: 4, background: '#101010', fonts: [], scenes: [],
  tracks: [{ id: 'visual', kind: 'visual', clips: [{ id: 'bg', type: 'shape', start: 0, duration: 4, props: { x: 0, y: 0, width: 1080, height: 1080, fill } }] }],
}, null, 2);

/** Mia (member) with a creative at v1 (fill #2060c0), and her draft opened on it. */
async function setup() {
  const mia = await person('Mia');
  const ws = wss.create('A', mia.user.id);
  wss.setMember(ws.id, mia.user.id, 'member', { isServerAdmin: true });
  const ui = (method: 'GET' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url: `/api/w/${ws.id}${url}`, headers: { cookie: mia.cookie }, ...(payload ? { payload } : {}) });
  expect((await ui('POST', '/projects', { name: 'Acme' })).statusCode).toBeLessThan(300);
  const created = await ui('POST', '/projects/acme/creatives', {
    title: 'Promo', generate: false, brief: { goal: 'g', message: '', formats: [FORMAT], durationSec: 4, assets: [], notes: '' },
  });
  expect(created.statusCode, created.body).toBeLessThan(300);
  const slug = (created.json() as { slug: string }).slug;
  const at = { workspace: ws.id, project: 'acme', creative: slug };
  const m = await connect(mia.token);
  expect((await call(m, 'open_draft', at)).isError).toBeFalsy();
  expect((await call(m, 'write_file', { ...at, path: `compositions/${FORMAT}/composition.json`, text: composition('#2060c0') })).isError).toBeFalsy();
  expect(text(await call(m, 'save_draft', { ...at, message: 'first cut' }))).toBe('Saved as v1. The draft is closed.');
  expect((await call(m, 'open_draft', at)).isError).toBeFalsy();
  return { mia, at, m, ui, slug };
}

/** The `{ url, expiresAt }` a preview tool answered. */
function linkOf(r: ToolResult): { url: string; expiresAt: string; token: string } {
  expect(r.isError, text(r)).toBeFalsy();
  const m = /\{[^]*\}/.exec(text(r));
  const v = JSON.parse(m![0]) as { url: string; expiresAt: string };
  const token = new URL(v.url).pathname.split('/')[2]!;
  return { ...v, token };
}

/** The runtime page of a preview token, through the preview host. */
const runtimePage = (token: string) => get(`/${token}/runtime/index.html?mode=preview&parentOrigin=${encodeURIComponent(origin)}`, { host: `preview.localhost:${port}` });

describe('preview links through the MCP', { timeout: 120_000 }, () => {
  it('the preview routes are allow-listed', () => {
    expect(mcpMayReach('POST', '/api/w/x/projects/p/creatives/c/draft/preview-session')).toBe(true);
    expect(mcpMayReach('POST', '/api/w/x/projects/p/creatives/c/versions/3/preview-session')).toBe(true);
    expect(mcpMayReach('DELETE', '/api/w/x/projects/p/creatives/c/versions/3/preview-session/t')).toBe(false);
    expect(mcpMayReach('POST', '/api/w/x/projects/p/brand/draft/preview-session')).toBe(false);
  });

  it('preview_draft returns a /p link that serves an HTML host page with the runtime iframe', async () => {
    const { at, m } = await setup();
    const link = linkOf(await call(m, 'preview_draft', { ...at, format: FORMAT }));
    expect(link.url).toMatch(new RegExp(`^${origin}/p/[A-Za-z0-9_-]{43}$`));
    expect(Date.parse(link.expiresAt)).toBeGreaterThan(Date.now() + 25 * 60_000);
    const page = await get(new URL(link.url).pathname);
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toMatch(/^text\/html/);
    expect(String(page.headers['content-security-policy'])).toContain(`frame-src ${previewOrigin}`);
    expect(String(page.headers['content-security-policy'])).toContain("default-src 'none'");
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect(page.headers['cache-control']).toBe('no-store');
    const frame = `${previewOrigin}/${link.token}/runtime/index.html?mode=preview&amp;parentOrigin=${encodeURIComponent(origin)}`;
    expect(page.body).toContain(`src="${frame}"`);
    expect(page.body).toContain('sandbox="allow-scripts"');
    // It drives the runtime: play, pause and seek, by postMessage.
    for (const cmd of ["type: 'play'", "type: 'pause'", "type: 'seek'"]) expect(page.body).toContain(cmd);
  });

  it('the draft preview serves the draft\'s composition.json, not the version\'s', async () => {
    const { at, m } = await setup();
    expect((await call(m, 'write_file', { ...at, path: `compositions/${FORMAT}/composition.json`, text: composition('#c02060') })).isError).toBeFalsy();
    const draft = linkOf(await call(m, 'preview_draft', { ...at, format: FORMAT }));
    const page = await runtimePage(draft.token);
    expect(page.status, page.body).toBe(200);
    expect(page.body).toContain('#c02060');
    expect(page.body).not.toContain('#2060c0');
    // The draft's folder is served with no version segment, and nothing above it.
    expect(page.body).toContain(`"base":"../compositions/${FORMAT}/"`);
    // preview_version shows the saved version.
    const version = linkOf(await call(m, 'preview_version', { ...at, version: 1, format: FORMAT }));
    const v = await runtimePage(version.token);
    expect(v.status).toBe(200);
    expect(v.body).toContain('#2060c0');
    expect(v.body).not.toContain('#c02060');
    expect((await get(new URL(version.url).pathname)).status).toBe(200);
  });

  it('a draft\'s links end when it is saved or discarded; a version\'s link stays (decision 2245)', async () => {
    const { at, m } = await setup();
    expect((await call(m, 'write_file', { ...at, path: `compositions/${FORMAT}/composition.json`, text: composition('#c02060') })).isError).toBeFalsy();
    const draft = linkOf(await call(m, 'preview_draft', { ...at, format: FORMAT }));
    const version = linkOf(await call(m, 'preview_version', { ...at, version: 1, format: FORMAT }));
    expect((await get(new URL(draft.url).pathname)).status).toBe(200);
    const saved = await call(m, 'save_draft', { ...at, message: 'pink' });
    expect(saved.isError, JSON.stringify(saved)).toBeFalsy();
    expect((await get(new URL(draft.url).pathname)).status).toBe(404);
    expect((await get(new URL(version.url).pathname)).status).toBe(200);
    expect((await call(m, 'open_draft', at)).isError).toBeFalsy();
    expect((await call(m, 'write_file', { ...at, path: `compositions/${FORMAT}/composition.json`, text: composition('#30a050') })).isError).toBeFalsy();
    const second = linkOf(await call(m, 'preview_draft', { ...at, format: FORMAT }));
    expect((await call(m, 'discard_draft', at)).isError).toBeFalsy();
    expect((await get(new URL(second.url).pathname)).status).toBe(404);
  });

  it('writing to the draft after minting is seen on renew', async () => {
    const { at, m } = await setup();
    const draft = linkOf(await call(m, 'preview_draft', { ...at, format: FORMAT }));
    expect((await runtimePage(draft.token)).body).toContain('#2060c0');
    expect((await call(m, 'write_file', { ...at, path: `compositions/${FORMAT}/composition.json`, text: composition('#30a050') })).isError).toBeFalsy();
    // The same token, reloaded: the folder is read live (no renewal needed).
    const again = await runtimePage(draft.token);
    expect(again.status).toBe(200);
    expect(again.body).toContain('#30a050');
    expect(again.body).not.toContain('#2060c0');
  });

  it('the UI\'s live sessions never evict a link: links have a cap of their own', async () => {
    const { at, m, ui, slug } = await setup();
    const draft = linkOf(await call(m, 'preview_draft', { ...at, format: FORMAT }));
    const version = linkOf(await call(m, 'preview_version', { ...at, version: 1, format: FORMAT }));
    // A colleague's player and hover previews: more than the UI's cap, all minted after the links.
    const uiTokens: string[] = [];
    for (let i = 0; i < MAX_PREVIEW_SESSIONS + 1; i++) {
      const r = await ui('POST', `/projects/acme/creatives/${slug}/versions/1/preview-session`, { format: FORMAT, parentOrigin: origin });
      expect(r.statusCode, r.body).toBe(200);
      uiTokens.push((r.json() as { token: string }).token);
    }
    for (const l of [draft, version]) {
      expect((await get(new URL(l.url).pathname)).status).toBe(200);
      expect((await runtimePage(l.token)).status).toBe(200);
    }
    // The UI's own cap still holds: its oldest ended.
    expect((await runtimePage(uiTokens[0]!)).status).toBe(404);
    expect((await runtimePage(uiTokens.at(-1)!)).status).toBe(200);
    // Past the links' cap, the oldest link ends first, and the UI's sessions stay.
    for (let i = 0; i < MAX_LINK_PREVIEW_SESSIONS - 1; i++) linkOf(await call(m, 'preview_draft', { ...at, format: FORMAT }));
    expect((await get(new URL(draft.url).pathname)).status).toBe(404);
    expect((await get(new URL(version.url).pathname)).status).toBe(200);
    expect((await runtimePage(uiTokens.at(-1)!)).status).toBe(200);
  });

  it('an unknown token gives a 404 page', async () => {
    const page = await get(`/p/${randomBytes(32).toString('base64url')}`);
    expect(page.status).toBe(404);
    expect(page.headers['content-type']).toMatch(/^text\/html/);
    expect(page.body).not.toContain('<iframe');
    for (const bad of ['/p/short', '/p/..%2f..', '/p/']) expect((await get(bad)).status).toBe(404);
  });

  it('/p pages need no cookie and never set one', async () => {
    const { mia, at, m } = await setup();
    const link = linkOf(await call(m, 'preview_draft', { ...at, format: FORMAT }));
    const path = new URL(link.url).pathname;
    const bare = await get(path);
    expect(bare.status).toBe(200);
    expect(bare.headers['set-cookie']).toBeUndefined();
    const withCookie = await get(path, { cookie: mia.cookie });
    expect(withCookie.status).toBe(200);
    expect(withCookie.headers['set-cookie']).toBeUndefined();
    const missing = await get(`/p/${randomBytes(32).toString('base64url')}`, { cookie: mia.cookie });
    expect(missing.status).toBe(404);
    expect(missing.headers['set-cookie']).toBeUndefined();
  });
});

describe('the /p page on its own', () => {
  let work: string;
  let server: CompositionServer;
  let small: FastifyInstance;
  beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'ms-plink-')); });
  afterEach(async () => { await small?.close(); await server?.close(); rmSync(work, { recursive: true, force: true }); });

  it('an expired token gives a 404 page; a session for another parent origin is never hosted', async () => {
    const creative = join(work, 'project', 'creatives', 'c');
    mkdirSync(join(creative, 'outputs', 'v1', 'compositions', 'story'), { recursive: true });
    let clock = Date.now();
    const ui = 'http://127.0.0.1:4400';
    server = await startCompositionServer({ uiOrigins: [ui, 'http://other.test'], publicOrigin: 'http://preview.localhost:4400', now: () => clock, ttlMs: 60_000 });
    small = Fastify();
    registerPreviewLinks(small, { origin: ui, preview: { origin: () => 'http://preview.localhost:4400', server: async () => server } });
    await small.ready();
    const base = { creativeDir: creative, versionDir: 'outputs/v1', format: 'story', composition: {} };
    const s = await server.mintSession({ ...base, mode: 'preview', parentOrigin: ui });
    expect((await small.inject({ method: 'GET', url: `/p/${s.token}` })).statusCode).toBe(200);
    const other = await server.mintSession({ ...base, mode: 'preview', parentOrigin: 'http://other.test' });
    expect((await small.inject({ method: 'GET', url: `/p/${other.token}` })).statusCode).toBe(404);
    const render = await server.mintSession({ ...base, mode: 'render' });
    expect((await small.inject({ method: 'GET', url: `/p/${render.token}` })).statusCode).toBe(404);
    clock += 60_001;
    const expired = await small.inject({ method: 'GET', url: `/p/${s.token}` });
    expect(expired.statusCode).toBe(404);
    expect(expired.headers['content-type']).toMatch(/^text\/html/);
    expect(expired.body).not.toContain('<iframe');
  });
});
