// @vitest-environment node
/**
 * Remote MCP, Task 3 (spec §5.1, §5.3): the `/mcp` endpoint signs in with a connector's access token, serves the tools
 * through a stateless Streamable HTTP server, and its tools call the workspace routes in process as the person, through
 * an allow-list, audited `via mcp` with the client's name.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git } from '../src/git.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { totpCode } from '../src/platform/crypto.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { mcpMayReach } from '../src/platform/mcp/allow-list.ts';
import { MCP_INTERNAL_HEADER, mcpInternalSignIn } from '../src/platform/mcp/caller.ts';
import { McpConnections } from '../src/platform/mcp/connections.ts';
import { MCP_INSTRUCTIONS } from '../src/platform/mcp/instructions.ts';
import { McpToolError, type McpTool } from '../src/platform/mcp/tools/registry.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { CONTEXT_MD, compositionSchemaFile } from '../src/project-template.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const REDIRECT = 'http://127.0.0.1:5123/callback';
const CLIENT = 'Claude Code';

let dir: string;
let app: FastifyInstance;
let p: PlatformDb;
let acc: Accounts;
let wss: Workspaces;
let conns: McpConnections;
let origin: string;
const clients: Client[] = [];

/** A test tool: calls a route through `ctx.call` and answers what came back, or the McpToolError's fields. */
const probe: McpTool = {
  name: 'probe',
  description: 'test only',
  input: { method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']), path: z.string(), body: z.unknown().optional() },
  run: async (ctx, args: { method: 'GET'; path: string; body?: unknown }) => {
    try {
      const result = await ctx.call(args.method, args.path, args.body);
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, result, user: ctx.user.id, client: ctx.clientName, origin: ctx.origin }) }] };
    } catch (e) {
      if (!(e instanceof McpToolError)) throw e;
      return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: e.name, status: e.status, code: e.code, message: e.message }) }] };
    }
  },
};

/** A test tool: the connection is revoked, then a route is called. */
const revokeThenCall: McpTool = {
  name: 'revoke_then_call',
  description: 'test only',
  input: { path: z.string() },
  run: async (ctx, args: { path: string }) => {
    conns.revoke(ctx.user.id, ctx.connectionId);
    return probe.run(ctx, { method: 'GET', path: args.path });
  },
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-mcp-endpoint-'));
  const key = randomBytes(32);
  p = openPlatformDb(dir);
  acc = new Accounts(p, key);
  wss = new Workspaces(p, dir);
  conns = new McpConnections(p, Date.now);
  const host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key,
    baseDeps: {
      git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
      sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
    },
  });
  app = await buildPlatformApp({
    dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: () => {},
    mcpExtraTools: [(add) => { add(probe); add(revokeThenCall); }],
  });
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
/** A user with TOTP on and a connector connection made through the code exchange. */
async function connectorUser(name: string, isAdmin = false) {
  const email = `m${++n}@x.test`;
  const { token: invite } = acc.createInvite({ email, isAdmin, createdBy: null });
  const user = (await acc.acceptInvite(invite, { name, password: PW })).user;
  const { secret } = acc.beginTotp(user.id);
  acc.confirmTotp(user.id, totpCode(secret, Math.floor(Date.now() / 30_000)));
  const verifier = randomBytes(32).toString('base64url');
  const code = conns.createCode({
    userId: user.id, clientId: 'https://claude.ai/oauth/claude-code-client-metadata', clientName: CLIENT,
    codeChallenge: createHash('sha256').update(verifier).digest('base64url'), redirectUri: REDIRECT, resource: `${origin}/mcp`,
  });
  const pair = conns.exchangeCode({ code, codeVerifier: verifier, redirectUri: REDIRECT, clientId: 'https://claude.ai/oauth/claude-code-client-metadata' });
  if (!pair) throw new Error('no token');
  const connectionId = conns.list(user.id)[0]!.id;
  return { user, token: pair.access_token, connectionId };
}

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  await client.connect(transport);
  clients.push(client);
  return client;
}

