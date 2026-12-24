// @vitest-environment node
/**
 * Remote MCP, Task 7 (spec §5.4, §5.8, §5.9, §6): the project-work tools through a real MCP client, on the platform with
 * its workspace cores, a fake image provider and a held export copy (Review Focus 5: a slow export). Each tool reaches only
 * its own allow-listed routes, as the person, with the UI's refusals; paid calls keep the estimate → OK → `confirm` +
 * `max_usd` protocol; a connection's tool calls are rate limited.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobSummary, PlatformActor, ReviewFile } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { Git } from '../src/git.ts';
import { LibraryStore } from '../src/library/library-store.ts';
import { NoMediaTools, type MediaTools } from '../src/media/media-tools.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { totpCode } from '../src/platform/crypto.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { MCP_ROUTES, mcpMayReach, routeKey } from '../src/platform/mcp/allow-list.ts';
import { McpConnections } from '../src/platform/mcp/connections.ts';
import { ServiceClients } from '../src/platform/svc/clients.ts';
import { builtInMcpTools, MCP_TOOL_CALLS } from '../src/platform/mcp/endpoint.ts';
import { GUIDE_TOPICS, guideText, MCP_INSTRUCTIONS } from '../src/platform/mcp/instructions.ts';
import { JOB_WAIT_MS, jobWait } from '../src/platform/mcp/tools/jobs.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { WorkspaceVault } from '../src/platform/workspace-vault.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

// Review Focus 5: the export's copy waits for the test (`hold.gate`), so the job is still running when the tool stops waiting.
const hold = vi.hoisted(() => ({ on: false, gate: Promise.resolve(), open: () => {} }));
vi.mock('../src/creatives/export.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/creatives/export.ts')>();
  return { ...real, exportResolved: async (...args: Parameters<typeof real.exportResolved>) => {
    if (hold.on) await hold.gate;
    return real.exportResolved(...args);
  } };
});

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const REDIRECT = 'http://127.0.0.1:5123/callback';
const CLIENT_ID = 'https://claude.ai/oauth/claude-code-client-metadata';
const FORMAT = 'instagram-post-1x1';
const PNG = Buffer.from('iVBORw0KGgo=', 'base64');
const VIDEO = Buffer.from('fake mp4 bytes '.repeat(200));

let dir: string;
let app: FastifyInstance;
let host: WorkspaceHost;
let p: PlatformDb;
let key: Buffer;
let acc: Accounts;
let wss: Workspaces;
let conns: McpConnections;
let origin: string;
let providerCalls: string[];
const clients: Client[] = [];

const media: MediaTools = { ...NoMediaTools, available: true, probe: async () => ({ width: 8, height: 8, durationSec: null }) as never };
const HF = 'https://api.higgsfield.ai';
const CLIP = 'https://cdn.example/clip.mp4';
let hfSubmits: string[];
const hfJson = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
const fakeFetch = (async (url: string, init?: RequestInit) => {
  providerCalls.push(url);
  if (url.startsWith('https://api.openai.com/v1/images')) return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }), { status: 200 });
  if (url.startsWith(`${HF}/estimate/`)) return hfJson({ usd: '0.25' });
  if (url.endsWith('/status')) return hfJson({ status: 'completed', video: { url: CLIP } });
  if (url === CLIP) return new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), { status: 200 });
  if (url.startsWith(HF) && init?.method === 'DELETE') return new Response(null, { status: 204 });
  if (url.startsWith(HF)) { hfSubmits.push(url); return hfJson({ request_id: 'req-1', cancel_url: `${HF}/requests/req-1/cancel` }); }
  return new Response('no', { status: 404 });
}) as unknown as typeof fetch;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-mcp-tools-'));
  key = randomBytes(32);
  providerCalls = [];
  hfSubmits = [];
  hold.on = false;
  jobWait.pollMs = 25;
  jobWait.maxMs = 10_000;
  p = openPlatformDb(dir);
  acc = new Accounts(p, key);
  wss = new Workspaces(p, dir);
  conns = new McpConnections(p, Date.now);
  host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key,
    baseDeps: {
      git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
      sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [], media, generateHttp: { fetch: fakeFetch, lookup: async () => [{ address: '142.250.180.3', family: 4 }] }, videoRun: { pollMs: 1 },
    },
  });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: (e) => { console.error(e); } });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  origin = `http://127.0.0.1:${address.port}`;
});
afterEach(async () => {
  hold.open();
  jobWait.pollMs = 2000;
  jobWait.maxMs = JOB_WAIT_MS;
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await app?.close();
  p.close();
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
/** A user with TOTP on, a connector connection, and a signed-in browser session (cookie). */
async function person(name: string) {
  const email = `t${++n}@x.test`;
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

type ToolResult = { isError?: boolean; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };
const call = async (c: Client, name: string, args: Record<string, unknown>) => (await c.callTool({ name, arguments: args })) as ToolResult;
const text = (r: ToolResult) => r.content.filter((x) => x.type === 'text').map((x) => x.text).join('\n');
/** The JSON a tool answers on its last line. */
const json = <T>(r: ToolResult): T => JSON.parse(text(r).split('\n').at(-1)!) as T;

/** Mia and Bob (members), Vic (viewer), a project `acme`; `ui` acts as a person in the browser. */
async function setup() {
  const mia = await person('Mia');
  const bob = await person('Bob');
  const vic = await person('Vic');
  const ws = wss.create('A', mia.user.id);
  for (const [u, role] of [[mia, 'member'], [bob, 'member'], [vic, 'viewer']] as const) wss.setMember(ws.id, u.user.id, role, { isServerAdmin: true });
  const ui = (who: { cookie: string }, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url: `/api/w/${ws.id}${url}`, headers: { cookie: who.cookie }, ...(payload ? { payload } : {}) });
  expect((await ui(mia, 'POST', '/projects', { name: 'Acme' })).statusCode).toBeLessThan(300);
  const projectDir = join(dir, 'workspaces', ws.id, 'projects', 'acme');
  const at = { workspace: ws.id, project: 'acme' };
  const jobs = async () => (await ui(mia, 'GET', '/jobs')).json() as JobSummary[];
  return { ws, mia, bob, vic, ui, at, projectDir, jobs };
}

