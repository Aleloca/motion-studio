// @vitest-environment node
/**
 * Server phase 6, Task 1: the live preview on the platform. One composition server for every workspace core, reached by the
 * browser through `PREVIEW_ORIGIN` (a host of its own), which the platform forwards by `Host` to the composition server and
 * nowhere else; `GET /api/server-info` names that origin.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Agent, request, createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ManifestV2 } from '@motion-studio/shared';
import { readCompositionFolder } from '../src/compositions/composition-files.ts';
import { startCompositionServer, type CompositionServer } from '../src/compositions/composition-server.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { openPlatformDb } from '../src/platform/db.ts';
import { parsePreviewOrigin, startPlatformServer, withoutUserinfo, type PlatformServerOptions } from '../src/platform/main.ts';
import { registerPreviewForward } from '../src/platform/preview-forward.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const FORMAT = 'instagram-post-1x1';
const SIZE = 1080;
const DOT = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>';

const composition = () => ({
  $schema: 'motion-studio/composition@1', width: SIZE, height: SIZE, fps: 30, duration: 3, background: '#000000', fonts: [],
  scenes: [{ id: 's', start: 0, duration: 3 }],
  tracks: [{ id: 'fg', kind: 'visual', clips: [{ id: 'square', type: 'shape', start: 0, duration: 3, props: { x: 390, y: 390, width: 300, height: 300, fill: '#ffffff' } }] }],
});

interface Answer { status: number; headers: IncomingHttpHeaders; body: string }

/** A request to 127.0.0.1:`port` with any `Host` (fetch cannot set one). */
function send(port: number, path: string, headers: Record<string, string>, method = 'GET'): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