const textOf = (r: unknown): string => ((r as { content: Array<{ type: string; text: string }> }).content[0]!).text;
const callProbe = async (c: Client, method: string, path: string, body?: unknown) =>
  JSON.parse(textOf(await c.callTool({ name: 'probe', arguments: { method, path, ...(body === undefined ? {} : { body }) } }))) as Record<string, unknown>;

async function setup() {
  const admin = await connectorUser('Ada', true);
  const viewer = await connectorUser('Vic');
  const a = wss.create('Alpha', admin.user.id);
  const b = wss.create('Beta', viewer.user.id);
  wss.setMember(a.id, admin.user.id, 'admin', { isServerAdmin: true });
  wss.setMember(b.id, viewer.user.id, 'admin', { isServerAdmin: true });
  wss.setMember(b.id, admin.user.id, 'viewer', { isServerAdmin: true });
  wss.setMember(a.id, viewer.user.id, 'member', { isServerAdmin: true });
  return { admin, viewer, a, b };
}

type AuditRow = { actor_type: string; actor_id: string; actor_label: string; client: string | null; action: string; target: string | null };
async function auditRow(action: string, workspaceId: string, ms = 5_000): Promise<AuditRow> {
  const start = Date.now();
  for (;;) {
    const row = p.db.prepare('SELECT * FROM audit_log WHERE action = ? AND workspace_id = ? ORDER BY id DESC LIMIT 1').get(action, workspaceId) as AuditRow | undefined;
    if (row) return row;
    if (Date.now() - start > ms) throw new Error(`no ${action} audit row`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } };
const post = (headers: Record<string, string>) => fetch(`${origin}/mcp`, {
  method: 'POST', body: JSON.stringify(initialize),
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
});

describe('/mcp sign-in', () => {
  it('no token: 401 with the resource metadata pointer', async () => {
    const pointer = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;
    const none = await post({});
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toBe(pointer);
    // An unknown or malformed token: the same answer.
    for (const token of [`msa_${'x'.repeat(43)}`, 'nonsense']) {
      const bad = await post({ authorization: `Bearer ${token}` });
      expect(bad.status, token).toBe(401);
      expect(bad.headers.get('www-authenticate')).toBe(pointer);
    }
  });

  it('an msa_ token works on /mcp and is refused elsewhere', async () => {
    const { admin, a } = await setup();
    const client = await connect(admin.token);
    expect(client.getServerVersion()?.name).toBe('motion-studio');
    const elsewhere = await fetch(`${origin}/api/w/${a.id}/projects`, { headers: { authorization: `Bearer ${admin.token}` } });
    expect(elsewhere.status).toBe(403);
    expect(((await elsewhere.json()) as { code: string }).code).toBe('connector-not-allowed');
    // A stateless server: no session to resume, so GET (a server stream) is not offered.
    const get = await fetch(`${origin}/mcp`, { headers: { authorization: `Bearer ${admin.token}`, accept: 'text/event-stream' } });
    expect(get.status).toBe(405);
  });

  it('a forged internal header is refused', async () => {
    const { admin, a } = await setup();
    for (const value of [`${'A'.repeat(43)}.${admin.connectionId}`, admin.connectionId, '', `.${admin.connectionId}`]) {
      const res = await fetch(`${origin}/api/w/${a.id}/projects`, { headers: { [MCP_INTERNAL_HEADER]: value } });
      expect(res.status, value).toBe(401);
    }
    // Through inject too (the same hooks): a wrong secret is a wrong secret.
    const injected = await app.inject({ method: 'GET', url: `/api/w/${a.id}/projects`, headers: { [MCP_INTERNAL_HEADER]: `${'B'.repeat(43)}.${admin.connectionId}` } });
    expect(injected.statusCode).toBe(401);
  });

  it('the internal header signs in only a request made by inject, with the right secret, for a live connection', async () => {
    const { admin } = await setup();
    const fromNetwork = { raw: {} } as unknown as FastifyRequest;
    const fromInject = { raw: { _lightMyRequest: {} } } as unknown as FastifyRequest;
    const status = (fn: () => unknown) => { try { fn(); return 200; } catch (e) { return (e as { status: number }).status; } };
    // The right secret is not enough from the network.
    expect(status(() => mcpInternalSignIn(fromNetwork, `S3CRET.${admin.connectionId}`, 'S3CRET', conns))).toBe(401);
    expect(mcpInternalSignIn(fromInject, `S3CRET.${admin.connectionId}`, 'S3CRET', conns)).toMatchObject({ connectionId: admin.connectionId, clientName: CLIENT, user: { id: admin.user.id } });
    for (const value of [`S3CRET!.${admin.connectionId}`, `S3CRET.nope`, 'S3CRET', ['S3CRET', admin.connectionId], undefined]) {
      expect(status(() => mcpInternalSignIn(fromInject, value as string, 'S3CRET', conns)), String(value)).toBe(401);
    }
  });

  it('a revoked connection loses its in-process calls at once', async () => {
    const { admin, a } = await setup();
    const client = await connect(admin.token);
    // Revoked between the endpoint's sign-in and the tool's call: the internal header re-checks the connection.
    const out = JSON.parse(textOf(await client.callTool({ name: 'revoke_then_call', arguments: { path: `/api/w/${a.id}/projects` } })));
    expect(out).toMatchObject({ ok: false, status: 401 });
    expect((await post({ authorization: `Bearer ${admin.token}` })).status).toBe(401);
  });
});

describe('/mcp tools', () => {
  it('tools/list carries whoami, list_projects, guide; instructions ≤ 4096 chars and mention guide', async () => {
    const { admin } = await setup();
    const client = await connect(admin.token);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['whoami', 'list_projects', 'guide']));
    const instructions = client.getInstructions() ?? '';
    expect(instructions).toBe(MCP_INSTRUCTIONS);
    expect(instructions.length).toBeLessThanOrEqual(4096);
    expect(instructions).toContain('guide');
  });

  it('whoami and list_projects show every workspace with the role', async () => {
    const { admin, viewer, a, b } = await setup();
    const client = await connect(admin.token);
    // A project in each workspace, made through the tools' own path (the viewer cannot: the UI's refusal).
    expect((await callProbe(client, 'POST', `/api/w/${a.id}/projects`, { name: 'Acme' })).ok).toBe(true);
    const refused = await callProbe(client, 'POST', `/api/w/${b.id}/projects`, { name: 'Nope' });
    expect(refused).toMatchObject({ ok: false, status: 403 });
    const vclient = await connect(viewer.token);
    expect((await callProbe(vclient, 'POST', `/api/w/${b.id}/projects`, { name: 'Bravo' })).ok).toBe(true);

    const who = textOf(await client.callTool({ name: 'whoami', arguments: {} }));
    expect(who).toContain(admin.user.email);
    expect(who).toContain(`Alpha (workspace ${a.id}): admin`);
    expect(who).toContain(`Beta (workspace ${b.id}): viewer`);

    const list = textOf(await client.callTool({ name: 'list_projects', arguments: {} }));
    expect(list).toContain(`Alpha (workspace ${a.id}, admin)`);
    expect(list).toContain('Acme (project acme)');
    expect(list).toContain(`Beta (workspace ${b.id}, viewer)`);
    expect(list).toContain('Bravo (project bravo)');
    const one = textOf(await client.callTool({ name: 'list_projects', arguments: { workspace: 'beta' } }));
    expect(one).toContain('Bravo');
    expect(one).not.toContain('Acme');
  });

  it('the allow-list refuses administration even for an admin', async () => {
    const { admin, a } = await setup();
    const client = await connect(admin.token);
    const members = await callProbe(client, 'GET', `/api/w/${a.id}/members`);
    expect(members).toMatchObject({ ok: false, error: 'McpToolError', status: 403, code: 'mcp-not-allowed' });
    // Task 7: the budget is read (get_budget); its caps (PUT) and the queue limits stay with the admins, in the app.
    for (const path of ['/api/admin/users', '/api/auth/connections', `/api/w/${a.id}/queue-limits`]) {
      expect(await callProbe(client, 'GET', path), path).toMatchObject({ ok: false, status: 403 });
    }
    expect(mcpMayReach('GET', '/api/w/x/members')).toBe(false);
    expect(mcpMayReach('PUT', '/api/w/x/budget')).toBe(false);
    expect(mcpMayReach('POST', '/api/w/x/projects/p/creatives/c/turns')).toBe(false);
    // What the account tools use, and nothing that only looks like it.
    expect(mcpMayReach('GET', '/api/auth/me')).toBe(true);
    expect(mcpMayReach('GET', '/api/w/x/projects')).toBe(true);
    for (const path of ['/api/w/x/projects/', '/api/w//projects', '/api/w/x/projects/../members', '/api/w/%2e%2e/projects', '/api/w/x/../x/projects']) {
      expect(mcpMayReach('GET', path), path).toBe(false);
    }
    // A query string is not part of the path.
    expect(mcpMayReach('GET', '/api/w/x/projects?a=/members')).toBe(true);
    expect(mcpMayReach('HEAD', '/api/w/x/projects')).toBe(false);
  });

  it('guide contract speaks of the draft and keeps CONTEXT_MD\'s composition rules (decision 2246); schema by section stays under 20 000 characters', async () => {
    const { admin } = await setup();
    const client = await connect(admin.token);
    const contract = textOf(await client.callTool({ name: 'guide', arguments: { topic: 'contract' } }));
    for (const word of ['validate_draft', 'copy_from_assets', 'compositions/<format>/', 'guide` topic `schema`']) expect(contract).toContain(word);
    for (const word of ['outputs/vN', '.studio/composition.schema.json', 'This folder']) expect(contract).not.toContain(word);
    expect(contract).not.toMatch(/\bturns?\b/);
    // Every composition rule is CONTEXT_MD's own text: from the line after the schema's to its brand section.
    const rules = (t: string) => t.slice(t.indexOf('\n', t.indexOf('The full JSON Schema is')) + 1, t.indexOf('## Brand and assets')).trimEnd();
    expect(rules(contract).length).toBeGreaterThan(2_000);
    // One sentence changed: the editor's copy in work/editor/ is not in a draft.
    const editorLine = 'A version made in the editor names it in the next request, and an exact copy of its compositions is in `creatives/<slug>/work/editor/<format-id>/`.';
    expect(CONTEXT_MD).toContain(editorLine);
    expect(contract).not.toContain('work/editor');
    expect(rules(contract)).toBe(rules(CONTEXT_MD).replace(editorLine, 'A version made in the editor is the latest like any other: your draft starts from it, and `read_version` shows earlier ones.'));
    expect(contract).not.toMatch(/view_frames|preview_frames|validate_composition|report_progress/);
    const index = textOf(await client.callTool({ name: 'guide', arguments: { topic: 'schema' } }));
    expect(index.length).toBeLessThan(20_000);
    const schema = JSON.parse(compositionSchemaFile()) as { $defs: Record<string, unknown> };
    const sections = ['root', ...Object.keys(schema.$defs)];
    for (const section of sections) {
      expect(index, section).toContain(section);
      const text = textOf(await client.callTool({ name: 'guide', arguments: { topic: 'schema', section } }));
      expect(text.length, section).toBeLessThan(20_000);
      expect(text.length, section).toBeGreaterThan(10);
    }
    const unknown = await client.callTool({ name: 'guide', arguments: { topic: 'schema', section: 'nope' } });
    expect(unknown.isError).toBe(true);
    for (const topic of ['start', 'review', 'paid']) {
      const text = textOf(await client.callTool({ name: 'guide', arguments: { topic } }));
      expect(text.length, topic).toBeGreaterThan(200);
      expect(text, topic).not.toMatch(/\b(?:clone_project|pull|push)\b/);
    }
  });

  it('audit rows of MCP calls say via mcp and the client name', async () => {
    const { admin, a } = await setup();
    const client = await connect(admin.token);
    expect((await callProbe(client, 'POST', `/api/w/${a.id}/projects`, { name: 'Acme' })).ok).toBe(true);
    const row = await auditRow('core.request', a.id);
    expect(row).toMatchObject({ actor_type: 'plugin', actor_id: admin.user.id, client: 'mcp' });
    expect(row.actor_label).toBe(`${admin.user.email} · ${CLIENT}`);
  });
});
