// @vitest-environment node
/**
 * Remote MCP, Task 4 (spec §5.5): the draft tools through a real MCP client, on the platform with its workspace cores. The
 * creative's lock is taken `via: 'mcp'` by the draft's person (a colleague's change is 423), a viewer cannot draft, nobody
 * reaches another person's draft, the person's own editor save first makes the MCP save refuse on that format (Review
 * Focus 2), and a lock that lapsed and went to a colleague keeps the draft.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { messages, type PlatformActor } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { Git } from '../src/git.ts';
import { currentLocale } from '../src/i18n.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { LOCK_EXPIRY_MS, MCP_LOCK_EXPIRY_MS } from '../src/platform/creative-locks.ts';
import { totpCode } from '../src/platform/crypto.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { mcpMayReach } from '../src/platform/mcp/allow-list.ts';
import { McpConnections } from '../src/platform/mcp/connections.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const REDIRECT = 'http://127.0.0.1:5123/callback';
const CLIENT_ID = 'https://claude.ai/oauth/claude-code-client-metadata';
const FORMAT = 'instagram-post-1x1';
const MiB = 1024 * 1024;

let dir: string;
let app: FastifyInstance;
let host: WorkspaceHost;
let p: PlatformDb;
let acc: Accounts;
let wss: Workspaces;
let conns: McpConnections;
let origin: string;
let clock: number;
const clients: Client[] = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-mcp-drafts-'));
  const key = randomBytes(32);
  clock = Date.now();
  p = openPlatformDb(dir);
  acc = new Accounts(p, key);
  wss = new Workspaces(p, dir);
  conns = new McpConnections(p, Date.now);
  host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key, now: () => clock,
    baseDeps: {
      git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
      sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
    },
  });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: () => {} });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  origin = `http://127.0.0.1:${address.port}`;
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await app?.close();
  p.close();
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
/** A user with TOTP on, a connector connection, and a signed-in browser session (cookie). */
async function person(name: string) {
  const email = `d${++n}@x.test`;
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
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: `10.9.0.${n}` });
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

type ToolResult = { isError?: boolean; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };
const call = async (c: Client, name: string, args: Record<string, unknown>) => (await c.callTool({ name, arguments: args })) as ToolResult;
const text = (r: ToolResult) => r.content.filter((x) => x.type === 'text').map((x) => x.text).join('\n');

/** A valid composition of FORMAT with background `fill`. */
const composition = (fill: string) => JSON.stringify({
  $schema: 'motion-studio/composition@1', width: 1080, height: 1080, fps: 30, duration: 4, background: '#101010', fonts: [], scenes: [],
  tracks: [{ id: 'visual', kind: 'visual', clips: [{ id: 'bg', type: 'shape', start: 0, duration: 4, props: { x: 0, y: 0, width: 1080, height: 1080, fill } }] }],
}, null, 2);

/**
 * Mia and Bob (members), Vic (viewer), a project `acme` and a creative at v1 (made by Mia's own draft, from nothing); Mia's
 * lock is released by that save.
 */
async function setup() {
  const mia = await person('Mia');
  const bob = await person('Bob');
  const vic = await person('Vic');
  const ws = wss.create('A', mia.user.id);
  wss.setMember(ws.id, mia.user.id, 'member', { isServerAdmin: true });
  wss.setMember(ws.id, bob.user.id, 'member', { isServerAdmin: true });
  wss.setMember(ws.id, vic.user.id, 'viewer', { isServerAdmin: true });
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
  const opened = await call(m, 'open_draft', at);
  expect(opened.isError, text(opened)).toBeFalsy();
  expect(text(opened)).toContain('based on v0');
  expect((await call(m, 'write_file', { ...at, path: `compositions/${FORMAT}/composition.json`, text: composition('#2060c0') })).isError).toBeFalsy();
  const saved = await call(m, 'save_draft', { ...at, message: 'first cut' });
  expect(text(saved)).toBe('Saved as v1. The draft is closed.');
  const projectDir = join(dir, 'workspaces', ws.id, 'projects', 'acme');
  const actor = (u: { user: { id: string; email: string } }): PlatformActor => ({ userId: u.user.id, label: u.user.email, role: 'member' });
  const lockOf = () => host.locks.list(ws.id).find((l) => l.scope === slug);
  return { ws, mia, bob, vic, slug, at, m, ui, projectDir, actor, lockOf, draftDir: (u: { user: { id: string } }) => join(projectDir, '.studio', 'drafts', u.user.id, slug) };
}