/** A creative whose v1 holds a rendered video (as an older version records it): exported as it is, nothing rendered. */
async function renderedCreative(s: Awaited<ReturnType<typeof setup>>, m: Client) {
  const created = await call(m, 'create_creative', { ...s.at, title: 'Promo', goal: 'Launch', formats: [FORMAT], duration_sec: 10 });
  expect(created.isError, text(created)).toBeFalsy();
  const slug = json<{ slug: string }>(created).slug;
  const cs = new CreativeStore(s.projectDir);
  mkdirSync(cs.outputsDir(slug, 1), { recursive: true });
  writeFileSync(join(cs.outputsDir(slug, 1), `${FORMAT}.mp4`), VIDEO);
  await cs.appendVersion(slug, { n: 1, commit: null, sessionId: null, status: 'complete', createdAt: new Date().toISOString(), request: 'v1', problems: [], tools: [], renderCommand: null, basedOn: null,
    outputs: [{ format: FORMAT, file: `${FORMAT}.mp4`, width: 1080, height: 1080, durationSec: 10, verified: true, preview: null }] });
  return slug;
}

describe('the project tools through the MCP', { timeout: 120_000 }, () => {
  it('final review I1: a service client\'s project is read-only for an admin\'s Claude and invisible to a member\'s', async () => {
    const s = await setup();
    wss.setMember(s.ws.id, s.mia.user.id, 'admin', { isServerAdmin: true });
    const svc = new ServiceClients(p.db, key).create(s.ws.id, 'Trion', s.mia.user.id, null);
    const made = await app.inject({ method: 'POST', url: '/api/svc/v1/projects', headers: { authorization: `Bearer ${svc.key}` }, payload: { externalRef: 'x', name: 'Client' } });
    expect(made.statusCode, made.body).toBe(201);
    const slug = (p.db.prepare('SELECT project_slug AS s FROM service_objects LIMIT 1').get() as { s: string }).s;
    const at = { workspace: s.ws.id, project: slug };
    const m = await connect(s.mia.token);
    const read = await call(m, 'get_project', at);
    expect(read.isError, text(read)).toBeFalsy();
    const write = await call(m, 'create_creative', { ...at, title: 'Promo', goal: 'Launch', formats: [FORMAT], duration_sec: 10 });
    expect(write.isError).toBe(true);
    expect(text(write)).toMatch(/platform|piattaforma/i);
    const update = await call(m, 'update_project', { ...at, description: 'changed' });
    expect(update.isError).toBe(true);
    // Final review R1: no upload link into it either (admin refused, member as if it did not exist).
    const link = await call(m, 'upload_link', at);
    expect(link.isError, text(link)).toBe(true);
    const b = await connect(s.bob.token);
    expect((await call(b, 'upload_link', at)).isError).toBe(true);
    const hidden = await call(b, 'get_project', at);
    expect(hidden.isError).toBe(true);
    expect(text(hidden)).not.toContain('Client');
  });

  it('create_creative then get_creative shows the brief and primary formats; no server agent job starts', async () => {
    const s = await setup();
    const m = await connect(s.mia.token);
    const created = await call(m, 'create_creative', {
      ...s.at, title: 'Promo Autunno', goal: 'Lancio app', message: 'Scarica ora', formats: [FORMAT, 'instagram-reel-9x16'], duration_sec: 8, notes: 'tono caldo',
    });
    expect(created.isError, text(created)).toBeFalsy();
    expect(text(created)).toContain('with no version yet');
    const slug = json<{ slug: string }>(created).slug;
    const got = await call(m, 'get_creative', { ...s.at, creative: slug });
    expect(got.isError, text(got)).toBeFalsy();
    const view = json<{ title: string; brief: { goal: string; message: string; durationSec: number; notes: string }; primaryFormats: string[]; versions: unknown[] }>(got);
    expect(view).toMatchObject({ title: 'Promo Autunno', brief: { goal: 'Lancio app', message: 'Scarica ora', durationSec: 8, notes: 'tono caldo' }, versions: [] });
    expect(view.primaryFormats).toEqual(expect.arrayContaining([FORMAT, 'instagram-reel-9x16']));
    // Nothing generated: no job of the workspace at all (the server's agent never started).
    expect(await s.jobs()).toEqual([]);
    const listed = await call(m, 'list_creatives', s.at);
    expect(text(listed)).toContain(`Promo Autunno (creative ${slug}): `);
    // update_creative keeps what it is not given.
    const upd = await call(m, 'update_creative', { ...s.at, creative: slug, goal: 'Lancio app v2' });
    expect(upd.isError, text(upd)).toBeFalsy();
    expect(json<{ brief: { goal: string; message: string } }>(upd).brief).toMatchObject({ goal: 'Lancio app v2', message: 'Scarica ora' });
  });

  it('a viewer: list tools work, create_creative is refused with the UI\'s message', async () => {
    const s = await setup();
    const m = await connect(s.mia.token);
    expect((await call(m, 'create_creative', { ...s.at, title: 'Promo', goal: 'g', formats: [FORMAT] })).isError).toBeFalsy();
    const v = await connect(s.vic.token);
    for (const [name, args] of [['list_creatives', s.at], ['list_formats', { workspace: s.ws.id }], ['list_assets', s.at], ['get_brand', s.at], ['list_locks', { workspace: s.ws.id }], ['get_budget', { workspace: s.ws.id }]] as const) {
      const r = await call(v, name, args);
      expect(r.isError, `${name}: ${text(r)}`).toBeFalsy();
    }
    expect(text(await call(v, 'list_creatives', s.at))).toContain('Promo');
    // The browser's refusal of the same request: the route policy's `role`, with its message; the tool says the same.
    const brief = { goal: 'g', message: '', formats: [FORMAT], durationSec: null, assets: [], notes: '' };
    const uiRefusal = await s.ui(s.vic, 'POST', '/projects/acme/creatives', { title: 'Nope', brief, generate: false });
    expect(uiRefusal.statusCode).toBe(403);
    expect(uiRefusal.json().code).toBe('role');
    const refused = await call(v, 'create_creative', { ...s.at, title: 'Nope', goal: 'g', formats: [FORMAT] });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toBe(uiRefusal.json().error);
    expect((await new CreativeStore(s.projectDir).list()).filter((c) => c.ok && c.title === 'Nope')).toEqual([]);
  });

  it('generate_image without confirm returns the estimate and spends nothing; confirm with max_usd below the estimate is refused; confirm within it spends and lands in assets', async () => {
    const s = await setup();
    await new WorkspaceVault(p, key, s.ws.id).set('openai', 'sk-test-openai-0123456789');
    const m = await connect(s.mia.token);
    const args = { ...s.at, prompt: 'A blue banner', width: 1024, height: 1024 };
    const asked = await call(m, 'generate_image', args);
    expect(asked.isError, text(asked)).toBeFalsy();
    const estimate = Number(/max_usd: ([0-9]+(?:\.[0-9]+)?)/.exec(text(asked))![1]);
    expect(estimate).toBeGreaterThan(0);
    expect(text(asked)).toContain('Ask the user; if they agree, call again with confirm: true');
    expect(providerCalls).toEqual([]);
    expect(await s.jobs()).toEqual([]);

    const below = await call(m, 'generate_image', { ...args, confirm: true, max_usd: estimate / 2 });
    expect(below.isError).toBe(true);
    expect(text(below)).toContain('nothing was generated');
    const noMax = await call(m, 'generate_image', { ...args, confirm: true });
    expect(noMax.isError).toBe(true);
    expect(providerCalls).toEqual([]);
    expect(await s.jobs()).toEqual([]);

    const ok = await call(m, 'generate_image', { ...args, confirm: true, max_usd: estimate });
    expect(ok.isError, text(ok)).toBeFalsy();
    expect(text(ok)).toMatch(/New files in Assets:\n- assets\/generated\/.+\.png/);
    expect(providerCalls).toHaveLength(1);
    const [asset] = await new LibraryStore(s.projectDir, media).listAssets();
    expect(asset!.file).toMatch(/^generated\/.+\.png$/);
    // The spend is the workspace's, confirmed through the MCP (no approval card), in the audit as Mia's via mcp.
    const row = new AuditLog(p).query({ workspaceId: s.ws.id }).entries.find((e) => e.action === 'service.call');
    expect(row).toMatchObject({ actorId: s.mia.user.id, actorLabel: `${s.mia.user.email} · Claude`, details: expect.objectContaining({ confirmedBy: 'mcp' }) });
  });

  it('generate_video through the real route: estimate first, audio dropped for Kling, a clip lands in assets; a missing picture is refused before any submit', async () => {
    const s = await setup();
    await new WorkspaceVault(p, key, s.ws.id).set('higgsfield', 'hf-id:hf-secret-0123456789');
    const m = await connect(s.mia.token);
    const args = { ...s.at, model: 'kling-4.5', prompt: 'A red fox', duration_sec: 5, resolution: '480p-draft', audio: true };
    const asked = await call(m, 'generate_video', args);
    expect(asked.isError, text(asked)).toBeFalsy();
    expect(text(asked)).toMatch(/max_usd: 0\.25/);
    expect(hfSubmits).toEqual([]);
    expect(await s.jobs()).toEqual([]);

    const ok = await call(m, 'generate_video', { ...args, confirm: true, max_usd: 0.25 });
    expect(ok.isError, text(ok)).toBeFalsy();
    expect(text(ok)).toMatch(/New files in Assets:\n- assets\/.+\.mp4/);
    expect(hfSubmits).toHaveLength(1);

    const submitsBefore = hfSubmits.length;
    const missing = await call(m, 'generate_video', { ...args, image: 'generated/nope.png', confirm: true, max_usd: 0.25 });
    expect(missing.isError).toBe(true);
    expect(hfSubmits).toHaveLength(submitsBefore);
  });

  it('export of a slow render returns {done:false, job}; wait_job returns the signed links', async () => {
    const s = await setup();
    const m = await connect(s.mia.token);
    const slug = await renderedCreative(s, m);
    hold.on = true;
    hold.gate = new Promise<void>((r) => { hold.open = r; });
    jobWait.maxMs = 300;
    const first = await call(m, 'export', { ...s.at, creative: slug });
    expect(first.isError, text(first)).toBeFalsy();
    const pending = json<{ job: string; done: boolean }>(first);
    expect(pending).toMatchObject({ done: false });
    expect(text(first)).toContain('wait_job');
    expect((await s.jobs()).find((j) => j.id === pending.job)).toMatchObject({ kind: 'export', state: 'running' });

    hold.open();
    jobWait.maxMs = 10_000;
    const waited = await call(m, 'wait_job', { workspace: s.ws.id, job: pending.job, project: 'acme' });
    expect(waited.isError, text(waited)).toBeFalsy();
    const links = json<{ files: Array<{ name: string; url: string }>; zip: string | null; expiresAt: string }>(waited);
    expect(links.files).toHaveLength(1);
    expect(links.files[0]!.url.startsWith(`${origin}/d/${s.ws.id}.acme.`)).toBe(true);
    // Signed with the download's own expiry (24 h), and it streams the file with no cookie.
    expect(Date.parse(links.expiresAt) - Date.now()).toBeGreaterThan(23 * 3600_000);
    const got = await app.inject({ method: 'GET', url: links.files[0]!.url.slice(origin.length) });
    expect(got.statusCode).toBe(200);
    expect(got.rawPayload.equals(VIDEO)).toBe(true);

    // Every role reads the job list, but the links are the UI's downloads: a viewer waiting on Mia's export job gets the
    // route policy's refusal, and no link.
    const v = await connect(s.vic.token);
    const uiRefusal = await s.ui(s.vic, 'GET', `/projects/acme/downloads/${links.files[0]!.url.split('/d/')[1]!.split('/')[0]!.split('.').at(-1)}`);
    expect(uiRefusal.statusCode).toBe(403);
    expect(uiRefusal.json().code).toBe('role');
    const refused = await call(v, 'wait_job', { workspace: s.ws.id, job: pending.job, project: 'acme' });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toBe(uiRefusal.json().error);
    expect(text(refused)).not.toContain('/d/');
    // Nor through another project's name (Bob, a member, waiting on it with a project the download is not in).
    expect((await s.ui(s.mia, 'POST', '/projects', { name: 'Other' })).statusCode).toBeLessThan(300);
    const b = await connect(s.bob.token);
    const wrong = await call(b, 'wait_job', { workspace: s.ws.id, job: pending.job, project: 'other' });
    expect(wrong.isError).toBe(true);
    expect(text(wrong)).not.toContain('/d/');
  });

  it('share_with_client, check_feedback and reply reach the review routes and audit via mcp', async () => {
    const s = await setup();
    const m = await connect(s.mia.token);
    const slug = await renderedCreative(s, m);
    const at = { ...s.at, creative: slug };
    const link = await call(m, 'create_review_link', { ...at, locale: 'it' });
    expect(link.isError, text(link)).toBeFalsy();
    // Without confirm: what would be published, and nothing is.
    const preview = await call(m, 'share_with_client', { ...at, version: 1, changelog: 'Prima versione.' });
    expect(text(preview)).toContain('Not published yet');
    expect(text(preview)).toContain(`formats: ${FORMAT}`);
    expect((await s.jobs()).filter((j) => j.kind === 'review-publish')).toEqual([]);
    // Confirmed: the publish route is reached (a review-publish job of Mia's).
    await call(m, 'share_with_client', { ...at, version: 1, changelog: 'Prima versione.', confirm: true });
    expect((await s.jobs()).filter((j) => j.kind === 'review-publish')).toEqual([expect.objectContaining({ startedBy: s.mia.user.id })]);

    // A round the client sent, with a note: check_feedback lists it, reply answers it.
    const linkRow = host.reviews.linkOf(s.ws.id, 'acme', slug)!;
    const by: PlatformActor = { userId: s.mia.user.id, label: 'Mia', role: 'member' };
    const file: ReviewFile = { key: FORMAT, format: FORMAT, locale: null, kind: 'video', name: `${FORMAT}.mp4`, width: 1080, height: 1080, durationSec: 10, sha256: 'a'.repeat(64) };
    const round = host.reviews.addRound(linkRow.id, { creative: slug, version: 1, files: [file], changelog: '', by });
    const note = host.reviews.addNote(round.id, { file: FORMAT, t: 1.5, x: 0.5, y: 0.5, text: 'Logo più grande', author: 'Carla', clientKey: 'k'.repeat(32) });
    host.reviews.send(round.id, { decision: 'changes', message: '', author: 'Carla' });
    const feedback = await call(m, 'check_feedback', at);
    expect(feedback.isError, text(feedback)).toBeFalsy();
    expect(text(feedback)).toContain('Logo più grande');
    const replied = await call(m, 'reply', { ...at, replies: [{ note: note.id, status: 'resolved', text: 'Fatto' }] });
    expect(replied.isError, text(replied)).toBeFalsy();
    expect(text(replied)).toContain('Answered 1 note(s)');

    // Every review change Mia made is audited as hers, through the connector.
    const rows = new AuditLog(p).query({ workspaceId: s.ws.id }).entries.filter((e) => e.action.startsWith('review.') && e.actorId === s.mia.user.id);
    expect(rows.map((r) => r.action)).toContain('review.link.created');
    for (const r of rows) expect(r, r.action).toMatchObject({ client: 'mcp', actorLabel: `${s.mia.user.email} · Claude` });
    expect(rows.map((r) => r.action)).toContain('review.replied');
  });

  it('request_takeover then answer_takeover through two connections', async () => {
    const s = await setup();
    const m = await connect(s.mia.token);
    const b = await connect(s.bob.token);
    const slug = json<{ slug: string }>(await call(m, 'create_creative', { ...s.at, title: 'Promo', goal: 'g', formats: [FORMAT] })).slug;
    const target = { ...s.at, scope: slug };
    const took = await call(m, 'lock', target);
    expect(took.isError, text(took)).toBeFalsy();
    expect(host.locks.list(s.ws.id).find((l) => l.scope === slug)).toMatchObject({ holder: { name: 'Mia' }, via: 'mcp' });
    // Bob cannot take it: he is told who holds it.
    const refused = await call(b, 'lock', target);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain('Mia is editing');
    const asked = await call(b, 'request_takeover', target);
    expect(asked.isError, text(asked)).toBeFalsy();
    expect(text(asked)).toContain('Asked Mia');
    expect(text(await call(m, 'list_locks', { workspace: s.ws.id }))).toContain('Bob asked for it');
    const given = await call(m, 'answer_takeover', { ...target, give: true });
    expect(given.isError, text(given)).toBeFalsy();
    expect(host.locks.list(s.ws.id).find((l) => l.scope === slug)).toMatchObject({ holder: { name: 'Bob' } });
    expect((await call(b, 'unlock', target)).isError).toBeFalsy();
    expect(host.locks.list(s.ws.id).find((l) => l.scope === slug)).toBeUndefined();
  });

  it('every other tool reaches its routes: projects, versions, formats, variants, library, brand, subtitles, read-outs', async () => {
    const s = await setup();
    const m = await connect(s.mia.token);
    const ok = async (name: string, args: Record<string, unknown>) => {
      const r = await call(m, name, args);
      expect(r.isError, `${name}: ${text(r)}`).toBeFalsy();
      return r;
    };
    const ws = { workspace: s.ws.id };
    // Projects (a workspace given by its name works too).
    expect(text(await ok('create_project', { workspace: 'a', name: 'Bravo' }))).toContain('(project bravo)');
    await ok('update_project', { ...s.at, description: 'Una descrizione' });
    expect(json<{ project: { description: string } }>(await ok('get_project', s.at)).project.description).toBe('Una descrizione');
    expect(text(await ok('get_integrity', s.at))).toContain('not quarantined');
    // A creative with v1 written in a draft.
    const slug = json<{ slug: string }>(await ok('create_creative', { ...s.at, title: 'Promo', goal: 'g', formats: [FORMAT], duration_sec: 4 })).slug;
    const at = { ...s.at, creative: slug };
    await ok('open_draft', at);
    await ok('write_file', { ...at, path: `compositions/${FORMAT}/composition.json`, text: JSON.stringify({
      $schema: 'motion-studio/composition@1', width: 1080, height: 1080, fps: 30, duration: 4, background: '#101010', fonts: [], scenes: [],
      tracks: [{ id: 'visual', kind: 'visual', clips: [{ id: 'bg', type: 'shape', start: 0, duration: 4, props: { x: 0, y: 0, width: 1080, height: 1080, fill: '#2060c0' } }] }],
    }) });
    expect(text(await ok('save_draft', { ...at, message: 'first cut' }))).toBe('Saved as v1. The draft is closed.');
    expect(text(await ok('recent_creatives', ws))).toContain(`creative ${slug}`);
    expect(json<Array<{ n: number; origin: string }>>(await ok('list_versions', at))).toEqual([expect.objectContaining({ n: 1, origin: 'mcp' })]);
    const read = await ok('read_version', { ...at, version: 1, format: FORMAT });
    expect(text(read)).toContain('the end.');
    expect(text(read)).toContain('"#2060c0"');
    expect(text(await ok('duplicate_format', { ...at, version: 1, format: FORMAT, label: 'Copia' }))).toContain(`${FORMAT}@2`);
    await ok('set_format_links', { ...at, format: `${FORMAT}@2`, primary: FORMAT });
    await ok('set_export_picks', { ...at, format: FORMAT, version: 1 });
    await ok('archive_creative', at);
    expect(text(await ok('list_creatives', { ...s.at, archived: true }))).toContain(slug);
    await ok('unarchive_creative', at);
    // Formats.
    expect(text(await ok('list_formats', { ...ws, channel: 'instagram' }))).toContain(FORMAT);
    const custom = json<{ id: string }>(await ok('create_custom_format', { ...ws, name: 'Totem', kind: 'video', width: 1080, height: 1920 }));
    await ok('update_custom_format', { ...ws, id: custom.id, name: 'Totem 2', kind: 'video', width: 1080, height: 1920 });
    await ok('delete_custom_format', { ...ws, id: custom.id });
    // Variants.
    const group = json<{ variants: { orphan: boolean } }>(await ok('create_variant', { ...at, count: 2, directions: ['calmo', 'energico'] }));
    expect(group.variants).toMatchObject({ orphan: false });
    await ok('set_variant_direction', { ...at, letter: 'b', direction: 'più energico' });
    await ok('set_variant_layout', { ...at, layout: 'format' });
    await ok('discard_variant', { ...at, letter: 'b' });
    await ok('restore_variant', { ...at, letter: 'b' });
    // Library.
    mkdirSync(join(s.projectDir, 'assets', 'logos'), { recursive: true });
    writeFileSync(join(s.projectDir, 'assets', 'logos', 'mark.png'), PNG);
    expect(text(await ok('list_assets', s.at))).toContain('- logos/mark.png');
    await ok('register_assets', { ...s.at, files: ['logos/mark.png'] });
    await ok('update_asset', { ...s.at, file: 'logos/mark.png', description: 'Il marchio', tags: ['logo'] });
    const img = await ok('read_asset', { ...s.at, file: 'logos/mark.png' });
    expect(img.content[0]).toMatchObject({ type: 'image', mimeType: 'image/png', data: PNG.toString('base64') });
    expect(text(img)).toContain('Il marchio');
    await ok('delete_asset', { ...s.at, file: 'logos/mark.png' });
    // Brand, services that need no key, subtitles, read-outs.
    expect(text(await ok('get_brand', s.at))).toContain('Brand kit');
    expect(text(await ok('list_voices', ws))).toContain('openai: no key configured');
    expect(text(await ok('get_subtitles', at))).toContain('no subtitles yet');
    await ok('get_budget', ws);
    await ok('get_usage', ws);
    await ok('render_engine_status', ws);
    // The changes made through the connector took the creative's lock for Mia like the app does (M1: only a draft holds
    // it via Claude, with the 15-minute expiry).
    const locks = text(await ok('list_locks', ws));
    expect(locks).toContain(`acme/${slug}: Mia`);
    expect(locks).not.toContain('(via Claude)');
    // Review link status and address.
    await ok('create_review_link', { ...at, locale: 'en' });
    await ok('set_review_link_status', { ...at, status: 'read-only' });
    expect(text(await ok('regenerate_review_link', at))).toContain('The old one no longer works');
    // A creative deleted to the Trash (the whole group, from its variant A).
    await ok('delete_creative', { ...at, whole_group: true });
    expect((await new CreativeStore(s.projectDir).list()).filter((c) => c.ok && c.slug === slug)).toEqual([]);
  });

  it(`a connection makes at most ${MCP_TOOL_CALLS.max} tool calls a minute: the next is a tool error the model reads`, async () => {
    const s = await setup();
    const m = await connect(s.mia.token);
    for (let i = 0; i < MCP_TOOL_CALLS.max; i++) expect((await call(m, 'guide', { topic: 'review' })).isError).toBeFalsy();
    const limited = await call(m, 'guide', { topic: 'review' });
    expect(limited.isError).toBe(true);
    expect(text(limited)).toMatch(/at most 120 tool calls a minute\)\. Try again in \d+ s\./);
    // Another connection has its own window.
    const b = await connect(s.bob.token);
    expect((await call(b, 'guide', { topic: 'review' })).isError).toBeFalsy();
  });
});