/** A port free right now (the platform is started on it with a `PREVIEW_ORIGIN` that names it). */
async function freePort(): Promise<number> {
  const s = createNetServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe('PREVIEW_ORIGIN (the env parser)', () => {
  const secure = { origin: 'https://studio.example.test', insecureCookies: false };

  it('PREVIEW_ORIGIN equal in host to PLATFORM_ORIGIN, missing with PLATFORM_ORIGIN set, or not an origin stops the start', () => {
    // The same host, whatever the port or the scheme.
    expect(() => parsePreviewOrigin('https://studio.example.test:8443', secure)).toThrow(/PREVIEW_ORIGIN/);
    expect(() => parsePreviewOrigin('https://studio.example.test', secure)).toThrow(/PREVIEW_ORIGIN/);
    expect(() => parsePreviewOrigin('http://studio.example.test:4400', { origin: 'http://studio.example.test', insecureCookies: true })).toThrow(/PREVIEW_ORIGIN/);
    // Missing while PLATFORM_ORIGIN is set (Secure cookies or not).
    expect(() => parsePreviewOrigin(undefined, secure)).toThrow(/PREVIEW_ORIGIN.*required/);
    expect(() => parsePreviewOrigin('', { origin: 'http://localhost:4400', insecureCookies: true })).toThrow(/PREVIEW_ORIGIN.*required/);
    // Not an origin: a path, a query, credentials, another scheme, garbage.
    for (const bad of ['https://preview.example.test/x', 'https://preview.example.test?a=1', 'https://u:hunter2@preview.example.test', 'ftp://preview.example.test', 'not a url']) {
      expect(() => parsePreviewOrigin(bad, secure), bad).toThrow(/PREVIEW_ORIGIN.*e\.g\. https:\/\/preview\.studio\.example\.com/);
    }
    // A start error never quotes credentials: neither a valid URL's nor one that does not parse.
    for (const bad of ['https://u:hunter2@preview.example.test', 'https://u:hunter2@bad host', 'http://u:hunter2@preview.example.test', 'u:hunter2@preview.example.test', 'u:hunter2@bad host']) {
      let message = '';
      try { parsePreviewOrigin(bad, secure); } catch (e) { message = (e as Error).message; }
      expect(message, bad).toMatch(/PREVIEW_ORIGIN/);
      expect(message, bad).not.toContain('hunter2');
    }
    // http: with Secure cookies.
    expect(() => parsePreviewOrigin('http://preview.example.test', secure)).toThrow(/PREVIEW_ORIGIN.*https/);
    // Without PLATFORM_ORIGIN the app answers on the loopback names: the preview may not take one of them.
    expect(() => parsePreviewOrigin('http://127.0.0.1:4401', { insecureCookies: true })).toThrow(/PREVIEW_ORIGIN/);
    expect(() => parsePreviewOrigin('http://localhost:4401', { insecureCookies: true })).toThrow(/PREVIEW_ORIGIN/);
    // Accepted: the origin, serialized; with insecure cookies and no value, null (the default on the listen port).
    expect(parsePreviewOrigin('https://Preview.Example.test/', secure)).toBe('https://preview.example.test');
    expect(parsePreviewOrigin('http://preview.localhost:4400', { insecureCookies: true })).toBe('http://preview.localhost:4400');
    expect(parsePreviewOrigin(undefined, { insecureCookies: true })).toBeNull();
  });

  it('withoutUserinfo drops credentials with or without a scheme, and leaves a value without them as it is', () => {
    expect(withoutUserinfo('u:hunter2@preview.example.test')).toBe('preview.example.test');
    expect(withoutUserinfo('u:hunter2@preview.example.test:4401/x')).toBe('preview.example.test:4401/x');
    expect(withoutUserinfo('u:p@ss:hunter2@bad host')).toBe('bad host');
    expect(withoutUserinfo('https://u:hunter2@preview.example.test')).toBe('https://preview.example.test/');
    expect(withoutUserinfo('https://u:hunter2@bad host')).toBe('https://bad host');
    for (const kept of ['https://preview.example.test', 'preview.example.test', 'https://preview.example.test/a@b', 'not a url']) expect(withoutUserinfo(kept)).toBe(kept);
  });
});

describe('the composition server\'s public origin', () => {
  let work: string;
  let server: CompositionServer | null = null;
  beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'ms-preview-public-')); });
  afterEach(async () => { await server?.close(); server = null; rmSync(work, { recursive: true, force: true }); });

  it('previews are minted on the public origin, renders on loopback; the Host check takes both hosts and no other', async () => {
    const creative = join(work, 'project', 'creatives', 'c');
    const dir = join(creative, 'outputs', 'v1', 'compositions', 'story');
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, 'assets', 'dot.svg'), DOT);
    server = await startCompositionServer({ uiOrigins: ['http://127.0.0.1:4400'], publicOrigin: 'http://preview.localhost:4400' });
    expect(server.origin).toBe('http://preview.localhost:4400');
    const base = { creativeDir: creative, versionDir: 'outputs/v1', format: 'story', composition: {} };
    const preview = await server.mintSession({ ...base, mode: 'preview', parentOrigin: 'http://127.0.0.1:4400' });
    expect(preview.origin).toBe('http://preview.localhost:4400');
    expect(preview.url.startsWith(`http://preview.localhost:4400/${preview.token}/runtime/index.html?mode=preview`)).toBe(true);
    const render = await server.mintSession({ ...base, mode: 'render' });
    expect(render.url.startsWith(`http://127.0.0.1:${server.port}/${render.token}/runtime/index.html?mode=render`)).toBe(true);
    const path = `/${preview.token}/outputs/v1/compositions/story/assets/dot.svg`;
    expect((await send(server.port, path, { host: 'preview.localhost:4400' })).status).toBe(200);
    expect((await send(server.port, path, { host: `127.0.0.1:${server.port}` })).status).toBe(200);
    expect((await send(server.port, path, { host: 'preview.localhost:4401' })).status).toBe(421);
    expect((await send(server.port, path, { host: 'studio.example.test' })).status).toBe(421);
    await expect(startCompositionServer({ uiOrigins: [], publicOrigin: 'http://preview.localhost:4400/x' })).rejects.toThrow();
    await expect(startCompositionServer({ uiOrigins: [], publicOrigin: 'http://u:hunter2@preview.localhost:4400' })).rejects.toThrow(/^(?!.*hunter2).*publicOrigin/);
  });
});