describe('the draft tools through the MCP', { timeout: 120_000 }, () => {
  it('the draft routes are allow-listed, nothing beside them', () => {
    for (const base of ['/api/w/x/projects/p/creatives/c/draft', '/api/w/x/projects/p/brand/draft']) {
      expect(mcpMayReach('POST', base)).toBe(true);
      expect(mcpMayReach('DELETE', base)).toBe(true);
      expect(mcpMayReach('GET', `${base}/files`)).toBe(true);
      expect(mcpMayReach('GET', `${base}/file?path=work/a`)).toBe(true);
      for (const m of ['PUT', 'PATCH', 'DELETE']) expect(mcpMayReach(m, `${base}/file`)).toBe(true);
      for (const x of ['copy-asset', 'validate', 'rebase', 'save']) expect(mcpMayReach('POST', `${base}/${x}`)).toBe(true);
      expect(mcpMayReach('POST', `${base}/other`)).toBe(false);
      expect(mcpMayReach('GET', base)).toBe(false);
    }
  });

  it('open_draft from_version starts from an older version and saves as the next (decision 2246)', async () => {
    const { at, m } = await setup();
    expect((await call(m, 'open_draft', at)).isError).toBeFalsy();
    expect((await call(m, 'write_file', { ...at, path: `compositions/${FORMAT}/composition.json`, text: composition('#30a050') })).isError).toBeFalsy();
    expect(text(await call(m, 'save_draft', { ...at, message: 'green' }))).toBe('Saved as v2. The draft is closed.');
    const opened = await call(m, 'open_draft', { ...at, from_version: 1 });
    expect(opened.isError, text(opened)).toBeFalsy();
    expect(text(opened)).toContain('based on v2');
    expect(text(await call(m, 'read_file', { ...at, path: `compositions/${FORMAT}/composition.json` }))).toContain('#2060c0');
    const twice = await call(m, 'open_draft', { ...at, from_version: 1 });
    expect(twice.isError).toBe(true);
    expect(text(await call(m, 'save_draft', { ...at, message: 'blue again' }))).toBe('Saved as v3. The draft is closed.');
  });

  it('a version saved from a draft is origin mcp by the person, and the lock is released', async () => {
    const { ws, bob, at, slug, projectDir, lockOf } = await setup();
    const v1 = (await new CreativeStore(projectDir).readVersions(slug))[0]!;
    expect(v1).toMatchObject({ n: 1, origin: 'mcp', author: 'Mia', request: 'first cut' });
    expect(lockOf()).toBeUndefined();
    expect(host.locks.list(ws.id)).toEqual([]);
    // A read never takes a free lock (it only refreshes one the person holds).
    const b = await connect(bob.token);
    expect((await call(b, 'list_files', at)).isError).toBe(true);
    expect(lockOf()).toBeUndefined();
  });

  it('open_draft takes the creative lock via mcp; another member\'s write gets 423', async () => {
    const { bob, at, m, lockOf } = await setup();
    expect((await call(m, 'open_draft', at)).isError).toBeFalsy();
    expect(lockOf()).toMatchObject({ holder: { name: 'Mia' }, via: 'mcp' });
    const b = await connect(bob.token);
    const refused = await call(b, 'open_draft', at);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain(messages(currentLocale()).platform.lockedBy({ name: 'Mia' }));
    expect(lockOf()).toMatchObject({ holder: { name: 'Mia' } });
    // A 5 MiB file as base64 goes through the MCP and the core in one call.
    const big = await call(m, 'write_file', { ...at, path: 'work/big.bin', base64: Buffer.alloc(5 * MiB, 7).toString('base64') });
    expect(big.isError, text(big)).toBeFalsy();
  });

  it('M1: an MCP change outside a draft takes the lock like the UI (short expiry); only a draft holds the 15-minute one', async () => {
    const { at, m, lockOf } = await setup();
    const upd = await call(m, 'update_creative', { ...at, title: 'Promo 2' });
    expect(upd.isError, text(upd)).toBeFalsy();
    const taken = lockOf();
    expect(taken).toMatchObject({ holder: { name: 'Mia' } });
    expect(taken?.via).toBeUndefined();
    clock += LOCK_EXPIRY_MS + 1_000;
    expect(lockOf()).toBeUndefined();
    // A draft: held via mcp, still there after the UI's expiry, gone after 15 minutes without a call.
    expect((await call(m, 'open_draft', at)).isError).toBeFalsy();
    expect(lockOf()).toMatchObject({ holder: { name: 'Mia' }, via: 'mcp' });
    clock += LOCK_EXPIRY_MS + 1_000;
    expect(lockOf()).toMatchObject({ via: 'mcp' });
    // An MCP change outside the draft while the draft holds the lock keeps it as it is.
    expect((await call(m, 'update_creative', { ...at, title: 'Promo 3' })).isError).toBeFalsy();
    expect(lockOf()).toMatchObject({ via: 'mcp' });
    clock += MCP_LOCK_EXPIRY_MS + 1_000;
    expect(lockOf()).toBeUndefined();
  });

  it('a viewer cannot open a draft', async () => {
    const { vic, at } = await setup();
    const v = await connect(vic.token);
    const r = await call(v, 'open_draft', at);
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(messages(currentLocale()).platform.roleTooLow);
    expect((await call(v, 'list_files', at)).isError).toBe(true);
  });

  it('another person cannot read my draft', async () => {
    const { bob, at, m, draftDir, mia } = await setup();
    expect((await call(m, 'open_draft', at)).isError).toBeFalsy();
    expect((await call(m, 'write_file', { ...at, path: 'work/secret.md', text: 'mine\n' })).isError).toBeFalsy();
    const b = await connect(bob.token);
    const r = await call(b, 'read_file', { ...at, path: 'work/secret.md' });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(messages(currentLocale()).drafts.missing);
    expect(text(r)).not.toContain('mine');
    expect(readFileSync(join(draftDir(mia), 'work', 'secret.md'), 'utf8')).toBe('mine\n');
  });

  it('UI editor saves first, MCP save refuses on that format (Review Focus 2)', async () => {
    const { at, m, ui, slug, projectDir } = await setup();
    expect((await call(m, 'open_draft', at)).isError).toBeFalsy();
    expect((await call(m, 'write_file', { ...at, path: `compositions/${FORMAT}/composition.json`, text: composition('#ff0000') })).isError).toBeFalsy();
    // The same person's editor, in the browser, saves its own change of that format first.
    const view = await ui('GET', `/projects/acme/creatives/${slug}/versions/1/compositions/${FORMAT}`);
    expect(view.statusCode, view.body).toBe(200);
    const v = view.json() as { hash: string; composition: { tracks: Array<{ clips: Array<{ props: Record<string, unknown> }> }> } };
    const edited = structuredClone(v.composition);
    edited.tracks[0]!.clips[0]!.props.fill = '#00ff00';
    const saved = await ui('POST', `/projects/acme/creatives/${slug}/edits`, {
      baseVersion: 1, format: FORMAT, baseHash: v.hash, composition: edited, staged: [], ops: [], token: 'A'.repeat(43),
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toEqual({ version: 2 });
    const r = await call(m, 'save_draft', { ...at, message: 'red background' });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(`- ${FORMAT}`);
    const versions = await new CreativeStore(projectDir).readVersions(slug);
    expect(versions.map((x) => x.n)).toEqual([1, 2]);
    expect(versions[1]!.origin).toBe('editor');
  });

  it('a conflict on a work/ file: take_server drops my edit, I re-apply it, and the work-only save says no version was made', async () => {
    const { at, m, slug, projectDir } = await setup();
    const work = join(new CreativeStore(projectDir).dir(slug), 'work');
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, 'notes.md'), 'one\n');
    expect((await call(m, 'open_draft', at)).isError).toBeFalsy();
    expect((await call(m, 'write_file', { ...at, path: 'work/notes.md', text: 'one\nmine\n' })).isError).toBeFalsy();
    // The server's copy changes meanwhile (a colleague, or the app).
    writeFileSync(join(work, 'notes.md'), 'one\ntheirs\n');
    const conflict = await call(m, 'save_draft', { ...at, message: 'notes' });
    expect(conflict.isError).toBe(true);
    expect(text(conflict)).toContain('- work/notes.md');
    expect(text(conflict)).toContain('take_server');
    const both = await call(m, 'rebase_draft', { ...at, overwrite: ['work/notes.md'], take_server: ['work/notes.md'] });
    expect(both.isError).toBe(true);
    expect(text(both)).toContain(messages(currentLocale()).drafts.bothSides({ unit: 'work/notes.md' }));
    const taken = await call(m, 'rebase_draft', { ...at, take_server: ['work/notes.md'] });
    expect(taken.isError, text(taken)).toBeFalsy();
    expect(text(await call(m, 'read_file', { ...at, path: 'work/notes.md' }))).toBe('one\ntheirs\n');
    expect((await call(m, 'edit_file', { ...at, path: 'work/notes.md', old_text: 'theirs\n', new_text: 'theirs\nmine\n' })).isError).toBeFalsy();
    const saved = await call(m, 'save_draft', { ...at, message: 'notes' });
    expect(saved.isError, text(saved)).toBeFalsy();
    expect(text(saved)).not.toContain('Saved as v');
    expect(text(saved)).toContain('no new version');
    expect(readFileSync(join(work, 'notes.md'), 'utf8')).toBe('one\ntheirs\nmine\n');
    expect((await new CreativeStore(projectDir).readVersions(slug)).map((v) => v.n)).toEqual([1]);
  });

  it('lock lapsed and taken by a colleague: the draft is kept, re-open takes the lock when free', async () => {
    const { ws, bob, at, m, actor, lockOf, draftDir, mia } = await setup();
    expect((await call(m, 'open_draft', at)).isError).toBeFalsy();
    expect((await call(m, 'write_file', { ...at, path: 'work/notes.md', text: 'mine\n' })).isError).toBeFalsy();
    // 15 minutes without an MCP call: the lock lapses; Bob takes it.
    clock += MCP_LOCK_EXPIRY_MS + 1_000;
    host.locks.acquire(ws.id, 'acme', at.creative, actor(bob));
    const lost = await call(m, 'write_file', { ...at, path: 'work/notes.md', text: 'more\n' });
    expect(lost.isError).toBe(true);
    expect(text(lost)).toContain('Your draft is kept');
    expect(existsSync(draftDir(mia))).toBe(true);
    // Bob lets go: re-opening takes the lock back, with the draft as it was.
    host.locks.release(ws.id, 'acme', at.creative, actor(bob));
    const again = await call(m, 'open_draft', at);
    expect(again.isError, text(again)).toBeFalsy();
    expect(lockOf()).toMatchObject({ holder: { name: 'Mia' }, via: 'mcp' });
    expect(text(await call(m, 'read_file', { ...at, path: 'work/notes.md' }))).toBe('mine\n');
  });
});