describe('the allow-list and the tools', () => {
  /** Allow-listed routes no tool calls: the upload link's page posts its files there, as the person (Task 6). */
  const PAGE_ROUTES = ['POST /api/w/:ws/projects/:slug/assets'];

  it('every route in allow-list.ts is used by at least one tool, and no tool calls a route outside it', () => {
    const tools = builtInMcpTools();
    const listed = new Set(MCP_ROUTES.map(routeKey));
    const used = new Set<string>();
    for (const t of tools) {
      expect(t.routes, `${t.name} declares its routes`).toBeDefined();
      for (const r of t.routes!) {
        expect(listed.has(r), `${t.name}: ${r} is allow-listed`).toBe(true);
        used.add(r);
      }
    }
    for (const r of listed) expect(used.has(r) || PAGE_ROUTES.includes(r), `${r} is used by a tool`).toBe(true);
    expect(listed.size).toBe(MCP_ROUTES.length);
  });

  it('nothing that starts the server\'s Claude, and no administration, is reachable', () => {
    for (const path of ['/api/w/x/projects/p/creatives/c/turns', '/api/w/x/projects/p/creatives/c/messages', '/api/w/x/projects/p/creatives/c/variants/run',
      '/api/w/x/projects/p/brand/analyze', '/api/w/x/projects/p/brief-session', '/api/w/x/projects/p/turns']) {
      expect(mcpMayReach('POST', path), path).toBe(false);
    }
    expect(mcpMayReach('PUT', '/api/w/x/budget')).toBe(false);
    expect(mcpMayReach('PUT', '/api/w/x/secrets/openai')).toBe(false);
    expect(mcpMayReach('POST', '/api/w/x/projects/p/archive')).toBe(false);
    expect(mcpMayReach('DELETE', '/api/w/x/projects/p')).toBe(false);
  });

  it('no tool description, argument description, instruction or guide text says "library" (argument values excepted)', () => {
    const texts: Array<[string, string]> = [['instructions', MCP_INSTRUCTIONS], ...GUIDE_TOPICS.filter((t) => t !== 'contract' && t !== 'schema').map((t): [string, string] => [`guide ${t}`, guideText(t)!])];
    for (const t of builtInMcpTools()) {
      texts.push([`${t.name} description`, t.description]);
      for (const [arg, schema] of Object.entries(t.input ?? {})) texts.push([`${t.name}.${arg}`, (schema as { description?: string }).description ?? '']);
    }
    for (const [where, text] of texts) expect(text.replace(/'library'/g, ''), where).not.toMatch(/librar/i);
  });

  it('the instructions and the guide name only tools that exist; the instructions stay within 4096 characters', () => {
    const names = new Set(builtInMcpTools().map((t) => t.name));
    expect(MCP_INSTRUCTIONS.length).toBeLessThanOrEqual(4096);
    const words = ['confirm', 'max_usd', 'start', 'contract', 'schema', 'review', 'paid', 'message', 'overwrite', 'take_server', 'method', 'project', 'creative', 'resolved', 'answered', 'none'];
    for (const text of [MCP_INSTRUCTIONS, ...GUIDE_TOPICS.filter((t) => t !== 'contract' && t !== 'schema').map((t) => guideText(t)!)]) {
      for (const [, name] of text.matchAll(/`([a-z_]+)`/g)) if (!words.includes(name!)) expect(names.has(name!), name).toBe(true);
    }
    // The contract guide carries the composition rules (schema field names, too): every name that looks like a tool is one.
    for (const [, name] of guideText('contract')!.matchAll(/`([a-z]+_[a-z_]+)`/g)) if (!words.includes(name!)) expect(names.has(name!), `contract: ${name}`).toBe(true);
    // The tools the instructions point to for the project work.
    for (const name of ['create_creative', 'open_draft', 'export', 'wait_job', 'share_with_client', 'upload_link']) expect(MCP_INSTRUCTIONS).toContain(`\`${name}\``);
    // Which project: asked when the person has not said and more than one could fit, never guessed (decision 2240).
    expect(MCP_INSTRUCTIONS).toContain('ask them which one, naming the candidates');
    expect(builtInMcpTools().find((t) => t.name === 'upload_link')!.description).toContain('ask the person which project');
    // I2: a conflict has a way out that keeps the colleague's change (the server's side), not only overwrite.
    for (const text of [MCP_INSTRUCTIONS, guideText('start')!]) expect(text).toContain('`take_server`');
  });
});
