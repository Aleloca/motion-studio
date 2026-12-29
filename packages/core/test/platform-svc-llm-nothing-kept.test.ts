// @vitest-environment node
/**
 * Service API `/llm`, delivery 1, Task 9 (design §6): nothing of a call's content is kept. A success, a schema mismatch
 * twice, a provider refusal and an unexpected error each carry distinct markers in the system text, the messages, the
 * picture bytes, the downloaded url and the model's answer; afterwards no marker is in the captured output nor in any byte
 * under the data dir (the SQLite file and its WAL included, after VACUUM).
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { Budgets } from '../src/platform/budgets.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { ServiceClients } from '../src/platform/svc/clients.ts';
import { WorkspaceVault } from '../src/platform/workspace-vault.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { ProviderError } from '../src/providers/http.ts';
import type { LlmModule, LlmRequest, LlmResult } from '../src/providers/llm/types.ts';
import type { Transport } from '../src/providers/safe-fetch.ts';

const MARKERS = ['MARKER-S', 'MARKER-M', 'MARKER-P', 'MARKER-U', 'MARKER-A', 'MARKER-E', 'MARKER-X'] as const;
const PIC_URL = 'https://example.test/MARKER-U.png';
const PNG_HEAD = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const PICTURE = Buffer.concat([PNG_HEAD, Buffer.from('MARKER-P')]);
const DOWNLOADED = Buffer.concat([PNG_HEAD, Buffer.from('MARKER-U')]);
const SCHEMA = { type: 'object', required: ['b'], properties: { b: { type: 'integer' } } };

let dir: string;
let p: PlatformDb | undefined;
let app: FastifyInstance | undefined;
let out: string[];

const lookup = async () => [{ address: '93.184.216.34', family: 4 as const }];
const transport: Transport = async (url, _init, resolve) => {
  await resolve(url.hostname);
  if (url.href !== PIC_URL) return new Response('no', { status: 404 });
  return new Response(new Uint8Array(DOWNLOADED), { status: 200, headers: { 'content-type': 'image/png' } });
};

type Answer = Partial<LlmResult> | Error;
const seen: LlmRequest[] = [];
const queue: Answer[] = [];
const gem: LlmModule = {
  async call(req) {
    seen.push(req);
    const a = queue.shift() ?? {};
    if (a instanceof Error) throw a;
    return {
      text: 'Hi MARKER-A', stopReason: 'end', providerStopReason: 'STOP', model: req.model,
      usage: { inputTokens: 1000, outputTokens: 200, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }, ...a,
    };
  },
};

/** Every file under `root`, recursively, as one latin1 string (markers are ASCII). */
function bytesUnder(root: string): Array<{ file: string; text: string }> {
  const files: Array<{ file: string; text: string }> = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const f = join(d, name);
      if (statSync(f).isDirectory()) walk(f);
      else files.push({ file: f, text: readFileSync(f).toString('latin1') });
    }
  };
  walk(root);
  return files;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-svc-llm-kept-'));
  out = [];
  seen.length = 0;
  queue.length = 0;
  const capture = (...args: unknown[]) => { out.push(args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 8 }))).join(' ')); };
  vi.spyOn(console, 'error').mockImplementation(capture);
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'warn').mockImplementation(capture);
  vi.spyOn(console, 'info').mockImplementation(capture);
  const write = (chunk: unknown) => { out.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('latin1')); return true; };
  vi.spyOn(process.stderr, 'write').mockImplementation(write as never);
  vi.spyOn(process.stdout, 'write').mockImplementation(write as never);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  p?.close();
  app = undefined;
  p = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe('/llm keeps nothing', () => {
  it('keeps no prompt, attachment or answer anywhere', async () => {
    const key = randomBytes(32);
    const now = () => Date.now();
    p = openPlatformDb(dir);
    const budgets = new Budgets(p, new AuditLog(p, now), now);
    const svcLines: string[] = [];
    const appErrors: string[] = [];
    app = await buildPlatformApp({
      dataDir: dir, secretKey: key, insecureCookies: true, now, budgets,
      // The app's own error sink and the façade's sanitized one: both captured, with the whole error (message, cause, stack).
      logError: (e) => { appErrors.push(inspect(e, { depth: 8 })); }, svcLog: (l) => { svcLines.push(l); },
      llm: { modules: { gemini: gem, anthropic: gem }, download: { transport, lookup }, limits: {} },
    });
    const acc = new Accounts(p, key);
    const { token } = acc.createInvite({ email: 'kept@x.test', isAdmin: true, createdBy: null });
    const user = (await acc.acceptInvite(token, { name: 'N', password: 'correct horse battery' })).user;
    const ws = new Workspaces(p, dir).create('A', user.id).id;
    await new WorkspaceVault(p, key, ws).set('gemini', 'gemini-secret-key-123');
    const client = new ServiceClients(p.db, key, now).create(ws, 'Trion', user.id, null);
    const call = (extra: Record<string, unknown> = {}) => app!.inject({
      method: 'POST', url: '/api/svc/v1/llm', headers: { authorization: `Bearer ${client.key}` },
      payload: {
        provider: 'gemini', model: 'gemini-3.5-flash', system: 'Be brief MARKER-S',
        messages: [{ role: 'user', content: [
          { type: 'text', text: 'Look MARKER-M' },
          { type: 'image', data: PICTURE.toString('base64'), mediaType: 'image/png' },
          { type: 'image', url: PIC_URL },
        ] }],
        tags: { module: 'triage' }, ...extra,
      },
    });

    // 1. A success.
    const ok = await call();
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().text).toBe('Hi MARKER-A');
    // The markers did reach the provider: the test would prove nothing otherwise.
    const sent = seen[0]!;
    expect(sent.system).toContain('MARKER-S');
    expect(sent.messages[0]!.parts).toEqual([
      { type: 'text', text: 'Look MARKER-M' },
      { type: 'image', bytes: PICTURE, mediaType: 'image/png' },
      { type: 'image', bytes: DOWNLOADED, mediaType: 'image/png' },
    ]);

    // 2. A schema mismatch twice: 502.
    queue.push({ text: '{"a":"MARKER-A"}' }, { text: '{"a":"MARKER-A again"}' });
    const mismatch = await call({ schema: SCHEMA });
    expect(mismatch.statusCode, mismatch.body).toBe(502);
    expect(mismatch.json().error).toMatchObject({ code: 'provider-error', schemaErrors: [{ path: '', rule: 'required' }] });
    expect(mismatch.body).not.toContain('MARKER-A');

    // 3. A provider refusal whose message quotes the request: the answer to the client may echo it, the log may not.
    queue.push(new ProviderError(502, 'Gemini answered 400: bad part "Look MARKER-E"', 400));
    const refused = await call();
    expect(refused.statusCode, refused.body).toBe(502);
    expect(refused.json().error).toMatchObject({ code: 'provider-error', providerStatus: 400 });

    // 4. An unexpected error: 500, sanitized in the log.
    queue.push(new Error('MARKER-X'));
    const crashed = await call();
    expect(crashed.statusCode, crashed.body).toBe(500);
    expect(crashed.body).not.toContain('MARKER-X');
    // The façade's sink did get the error (so the capture is live), and only its class and frames.
    expect(svcLines.join('\n')).toMatch(/^svc error: Error/m);

    expect(seen).toHaveLength(5);
    const db = p.db.prepare('SELECT status FROM svc_llm_calls ORDER BY at, id').all() as Array<{ status: string }>;
    expect(db.map((r) => r.status).sort()).toEqual(['internal', 'ok', 'provider-error', 'provider-error'].sort());

    // No marker in anything written to the output or the logs.
    const logged = [...out, ...svcLines, ...appErrors].join('\n');
    for (const m of MARKERS) expect(logged, `${m} in the output`).not.toContain(m);
    // The pictures' base64 forms (the sent one and the downloaded one), in the output and in every file below.
    const b64s = [PICTURE, DOWNLOADED].map((b) => b.toString('base64'));
    for (const b of b64s) expect(logged, 'a picture in base64 in the output').not.toContain(b);

    // No marker in any byte under the data dir: the database (and its WAL) after VACUUM, and every other file.
    p.db.exec('VACUUM');
    const check = () => {
      const files = bytesUnder(dir);
      expect(files.some((f) => f.file.endsWith('.db') || f.file.endsWith('.sqlite'))).toBe(true);
      for (const { file, text } of files) for (const m of MARKERS) expect(text.includes(m), `${m} in ${file}`).toBe(false);
      for (const { file, text } of files) for (const b of b64s) expect(text.includes(b), `a picture in base64 in ${file}`).toBe(false);
    };
    check();
    await app.close();
    app = undefined;
    p.close();
    p = undefined;
    check();
  });
});
