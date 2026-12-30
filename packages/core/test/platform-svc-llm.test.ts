// @vitest-environment node
/**
 * Service API `/llm`, delivery 1, Task 7 (design §1, §2, §5, §6): `POST /api/svc/v1/llm`, one synchronous call to a Gemini
 * or Anthropic model with the workspace's key. The provider modules are fakes that record each request and answer from a
 * queue; nothing reaches the network.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { Budgets } from '../src/platform/budgets.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { ServiceClients } from '../src/platform/svc/clients.ts';
import { LlmCalls } from '../src/platform/svc/llm-calls.ts';
import { checkAnswer, llmLimitsFromEnv } from '../src/platform/svc/routes-llm.ts';
import { WorkspaceVault } from '../src/platform/workspace-vault.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { ProviderError } from '../src/providers/http.ts';
import { costOf, priceOf } from '../src/providers/llm/prices.ts';
import type { LlmModule, LlmRequest, LlmResult, LlmUsage } from '../src/providers/llm/types.ts';
import { schemaProblem, validateAgainst } from '../src/providers/llm/validate.ts';
import type { Transport } from '../src/providers/safe-fetch.ts';

const PW = 'correct horse battery';
const MARKER = 'MARKER-CONTENT-7f3a';
const MB = 1024 * 1024;

let dir: string;
let key: Buffer;
let p: PlatformDb;
let app: FastifyInstance;
let clock: number;
const now = () => clock;
let n = 0;
let logLines: string[];
let site: Map<string, { body: Buffer; type: string }>;

const lookup = async (host: string) => [{ address: host === 'intranet.test' ? '10.0.0.7' : '93.184.216.34', family: 4 as const }];
const transport: Transport = async (url, _init, resolve) => {
  await resolve(url.hostname);
  const f = site.get(url.href);
  if (!f) return new Response('no', { status: 404 });
  return new Response(new Uint8Array(f.body), { status: 200, headers: { 'content-type': f.type } });
};

const usage = (inputTokens: number, outputTokens: number): LlmUsage => ({ inputTokens, outputTokens, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });

type Answer = Partial<LlmResult> | Error | ((req: LlmRequest, signal: AbortSignal) => Promise<Partial<LlmResult>>);
interface Fake extends LlmModule { calls: { req: LlmRequest; key: string; signal: AbortSignal }[]; queue: Answer[] }
function fake(): Fake {
  const f: Fake = {
    calls: [], queue: [],
    async call(req, k, signal) {
      f.calls.push({ req, key: k, signal });
      const a = f.queue.shift() ?? {};
      if (a instanceof Error) throw a;
      const r = typeof a === 'function' ? await a(req, signal) : a;
      return { text: 'hello', stopReason: 'end', providerStopReason: 'STOP', model: req.model, usage: usage(1000, 200), ...r };
    },
  };
  return f;
}

let gem: Fake;
let ant: Fake;
let budgets: Budgets;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-svc-llm-'));
  key = randomBytes(32);
  clock = Date.UTC(2026, 11, 29, 12);
  logLines = [];
  site = new Map();
  gem = fake();
  ant = fake();
});
afterEach(async () => {
  await app?.close();
  p?.close();
  app = undefined as never;
  p = undefined as never;
  rmSync(dir, { recursive: true, force: true });
});

async function setup(opts: { limits?: Record<string, number>; keys?: Array<'gemini' | 'anthropic'>; listen?: boolean } = {}) {
  p = openPlatformDb(dir);
  budgets = new Budgets(p, new AuditLog(p, now), now);
  const errors: unknown[] = [];
  app = await buildPlatformApp({
    dataDir: dir, secretKey: key, insecureCookies: true, now, budgets,
    logError: (e) => { errors.push(e); }, svcLog: (l) => { logLines.push(l); },
    llm: { modules: { gemini: gem, anthropic: ant }, download: { transport, lookup }, limits: opts.limits ?? {} },
  });
  const acc = new Accounts(p, key);
  const wss = new Workspaces(p, dir);
  const { token } = acc.createInvite({ email: `u${++n}@x.test`, isAdmin: true, createdBy: null });
  const user = (await acc.acceptInvite(token, { name: 'N', password: PW })).user;
  const ws = wss.create('A', user.id).id;
  const vault = new WorkspaceVault(p, key, ws);
  for (const k of opts.keys ?? ['gemini', 'anthropic']) await vault.set(k, `${k}-secret-key-123`);
  const clients = new ServiceClients(p.db, key, now);
  const a = clients.create(ws, 'Trion', user.id, null);
  const A = (payload: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: '/api/svc/v1/llm', headers: { authorization: `Bearer ${a.key}`, ...headers }, payload: payload as object });
  return { ws, a, A, errors };
}

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const PDF = Buffer.from(`%PDF-1.4\n${MARKER}\n%%EOF`);
const simple = (extra: Record<string, unknown> = {}) => ({ provider: 'gemini', model: 'gemini-3.5-flash', messages: [{ role: 'user', content: `Say hi ${MARKER}` }], ...extra });
const rows = () => p.db.prepare('SELECT * FROM svc_llm_calls ORDER BY at, id').all() as Array<Record<string, unknown>>;
const usageRows = () => p.db.prepare(`SELECT * FROM workspace_usage WHERE kind = 'llm'`).all() as Array<Record<string, unknown>>;
const SCHEMA = { type: 'object', required: ['b'], properties: { b: { type: 'integer' } } };

describe('validateAgainst', () => {
  it('answers paths and rule names only, never values', () => {
    expect(validateAgainst(SCHEMA, { b: 1 })).toEqual([]);
    const errs = validateAgainst({ type: 'object', properties: { a: { type: 'string' }, l: { type: 'array', items: { type: 'integer' } } }, required: ['b'] }, { a: MARKER, l: [1, MARKER] });
    expect(errs).toEqual(expect.arrayContaining([{ path: '', rule: 'required' }, { path: '/l/1', rule: 'type' }]));
    expect(JSON.stringify(errs)).not.toContain(MARKER);
    for (const e of errs) expect(Object.keys(e).sort()).toEqual(['path', 'rule']);
  });
});

describe('happy path', () => {
  it('Gemini with text, a base64 PNG and a PDF answers 200 with the cost, one call row and one usage row', async () => {
    const { a, A } = await setup();
    gem.queue.push({ text: `Hi ${MARKER}`, usage: { ...usage(3000, 500), inputByModality: { text: 1000, image: 1000, document: 1000 } } });
    const res = await A({
      provider: 'gemini', model: 'gemini-3.5-flash', system: 'Be brief.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Look' }, { type: 'image', data: PNG.toString('base64'), mediaType: 'image/png' }, { type: 'pdf', data: PDF.toString('base64') }] }],
      tags: { module: 'triage', site: 's1' },
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    const cost = costOf(priceOf('gemini', 'gemini-3.5-flash')!, { ...usage(3000, 500) });
    expect(body).toEqual({
      text: `Hi ${MARKER}`, stopReason: 'end', providerStopReason: 'STOP', provider: 'gemini', model: 'gemini-3.5-flash',
      usage: { inputTokens: 3000, outputTokens: 500, cachedInputTokens: 0, reasoningTokens: 0, inputByModality: { text: 1000, image: 1000, document: 1000 } },
      costUsd: cost, tags: { module: 'triage', site: 's1' }, callId: expect.stringMatching(/^l_[A-Za-z0-9_-]{22}$/), durationMs: expect.any(Number),
    });
    expect(gem.calls).toHaveLength(1);
    const req = gem.calls[0]!.req;
    expect(gem.calls[0]!.key).toBe('gemini-secret-key-123');
    expect(req).toMatchObject({ model: 'gemini-3.5-flash', system: 'Be brief.', schemaName: 'answer', maxOutputTokens: priceOf('gemini', 'gemini-3.5-flash')!.defaultMaxOutput, cache: false, fallback: true });
    expect(req.messages[0]!.parts[1]).toEqual({ type: 'image', bytes: PNG, mediaType: 'image/png' });
    expect(req.messages[0]!.parts[2]).toEqual({ type: 'pdf', bytes: PDF });
    const r = rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ id: body.callId, client_id: a.client.id, provider: 'gemini', model: 'gemini-3.5-flash', input_tokens: 3000, output_tokens: 500, cost_usd: cost, status: 'ok' });
    expect(JSON.parse(String(r[0]!.tags_json))).toEqual({ module: 'triage', site: 's1' });
    const u = usageRows();
    expect(u).toHaveLength(1);
    expect(u[0]).toMatchObject({ provider: 'gemini', actor_id: `client:${a.client.id}`, job_id: body.callId, cost_usd: cost });
    // Nothing kept: no content in the tables or the log.
    const dump = JSON.stringify([rows(), usageRows(), p.db.prepare('SELECT * FROM audit_log').all(), logLines]);
    expect(dump).not.toContain(MARKER);
  });

  it('a string content is one text part; temperature is dropped when the model refuses it', async () => {
    const { A } = await setup();
    expect((await A(simple({ temperature: 0.5 }))).statusCode).toBe(200);
    expect(gem.calls[0]!.req.messages[0]!.parts).toEqual([{ type: 'text', text: `Say hi ${MARKER}` }]);
    expect(gem.calls[0]!.req.temperature).toBeUndefined();
    expect((await A(simple({ model: 'gemini-3.1-pro-preview', temperature: 0.5 }))).statusCode).toBe(200);
    expect(gem.calls[1]!.req.temperature).toBe(0.5);
  });

  it('a usage of zeros answers 200 and flags the row ok-no-usage', async () => {
    const { A } = await setup();
    gem.queue.push({ usage: usage(0, 0) });
    const res = await A(simple());
    expect(res.statusCode).toBe(200);
    expect(res.json().costUsd).toBe(0);
    expect(rows()[0]!.status).toBe('ok-no-usage');
  });
});

describe('schema', () => {
  it('retry: a mismatch is tried again; both attempts are charged', async () => {
    const { A } = await setup();
    gem.queue.push({ text: '{"a":1}', usage: usage(1000, 100) }, { text: '{"b":2}', usage: usage(1000, 150) });
    const res = await A(simple({ schema: SCHEMA }));
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.json).toEqual({ b: 2 });
    expect(body.schemaErrors).toBeUndefined();
    expect(gem.calls).toHaveLength(2);
    expect(gem.calls[0]!.req.schema).toEqual(SCHEMA);
    const price = priceOf('gemini', 'gemini-3.5-flash')!;
    const total = Math.round((costOf(price, usage(1000, 100)) + costOf(price, usage(1000, 150))) * 1e6) / 1e6;
    expect(body.costUsd).toBe(total);
    expect(body.usage).toMatchObject({ inputTokens: 2000, outputTokens: 250 });
    expect(usageRows()[0]!.cost_usd).toBe(total);
  });

  it('retry: two mismatches answer 502 provider-error with paths and rules only; the cost is still recorded', async () => {
    const { A } = await setup();
    gem.queue.push({ text: `{"a":"${MARKER}"}` }, { text: `{"a":"${MARKER}"}` });
    const res = await A(simple({ schema: SCHEMA }));
    expect(res.statusCode).toBe(502);
    const err = res.json().error;
    expect(err.code).toBe('provider-error');
    expect(err.schemaErrors[0]).toEqual({ path: '', rule: 'required' });
    expect(err.details).toBeUndefined();
    expect(res.body).not.toContain(MARKER);
    expect(gem.calls).toHaveLength(2);
    expect(rows()[0]).toMatchObject({ status: 'provider-error' });
    expect(Number(rows()[0]!.cost_usd)).toBeGreaterThan(0);
    expect(usageRows()).toHaveLength(1);
  });

  it('none: one call, 200 with json and schemaErrors; text that does not parse has no json', async () => {
    const { A } = await setup();
    gem.queue.push({ text: '{"a":1}' });
    const res = await A(simple({ schema: SCHEMA, schemaValidation: 'none' }));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ json: { a: 1 }, schemaErrors: [{ path: '', rule: 'required' }] });
    expect(gem.calls).toHaveLength(1);
    gem.queue.push({ text: 'not json' });
    const res2 = await A(simple({ schema: SCHEMA, schemaValidation: 'none' }));
    expect(res2.statusCode).toBe(200);
    expect(res2.json().json).toBeUndefined();
    expect(res2.json().schemaErrors).toEqual([{ path: '', rule: 'json' }]);
  });

  it('max-tokens is never retried: 200 with schemaErrors', async () => {
    const { A } = await setup();
    gem.queue.push({ text: '{"b":', stopReason: 'max-tokens', providerStopReason: 'MAX_TOKENS' });
    const res = await A(simple({ schema: SCHEMA }));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ stopReason: 'max-tokens', schemaErrors: [{ path: '', rule: 'json' }] });
    expect(res.json().json).toBeUndefined();
    expect(gem.calls).toHaveLength(1);
  });

  it('a schema the validator cannot use is refused before any call', async () => {
    const { A } = await setup();
    for (const schema of [
      { type: 'object', properties: { a: { type: 'string', pattern: '[' } } },
      { type: 'object', properties: { a: { $ref: '#/$defs/missing' } } },
      { type: 'object', patternProperties: { '(': {} } },
    ]) {
      const res = await A(simple({ schema }));
      expect(res.statusCode, JSON.stringify(schema)).toBe(400);
      expect(res.json().error.code).toBe('invalid-request');
      expect(res.json().error.message).toMatch(/^schema\//);
    }
    expect(gem.calls).toHaveLength(0);
    expect(rows()).toHaveLength(0);
    // A $ref that resolves is fine.
    gem.queue.push({ text: '{"b":"x"}' });
    expect((await A(simple({ schema: { type: 'object', $defs: { s: { type: 'string' } }, properties: { b: { $ref: '#/$defs/s' } } } }))).statusCode).toBe(200);
  });

  it('checkAnswer never throws: a schema the validator cannot use is one "schema" error, never retried', () => {
    expect(schemaProblem({ type: 'object', properties: { a: { pattern: '[' } } })).toBe('/properties/a/pattern: not a valid regular expression');
    expect(checkAnswer({ type: 'object', properties: { a: { type: 'string', pattern: '[' } } }, '{"a":"x"}')).toEqual({ json: { a: 'x' }, errors: [{ path: '', rule: 'schema' }], broken: true });
    expect(checkAnswer({ type: 'object', properties: { a: { $ref: '#/$defs/missing' } } }, '{"a":1}')).toMatchObject({ errors: [{ path: '', rule: 'schema' }], broken: true });
    expect(checkAnswer({ type: 'object' }, 'nope')).toEqual({ errors: [{ path: '', rule: 'json' }] });
  });

  it('a schema whose root is not an object is refused', async () => {
    const { A } = await setup();
    const res = await A(simple({ schema: { type: 'array' } }));
    expect(res.statusCode).toBe(400);
    expect(gem.calls).toHaveLength(0);
  });
});

describe('refusals before any provider call', () => {
  it('answers each refusal without calling the provider', async () => {
    const { A } = await setup({ keys: ['gemini'] });
    const check = async (payload: unknown, status: number, code: string, headers: Record<string, string> = {}) => {
      const res = await A(payload, headers);
      expect(res.statusCode, `${JSON.stringify(payload).slice(0, 200)} → ${res.body}`).toBe(status);
      expect(res.json().error.code).toBe(code);
      return res.json().error as { message: string; details?: unknown };
    };
    const openai = await check(simple({ provider: 'openai', model: 'gpt-5' }), 400, 'model-not-priced');
    expect(openai.message).not.toMatch(/gemini|claude|gpt-/);
    const unknown = await check(simple({ model: 'gemini-unknown' }), 400, 'model-not-priced');
    expect(unknown.message).toContain('gemini-3.5-flash');
    expect(unknown.message).not.toContain('claude');
    await check(simple({ provider: 'anthropic', model: 'claude-opus-5-5' }), 409, 'provider-not-configured');
    await check(simple(), 400, 'invalid-request', { 'idempotency-key': 'k1' });
    await check(simple({ tags: { a: '1', b: '2', c: '3', d: '4', e: '5' } }), 400, 'invalid-request');
    await check(simple({ tags: { module: 'has space' } }), 400, 'invalid-request');
    await check(simple({ tags: { Module: 'x' } }), 400, 'invalid-request');
    const prefixed = await check({ ...simple(), messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }, { type: 'image', data: `data:image/png;base64,${PNG.toString('base64')}`, mediaType: 'image/png' }] }] }, 400, 'invalid-request');
    expect(prefixed.message).toContain('messages.0.content.1.data');
    const big = Buffer.alloc(11 * MB, 1);
    const tooBig = await check({ ...simple(), messages: [{ role: 'user', content: [{ type: 'image', data: big.toString('base64'), mediaType: 'image/png' }] }] }, 400, 'invalid-request');
    expect(tooBig.message).toContain('messages.0.content.0');
    const nine = Buffer.alloc(9 * MB, 1).toString('base64');
    await check({ ...simple(), messages: [{ role: 'user', content: [{ type: 'image', data: nine, mediaType: 'image/png' }, { type: 'image', data: nine, mediaType: 'image/png' }, { type: 'pdf', data: Buffer.alloc(3 * MB, 1).toString('base64') }] }] }, 400, 'invalid-request');
    const parts = Array.from({ length: 21 }, () => ({ type: 'image', data: PNG.toString('base64'), mediaType: 'image/png' }));
    await check({ ...simple(), messages: [{ role: 'user', content: parts }] }, 400, 'invalid-request');
    await check({ ...simple(), messages: [{ role: 'assistant', content: 'x' }] }, 400, 'invalid-request');
    await check({ ...simple(), messages: Array.from({ length: 201 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x' })) }, 400, 'invalid-request');
    await check({ ...simple(), messages: [{ role: 'user', content: 'x'.repeat(1_000_001) }] }, 400, 'invalid-request');
    const huge = await A({ ...simple(), system: 'x'.repeat(33 * MB) });
    expect(huge.statusCode).toBe(413);
    expect(gem.calls).toHaveLength(0);
    expect(rows()).toHaveLength(0);
  });

  it('budget: a total cap below the estimate answers 409 budget-exceeded', async () => {
    const { ws, A } = await setup();
    p.db.prepare('INSERT INTO workspace_budgets (workspace_id, total_usd, updated_at) VALUES (?, ?, ?)').run(ws, 0.0001, clock);
    const res = await A(simple());
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('budget-exceeded');
    // English whatever the server's language (the tests run in Italian).
    expect(res.json().error.message).toMatch(/^The workspace's monthly budget does not allow this call \(estimated at most \$\d+\.\d{4}\): an admin of the workspace can raise the cap\.$/);
    expect(gem.calls).toHaveLength(0);
  });
});

describe('url parts', () => {
  it('fetches the file with the safe download; a private address is a 400', async () => {
    const { A } = await setup();
    site.set('https://cdn.test/a.png', { body: PNG, type: 'image/png' });
    site.set('https://cdn.test/a.pdf', { body: PDF, type: 'application/pdf' });
    const res = await A({ ...simple(), messages: [{ role: 'user', content: [{ type: 'image', url: 'https://cdn.test/a.png' }, { type: 'pdf', url: 'https://cdn.test/a.pdf' }] }] });
    expect(res.statusCode, res.body).toBe(200);
    expect(gem.calls[0]!.req.messages[0]!.parts).toEqual([{ type: 'image', bytes: PNG, mediaType: 'image/png' }, { type: 'pdf', bytes: PDF }]);
    for (const url of ['https://127.0.0.1/x.png', 'https://intranet.test/x.png', 'http://cdn.test/a.png', 'https://cdn.test/missing.png']) {
      const r = await A({ ...simple(), messages: [{ role: 'user', content: [{ type: 'image', url }] }] });
      expect(r.statusCode, url).toBe(400);
      expect(r.json().error.code).toBe('invalid-request');
      expect(r.json().error.message).toContain('messages.0.content.0.url');
    }
    site.set('https://cdn.test/page.html', { body: Buffer.from('<html>'), type: 'text/html' });
    expect((await A({ ...simple(), messages: [{ role: 'user', content: [{ type: 'image', url: 'https://cdn.test/page.html' }] }] })).statusCode).toBe(400);
    expect(gem.calls).toHaveLength(1);
  });
});

describe('limits', () => {
  it('the calls in flight of a client: the next one is a 429 at once, and every exit frees its slot', async () => {
    const { A } = await setup({ limits: { perClient: 2 } });
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    gem.queue.push(async () => { await gate; return {}; }, async () => { await gate; return {}; });
    const first = A(simple());
    const second = A(simple());
    await vi.waitFor(() => expect(gem.calls).toHaveLength(2));
    const third = await A(simple());
    expect(third.statusCode).toBe(429);
    expect(third.json().error.code).toBe('rate-limited');
    open();
    expect((await first).statusCode).toBe(200);
    expect((await second).statusCode).toBe(200);
    // 30 calls refused after the slot was taken (no key, a bad part, an unpriced model) give their slot back.
    for (let i = 0; i < 10; i++) {
      expect((await A(simple({ model: 'gemini-unknown' }))).statusCode).toBe(400);
      expect((await A({ ...simple(), messages: [{ role: 'user', content: [{ type: 'image', data: '!!', mediaType: 'image/png' }] }] })).statusCode).toBe(400);
      gem.queue.push(new ProviderError(502, 'Gemini answered 500', 500));
      expect((await A(simple())).statusCode).toBe(502);
    }
    let open2!: () => void;
    const gate2 = new Promise<void>((r) => { open2 = r; });
    gem.queue.push(async () => { await gate2; return {}; }, async () => { await gate2; return {}; });
    const x = A(simple());
    const y = A(simple());
    await vi.waitFor(() => expect(gem.calls.length).toBe(14));
    open2();
    expect((await x).statusCode).toBe(200);
    expect((await y).statusCode).toBe(200);
  });

  it('the server-wide count', async () => {
    const { A } = await setup({ limits: { server: 1 } });
    let open!: () => void;
    gem.queue.push(async () => { await new Promise<void>((r) => { open = r; }); return {}; });
    const first = A(simple());
    await vi.waitFor(() => expect(gem.calls).toHaveLength(1));
    expect((await A(simple())).statusCode).toBe(429);
    open();
    expect((await first).statusCode).toBe(200);
  });

  it('rpm: its own per-minute limit, apart from the 60 a minute of the other routes', async () => {
    const { a, A } = await setup({ limits: { rpm: 5 } });
    for (let i = 0; i < 5; i++) expect((await A(simple())).statusCode).toBe(200);
    const sixth = await A(simple());
    expect(sixth.statusCode).toBe(429);
    expect(sixth.json().error.code).toBe('rate-limited');
    expect(Number(sixth.headers['retry-after'])).toBeGreaterThan(0);
    expect((await app.inject({ method: 'GET', url: '/api/svc/v1/ping', headers: { authorization: `Bearer ${a.key}` } })).statusCode).toBe(200);
    clock += 61_000;
    expect((await A(simple())).statusCode).toBe(200);
  });

  it('llmLimitsFromEnv reads the overrides and keeps the defaults', () => {
    expect(llmLimitsFromEnv({})).toEqual({ rpm: 600, perClient: 12, server: 16, bodyBytes: 32 * MB, deadlineMs: 300_000 });
    expect(llmLimitsFromEnv({ SVC_LLM_RPM: '1200', SVC_LLM_CONCURRENT: '40', SVC_LLM_SERVER_CONCURRENT: 'x' })).toMatchObject({ rpm: 1200, perClient: 40, server: 16 });
  });
});

describe('client disconnect', () => {
  it('aborts the provider call, frees the slot and releases the reservation', async () => {
    const { a } = await setup({ limits: { perClient: 1 } });
    const releases: Array<ReturnType<typeof vi.fn>> = [];
    const check = budgets.check.bind(budgets);
    vi.spyOn(budgets, 'check').mockImplementation((...args) => {
      const r = check(...args);
      if (r.ok) { const release = vi.fn(r.release); releases.push(release); return { ...r, release }; }
      return r;
    });
    let seen: AbortSignal | undefined;
    gem.queue.push((_req, signal) => new Promise((_resolve, reject) => {
      seen = signal;
      signal.addEventListener('abort', () => reject(signal.reason));
    }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address() as { port: number };
    const ac = new AbortController();
    const pending = fetch(`http://127.0.0.1:${addr.port}/api/svc/v1/llm`, {
      method: 'POST', signal: ac.signal, headers: { authorization: `Bearer ${a.key}`, 'content-type': 'application/json' }, body: JSON.stringify(simple()),
    }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(gem.calls).toHaveLength(1));
    ac.abort();
    await pending;
    await vi.waitFor(() => expect(seen?.aborted).toBe(true));
    await vi.waitFor(() => expect(releases[0]).toHaveBeenCalled());
    await vi.waitFor(() => expect(rows()[0]?.status).toBe('cancelled'));
    expect(usageRows()).toHaveLength(0);
    // The slot is free again (perClient 1).
    const res = await app.inject({ method: 'POST', url: '/api/svc/v1/llm', headers: { authorization: `Bearer ${a.key}` }, payload: simple() });
    expect(res.statusCode).toBe(200);
    app.server.closeAllConnections(); // the aborted fetch's pool would hold the close for seconds
  });
});

describe('Anthropic fallback', () => {
  it('a fallback to an unpriced model is charged at the requested prices and flagged', async () => {
    const { A } = await setup();
    ant.queue.push({ model: 'claude-unknown-9', usage: usage(2000, 300), providerStopReason: 'end_turn' });
    const res = await A(simple({ provider: 'anthropic', model: 'claude-opus-5-5' }));
    expect(res.statusCode).toBe(200);
    expect(res.json().model).toBe('claude-unknown-9');
    expect(res.json().costUsd).toBe(costOf(priceOf('anthropic', 'claude-opus-5-5')!, usage(2000, 300)));
    expect(rows()[0]!.status).toBe('ok-unpriced-fallback');
  });

  it('declined attempts are billed at their own model prices', async () => {
    const { A } = await setup();
    ant.queue.push({ model: 'claude-opus-5', usage: usage(2000, 300), otherAttempts: [{ model: 'claude-opus-5-5', usage: usage(2000, 0) }] });
    const res = await A(simple({ provider: 'anthropic', model: 'claude-opus-5-5' }));
    expect(res.statusCode).toBe(200);
    const expected = Math.round((costOf(priceOf('anthropic', 'claude-opus-5')!, usage(2000, 300)) + costOf(priceOf('anthropic', 'claude-opus-5-5')!, usage(2000, 0))) * 1e6) / 1e6;
    expect(res.json().costUsd).toBe(expected);
    expect(rows()[0]).toMatchObject({ status: 'ok', model: 'claude-opus-5' });
  });
});

describe('provider errors', () => {
  it('maps 429, 504 and 401; the row holds the code, no cost, and the reservation is released', async () => {
    const { A } = await setup();
    const releases: Array<ReturnType<typeof vi.fn>> = [];
    const check = budgets.check.bind(budgets);
    vi.spyOn(budgets, 'check').mockImplementation((...args) => {
      const r = check(...args);
      if (r.ok) { const release = vi.fn(r.release); releases.push(release); return { ...r, release }; }
      return r;
    });
    gem.queue.push(new ProviderError(429, 'Gemini answered 429: slow down', 429, 'rateLimited', false, 7));
    const r429 = await A(simple());
    expect(r429.statusCode).toBe(429);
    expect(r429.headers['retry-after']).toBe('7');
    expect(r429.json().error.code).toBe('rate-limited');
    gem.queue.push(new ProviderError(504, 'Gemini did not answer within 300 s'));
    const r504 = await A(simple());
    expect(r504.statusCode).toBe(504);
    expect(r504.json().error.code).toBe('timeout');
    gem.queue.push(new ProviderError(401, 'Gemini answered 401: bad key', 401));
    const r401 = await A(simple());
    expect(r401.statusCode).toBe(502);
    expect(r401.json().error).toMatchObject({ code: 'provider-error', providerStatus: 401 });
    expect(rows().map((r) => [r.status, r.cost_usd]).sort()).toEqual([['provider-error', 0], ['rate-limited', 0], ['timeout', 0]]);
    expect(releases).toHaveLength(3);
    for (const r of releases) expect(r).toHaveBeenCalled();
    expect(usageRows()).toHaveLength(0);
  });

  it('the whole call has one deadline, the schema retry included', async () => {
    const { A } = await setup({ limits: { deadlineMs: 80 } });
    gem.queue.push({ text: '{}' }, (_req, signal) => new Promise((_r, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); }));
    const res = await A(simple({ schema: SCHEMA }));
    expect(res.statusCode).toBe(504);
    expect(res.json().error.code).toBe('timeout');
    expect(rows()[0]!.status).toBe('timeout');
    // The first attempt answered: it is billed.
    expect(usageRows()).toHaveLength(1);
  });

  it('a paid answer is never lost to bookkeeping: the failure is logged sanitized and the answer goes back', async () => {
    const { A } = await setup();
    vi.spyOn(budgets, 'recordLlm').mockImplementation(() => { throw new Error(`db locked ${MARKER}`); });
    const res = await A(simple());
    expect(res.statusCode).toBe(200);
    expect(res.json().text).toBe('hello');
    expect(rows()).toHaveLength(1);
    expect(logLines.join('\n')).toMatch(/^svc error: Error/);
    expect(logLines.join('\n')).not.toContain(MARKER);
    const add = vi.spyOn(LlmCalls.prototype, 'add').mockImplementation(() => { throw new Error(MARKER); });
    logLines.length = 0;
    const res2 = await A(simple());
    expect(res2.statusCode).toBe(200);
    expect(logLines).toHaveLength(2);
    expect(logLines.join('\n')).not.toContain(MARKER);
    add.mockRestore();
  });

  it('nothing of the content reaches the log on an unexpected failure', async () => {
    const { A, errors } = await setup();
    gem.queue.push(Object.assign(new Error(MARKER), { cause: MARKER }));
    const res = await A(simple());
    expect(res.statusCode).toBe(500);
    expect(errors).toHaveLength(0);
    expect(logLines.join('\n')).not.toContain(MARKER);
    expect(rows()[0]!.status).toBe('internal');
  });
});

describe('LlmCalls.groups', () => {
  it('groups by tags, provider and model within the dates', async () => {
    const { ws, a } = await setup();
    const calls = new LlmCalls(p.db);
    const row = (id: string, at: number, tags: Record<string, string>, model = 'gemini-3.5-flash', cost = 0.1) => calls.add({
      id, clientId: a.client.id, workspaceId: ws, provider: 'gemini', model, inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, costUsd: cost, tags, status: 'ok', durationMs: 1, at, webSearches: 0,
    });
    row('l_1', 100, { module: 'm1', site: 's1' });
    row('l_2', 200, { module: 'm1', site: 's2' });
    row('l_3', 300, { module: 'm2' }, 'gemini-3.1-pro-preview', 0.2);
    row('l_4', 999, { module: 'm1' });
    const g = calls.groups(a.client.id, ws, 0, 500, ['module', 'model']);
    expect(g).toEqual(expect.arrayContaining([
      { tags: { module: 'm1' }, model: 'gemini-3.5-flash', calls: 2, inputTokens: 20, outputTokens: 10, costUsd: 0.2, webSearches: 0 },
      { tags: { module: 'm2' }, model: 'gemini-3.1-pro-preview', calls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.2, webSearches: 0 },
    ]));
    expect(g).toHaveLength(2);
    const bySite = calls.groups(a.client.id, ws, 0, 500, ['site']);
    expect(bySite).toEqual(expect.arrayContaining([{ tags: { site: 's1' }, calls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.1, webSearches: 0 }, { tags: {}, calls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.2, webSearches: 0 }]));
    expect(calls.groups('other', ws, 0, 500, [])).toEqual([]);
  });

  it('sums the web searches of every row, a failed call\'s included', async () => {
    const { ws, a } = await setup();
    const calls = new LlmCalls(p.db);
    const base = { clientId: a.client.id, workspaceId: ws, provider: 'anthropic', model: 'claude-opus-5-5', inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, costUsd: 0.1, tags: {}, durationMs: 1, at: 100 };
    calls.add({ ...base, id: 'l_1', status: 'ok', webSearches: 2 });
    calls.add({ ...base, id: 'l_2', status: 'provider-error', webSearches: 3 });
    expect(calls.groups(a.client.id, ws, 0, 500, [])).toEqual([
      { tags: {}, calls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.2, webSearches: 5 },
    ]);
  });
});

describe('GET /usage with the LLM calls', () => {
  it('/usage groups the LLM calls by tags, provider and model', async () => {
    const { ws, a } = await setup();
    const clients = new ServiceClients(p.db, key, now);
    const other = clients.create(ws, 'Other', a.client.createdBy ?? null, null);
    const calls = new LlmCalls(p.db);
    const row = (id: string, clientId: string, at: number, tags: Record<string, string>, model: string, cost: number, status = 'ok', inTok = 10) => calls.add({
      id, clientId, workspaceId: ws, provider: model.startsWith('claude') ? 'anthropic' : 'gemini', model, inputTokens: inTok, cachedInputTokens: 0, outputTokens: 5, costUsd: cost, tags, status, durationMs: 1, at, webSearches: 0,
    });
    const T = Date.parse('2026-12-01T00:00:00Z');
    row('l_1', a.client.id, T, { module: 'IMAGING_SESSION', site: 's1' }, 'gemini-3.5-flash', 0.01);
    row('l_2', a.client.id, T + 1000, { module: 'IMAGING_SESSION', site: 's1' }, 'gemini-3.5-flash', 0.02);
    row('l_3', a.client.id, T + 2000, { module: 'SOCIAL_CONTENT', site: 's1' }, 'claude-opus-5-5', 0.30);
    row('l_x', other.client.id, T, { module: 'IMAGING_SESSION' }, 'gemini-3.5-flash', 5);
    const get = (q: string) => app.inject({ method: 'GET', url: `/api/svc/v1/usage${q}`, headers: { authorization: `Bearer ${a.key}` } });
    const r = await get('?groupBy=module,model');
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json();
    expect(body.llm.totalUsd).toBe(0.33);
    expect(body.llm.calls).toBe(3);
    expect(body.llm.groups).toHaveLength(2);
    expect(body.llm.groups).toEqual(expect.arrayContaining([
      { tags: { module: 'IMAGING_SESSION' }, model: 'gemini-3.5-flash', calls: 2, inputTokens: 20, outputTokens: 10, costUsd: 0.03, webSearches: 0 },
      { tags: { module: 'SOCIAL_CONTENT' }, model: 'claude-opus-5-5', calls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.3, webSearches: 0 },
    ]));
    expect(body.totalUsd).toBe(0);
    expect(body.byJob).toEqual([]);
    // from/to exclude the third; from == to is accepted.
    const iso = (ms: number) => encodeURIComponent(new Date(ms).toISOString());
    const narrow = (await get(`?groupBy=module,model&from=${iso(T)}&to=${iso(T + 1000)}`)).json();
    expect(narrow.llm.groups).toHaveLength(1);
    expect(narrow.llm.totalUsd).toBe(0.03);
    const same = await get(`?groupBy=module&from=${iso(T)}&to=${iso(T)}`);
    expect(same.statusCode).toBe(200);
    expect(same.json().llm.calls).toBe(1);
    // No groupBy: one group of everything. Bad keys are refused.
    expect((await get('')).json().llm.groups).toEqual([{ tags: {}, calls: 3, inputTokens: 30, outputTokens: 15, costUsd: 0.33, webSearches: 0 }]);
    expect((await get('?groupBy=bad%20key')).statusCode).toBe(400);
    expect((await get('?groupBy=Module')).statusCode).toBe(400);
    expect((await get("?groupBy=a'b")).statusCode).toBe(400);
    expect((await get('?groupBy=module,')).statusCode).toBe(400);
    // A call without the grouped tag is its own group, tag absent.
    row('l_4', a.client.id, T + 3000, { module: 'M' }, 'gemini-3.5-flash', 0.1);
    const bySite = (await get('?groupBy=site')).json().llm.groups;
    expect(bySite).toEqual(expect.arrayContaining([{ tags: {}, calls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.1, webSearches: 0 }]));
  });

  it('counts only ok calls; a cancelled call adds its cost, an error call is no call', async () => {
    const { ws, a } = await setup();
    const calls = new LlmCalls(p.db);
    const T = Date.parse('2026-12-01T00:00:00Z');
    const row = (id: string, status: string, cost: number) => calls.add({
      id, clientId: a.client.id, workspaceId: ws, provider: 'gemini', model: 'gemini-3.5-flash', inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, costUsd: cost, tags: {}, status, durationMs: 1, at: T, webSearches: 0,
    });
    row('l_1', 'ok', 0.1); row('l_2', 'ok-unpriced-fallback', 0.1); row('l_3', 'ok-no-usage', 0); row('l_4', 'cancelled', 0.2); row('l_5', 'rate-limited', 0);
    const body = (await app.inject({ method: 'GET', url: '/api/svc/v1/usage', headers: { authorization: `Bearer ${a.key}` } })).json();
    expect(body.llm).toEqual({ totalUsd: 0.4, calls: 3, groups: [{ tags: {}, calls: 3, inputTokens: 30, outputTokens: 15, costUsd: 0.4, webSearches: 0 }] });
  });
});

describe('openapi', () => {
  it('lists /llm without Idempotency-Key', async () => {
    const { a } = await setup();
    const doc = (await app.inject({ method: 'GET', url: '/api/svc/v1/openapi.json', headers: { authorization: `Bearer ${a.key}` } })).json();
    const op = doc.paths['/llm'].post;
    expect(op.parameters ?? []).toEqual([]);
    expect(JSON.stringify(op)).toContain('model-not-priced');
    expect(op.requestBody).toBeTruthy();
  });
});