describe('registerPreviewForward', () => {
  let stub: Server;
  let seen: Array<{ method: string; url: string; headers: IncomingHttpHeaders }>;
  let app: FastifyInstance;
  let appPort: number;
  const PREVIEW_HOST = 'preview.test:7777';

  async function boot(server: () => Promise<CompositionServer>) {
    app = Fastify();
    registerPreviewForward(app, { previewHost: PREVIEW_HOST, server });
    app.get('/api/auth/me', async () => ({ app: true }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    appPort = (app.server.address() as { port: number }).port;
  }

  beforeEach(async () => {
    seen = [];
    stub = createServer((req, res) => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
      res.writeHead(206, { 'content-type': 'text/plain', 'x-stub': '1', 'set-cookie': 'nope=1' });
      res.end('from-stub');
    });
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', () => r()));
  });
  afterEach(async () => {
    await app?.close();
    await new Promise<void>((r) => stub.close(() => r()));
  });

  const stubServer = () => {
    const port = (stub.address() as { port: number }).port;
    return async () => ({ port, origin: `http://${PREVIEW_HOST}` }) as unknown as CompositionServer;
  };

  it('cookie and authorization are not forwarded', async () => {
    await boot(stubServer());
    const res = await send(appPort, '/tok/runtime/index.html?mode=preview', {
      host: PREVIEW_HOST, cookie: 'ms_session=secret', authorization: 'Bearer secret', 'x-forwarded-for': '1.2.3.4',
      'x-forwarded-host': 'evil.test', 'x-forwarded-proto': 'https', range: 'bytes=0-3', 'sec-fetch-dest': 'iframe', origin: 'null',
    });
    expect(res.status).toBe(206);
    expect(res.body).toBe('from-stub');
    expect(res.headers['x-stub']).toBe('1');
    expect(seen).toHaveLength(1);
    const h = seen[0]!.headers;
    expect(seen[0]!.method).toBe('GET');
    expect(seen[0]!.url).toBe('/tok/runtime/index.html?mode=preview');
    expect(h.host).toBe(PREVIEW_HOST);
    expect(h.range).toBe('bytes=0-3');
    expect(h['sec-fetch-dest']).toBe('iframe');
    expect(h.origin).toBe('null');
    expect(h.cookie).toBeUndefined();
    expect(h.authorization).toBeUndefined();
    expect(Object.keys(h).filter((k) => k.startsWith('x-forwarded-'))).toEqual([]);
    // Nothing the composition server answers sets a cookie on the preview host.
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('a POST with a body on the preview host leaves no unread bytes: the same keep-alive socket answers the next request', async () => {
    await boot(stubServer());
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const sockets = new Set<unknown>();
    const go = (method: string, body?: string) => new Promise<Answer>((resolve, reject) => {
      const headers: Record<string, string> = { host: PREVIEW_HOST, ...(body === undefined ? {} : { 'content-type': 'text/plain', 'content-length': String(Buffer.byteLength(body)) }) };
      const req = request({ host: '127.0.0.1', port: appPort, path: '/tok/x', method, headers, agent }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      });
      req.on('socket', (sock) => sockets.add(sock));
      req.on('error', reject);
      req.end(body);
    });
    try {
      const posted = await go('POST', 'x'.repeat(256 * 1024));
      const next = await go('GET');
      // The stub's answer comes back for both (the composition server itself answers 405 to a POST).
      expect(posted.body).toBe('from-stub');
      expect(next.status).toBe(206);
      expect(next.body).toBe('from-stub');
      expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual(['POST /tok/x', 'GET /tok/x']);
      expect(sockets.size).toBe(1);
    } finally { agent.destroy(); }
  });

  it('every other host passes on to the app; the preview host is matched without case', async () => {
    await boot(stubServer());
    expect(JSON.parse((await send(appPort, '/api/auth/me', { host: `127.0.0.1:${appPort}` })).body)).toEqual({ app: true });
    expect(seen).toHaveLength(0);
    expect((await send(appPort, '/api/auth/me', { host: 'PREVIEW.test:7777' })).body).toBe('from-stub');
  });

  it('a composition server that is down answers 502 with no body', async () => {
    await boot(async () => { throw new Error('closed'); });
    const down = await send(appPort, '/tok/x', { host: PREVIEW_HOST });
    expect(down.status).toBe(502);
    expect(down.body).toBe('');
    await app.close();
    // Started, but no longer listening.
    const port = (stub.address() as { port: number }).port;
    await new Promise<void>((r) => stub.close(() => r()));
    stub = createServer();
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', () => r()));
    await boot(async () => ({ port, origin: `http://${PREVIEW_HOST}` }) as unknown as CompositionServer);
    const refused = await send(appPort, '/tok/x', { host: PREVIEW_HOST });
    expect(refused.status).toBe(502);
    expect(refused.body).toBe('');
  });
});

describe('live preview on the platform', { timeout: 60_000 }, () => {
  let dir: string;
  let secretKey: string;
  let running: Array<{ close(): Promise<void> }>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ms-platform-preview-'));
    secretKey = randomBytes(32).toString('hex');
    running = [];
  });
  afterEach(async () => {
    for (const s of running) await s.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  async function start(extra: Partial<PlatformServerOptions> = {}) {
    const s = await startPlatformServer({
      dataDir: dir, secretKey, port: 0, host: '127.0.0.1', insecureCookies: true,
      claudeCommand: [process.execPath, FAKE], systemLocales: [], log: () => {}, ...extra,
    });
    running.push(s);
    return s;
  }

  /** A server admin, two workspaces, each with a creative whose v1 has a composition (with one asset); signed in. */
  async function fixture(url: string) {
    const store = openPlatformDb(dir);
    let cookie: string;
    let ids: string[];
    try {
      const acc = new Accounts(store, Buffer.from(secretKey, 'hex'));
      const { token } = acc.createInvite({ email: 'boss@example.test', isAdmin: true, createdBy: null });
      const { user } = await acc.acceptInvite(token, { name: 'Boss', password: PW });
      const wss = new Workspaces(store, dir);
      ids = [wss.create('A', user.id).id, wss.create('B', user.id).id];
    } finally {
      store.close();
    }
    const login = await fetch(`${url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'boss@example.test', password: PW }) });
    expect(login.status).toBe(200);
    cookie = String(login.headers.get('set-cookie')).split(';')[0]!;
    const call = async (method: string, path: string, body?: unknown) => fetch(`${url}${path}`, {
      method, headers: { cookie, origin: url, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const creatives: Array<{ ws: string; slug: string }> = [];
    for (const ws of ids) {
      expect((await call('POST', `/api/w/${ws}/projects`, { name: 'Acme' })).status).toBeLessThan(300);
      const created = await call('POST', `/api/w/${ws}/projects/acme/creatives`, {
        title: 'Promo', generate: false, brief: { goal: 'g', message: '', formats: [FORMAT], durationSec: 3, assets: [], notes: '' },
      });
      expect(created.status).toBeLessThan(300);
      const slug = ((await created.json()) as { slug: string }).slug;
      const cs = new CreativeStore(join(dir, 'workspaces', ws, 'projects', 'acme'));
      const vdir = cs.outputsDir(slug, 1);
      const cdir = join(vdir, 'compositions', FORMAT);
      mkdirSync(join(cdir, 'assets'), { recursive: true });
      writeFileSync(join(cdir, 'composition.json'), JSON.stringify(composition()));
      writeFileSync(join(cdir, 'assets', 'dot.svg'), DOT);
      const hash = (await readCompositionFolder(cdir)).hash;
      const compositions = [{ format: FORMAT, dir: `compositions/${FORMAT}`, hash, problems: [] }];
      writeFileSync(join(vdir, 'manifest.json'), JSON.stringify({ schemaVersion: 2, compositions, renders: [] } satisfies ManifestV2));
      await cs.appendVersion(slug, {
        n: 1, commit: null, sessionId: null, status: 'complete', createdAt: new Date().toISOString(), request: 'v1',
        outputs: [], problems: [], tools: [], renderCommand: null, basedOn: null, compositions,
      });
      creatives.push({ ws, slug });
    }
    const mint = (c: { ws: string; slug: string }) => call('POST', `/api/w/${c.ws}/projects/acme/creatives/${c.slug}/versions/1/preview-session`, { format: FORMAT, parentOrigin: url });
    return { cookie, call, creatives, mint };
  }

  it('preview-session on the platform answers an iframe url on the preview origin; the preview Host and the token reach the composition server; two workspaces share it', async () => {
    const port = await freePort();
    const previewOrigin = `http://preview.localhost:${port}`;
    const s = await start({ port, previewOrigin });
    const { creatives, mint, cookie } = await fixture(s.url);
    const sessions: Array<{ url: string; origin: string; token: string }> = [];
    for (const c of creatives) {
      const res = await mint(c);
      expect(res.status, await res.clone().text()).toBe(200);
      const body = (await res.json()) as { url: string; origin: string; token: string };
      expect(body.origin).toBe(previewOrigin);
      expect(body.url.startsWith(`${previewOrigin}/${body.token}/runtime/index.html?mode=preview&parentOrigin=${encodeURIComponent(s.url)}`)).toBe(true);
      sessions.push(body);
    }
    // a request with the preview Host and the session token is served by the composition server (both workspaces' tokens:
    // the forward knows one server, so the two cores minted on the same one).
    for (const session of sessions) {
      const path = `/${session.token}/outputs/v1/compositions/${FORMAT}/assets/dot.svg`;
      const ok = await send(port, path, { host: `preview.localhost:${port}`, cookie });
      expect(ok.status).toBe(200);
      expect(ok.body).toBe(DOT);
      expect(ok.headers['content-security-policy']).toContain("connect-src 'none'");
      const ranged = await send(port, path, { host: `preview.localhost:${port}`, range: 'bytes=0-3' });
      expect(ranged.status).toBe(206);
      expect(ranged.body).toBe(DOT.slice(0, 4));
      // the app host does not serve a composition token path.
      const onApp = await send(port, path, { host: `127.0.0.1:${port}` });
      expect(onApp.status).toBe(404);
      expect(JSON.parse(onApp.body)).toMatchObject({ code: 'not-found' });
    }
    // The workspaces' preview origin route names the same server.
    for (const c of creatives) {
      const o = await fetch(`${s.url}/api/w/${c.ws}/preview/origin`, { headers: { cookie } });
      expect(((await o.json()) as { origin: string }).origin).toBe(previewOrigin);
    }
  });

  it('the preview host never answers an API path', async () => {
    const port = await freePort();
    const s = await start({ port, previewOrigin: `http://preview.localhost:${port}` });
    const { cookie } = await fixture(s.url);
    // The composition server's 404: no JSON body, its CSP (the platform's 404 is `{ code: 'not-found' }`).
    for (const path of ['/api/auth/me', '/api/server-info', '/', '/invite/x']) {
      const res = await send(port, path, { host: `preview.localhost:${port}`, cookie });
      expect(res.status, path).toBe(404);
      expect(res.body, path).toBe('');
      expect(res.headers['content-security-policy'], path).toContain("connect-src 'none'");
    }
    // A URL that does not decode (the router answers it before any hook): a bare 400, not the platform's JSON error.
    const bad = await send(port, '/%zz', { host: `preview.localhost:${port}`, cookie });
    expect(bad.status).toBe(400);
    expect(bad.body).toBe('');
    // On the app host it stays the platform's own error.
    const onApp = await send(port, '/%zz', { host: `127.0.0.1:${port}` });
    expect(onApp.status).toBe(400);
    expect(JSON.parse(onApp.body)).toMatchObject({ code: 'invalid-request' });
    // A state-changing method is the composition server's 405, never the platform's.
    const post = await send(port, '/api/auth/logout', { host: `preview.localhost:${port}`, cookie }, 'POST');
    expect(post.status).toBe(405);
  });

  it('GET /api/server-info answers previewOrigin without a session', async () => {
    const s = await start();
    const port = Number(new URL(s.url).port);
    const res = await fetch(`${s.url}/api/server-info`);
    expect(res.status).toBe(200);
    const info = (await res.json()) as { version: string; previewOrigin: string };
    // The default with insecure cookies and no PREVIEW_ORIGIN: preview.localhost on the listen port.
    expect(info.previewOrigin).toBe(`http://preview.localhost:${port}`);
    expect(typeof info.version).toBe('string');
    expect(info.version.length).toBeGreaterThan(0);
    // Not rate-limited.
    for (let i = 0; i < 40; i++) expect((await fetch(`${s.url}/api/server-info`)).status).toBe(200);
  });

  it('PREVIEW_ORIGIN that is not valid stops the start; it leaves the environment', async () => {
    await expect(start({ origin: 'https://studio.example.test', insecureCookies: false })).rejects.toThrow(/PREVIEW_ORIGIN/);
    await expect(start({ previewOrigin: 'https://preview.example.test/path' })).rejects.toThrow(/PREVIEW_ORIGIN/);
    // PLATFORM_ORIGIN's errors never quote credentials either.
    await expect(start({ origin: 'ftp://u:hunter2@studio.example.test' })).rejects.toThrow(/^(?!.*hunter2).*PLATFORM_ORIGIN/);
    await expect(start({ origin: 'http://u:hunter2@studio.example.test', insecureCookies: false })).rejects.toThrow(/^(?!.*hunter2).*PLATFORM_ORIGIN.*https/);
    const before = { p: process.env.PREVIEW_ORIGIN, d: process.env.MS_DEV_UI_ORIGIN };
    process.env.PREVIEW_ORIGIN = 'http://preview.localhost:1';
    process.env.MS_DEV_UI_ORIGIN = 'http://localhost:5173';
    try {
      await start();
      expect(process.env.PREVIEW_ORIGIN).toBeUndefined();
      expect(process.env.MS_DEV_UI_ORIGIN).toBeUndefined();
    } finally {
      if (before.p === undefined) delete process.env.PREVIEW_ORIGIN; else process.env.PREVIEW_ORIGIN = before.p;
      if (before.d === undefined) delete process.env.MS_DEV_UI_ORIGIN; else process.env.MS_DEV_UI_ORIGIN = before.d;
    }
  });

  it('MS_DEV_UI_ORIGIN joins the UI origins a preview may be embedded in', async () => {
    const s = await start({ devUiOrigin: 'http://localhost:5173' });
    const { creatives, call } = await fixture(s.url);
    const c = creatives[0]!;
    const res = await call('POST', `/api/w/${c.ws}/projects/acme/creatives/${c.slug}/versions/1/preview-session`, { format: FORMAT, parentOrigin: 'http://localhost:5173' });
    expect(res.status, await res.clone().text()).toBe(200);
    const other = await call('POST', `/api/w/${c.ws}/projects/acme/creatives/${c.slug}/versions/1/preview-session`, { format: FORMAT, parentOrigin: 'http://localhost:5174' });
    expect(other.status).toBe(403);
    expect(((await other.json()) as { code: string }).code).toBe('preview-origin');
  });
});
