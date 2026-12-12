// @vitest-environment node
/**
 * Server phase 2, Task 4: Whisper on the server. The core opt-ins (`whisperModelsDir`, `serverOnlyTranscription`) and the
 * platform's `/api/admin/whisper` routes. Fake downloads only: nothing is ever fetched, no real Whisper runs.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { PlatformActor, WhisperFound } from '@motion-studio/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppConfigStore } from '../src/app-config.ts';
import { Git } from '../src/git.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { buildServer } from '../src/server/app.ts';
import { MemoryVault } from '../src/secrets/vault.ts';
import { WHISPER_MODELS, type WhisperModelManifest } from '../src/transcription/models.ts';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { testDownloads } from './helpers/downloads.ts';

const PW = 'correct horse battery';
const MODEL = randomBytes(64);
const MANIFEST: WhisperModelManifest = {
  ...WHISPER_MODELS,
  small: { file: 'ggml-small.bin', sizeBytes: MODEL.length, sha256: createHash('sha256').update(MODEL).digest('hex'), url: 'https://huggingface.co/fake/small.bin' },
};
const FOUND: WhisperFound = { engine: 'whisper.cpp', program: '/usr/local/bin/whisper-cli', version: '1.7.2', model: '', gpu: null, source: 'detected' };

let dir: string;
let apps: FastifyInstance[];
let p: PlatformDb | null;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ms-platform-tr-')); apps = []; p = null; });
afterEach(async () => { for (const a of apps) await a.close(); p?.close(); rmSync(dir, { recursive: true, force: true }); });

let actorRole: PlatformActor['role'] = 'admin';
const fakeRunner = new ClaudeCodeRunner([process.execPath, '-e', ''], { killGraceMs: 50 });

/** A core behind a fake front (the actor's role is `actorRole`), its own config folder, the shared models folder `<dir>`. */
async function core(name: string, opts: { serverOnly?: boolean; models?: boolean } = {}) {
  const config = join(dir, name, 'config');
  const app = await buildServer({ requireSandbox: false, downloads: testDownloads(),
    sandbox: async () => ({ available: false, reason: 'test' }), appConfig: new AppConfigStore(config), configDir: config,
    git: new Git(), doctor: async () => [], runner: fakeRunner, vault: new MemoryVault(), mcpCommand: null, chromeInstaller: null, uiOrigins: () => [],
    whisperDetect: async () => [], whisperModels: MANIFEST,
    ...(opts.models === false ? {} : { whisperModelsDir: dir }),
    ...(opts.serverOnly ? { serverOnlyTranscription: true } : {}),
    trustedFront: { publicApiBase: '/api', actor: () => ({ userId: 'u1', label: 'Ada', role: actorRole }), authorize: () => undefined },
  });
  apps.push(app);
  return app;
}

/** The platform with the whisper seams: a fake detect and a fake download (a gate lets a test hold the download). */
async function platform(o: { detect?: () => Promise<WhisperFound[]>; gate?: Promise<void>; bytes?: Buffer } = {}) {
  const fetchCalls: string[] = [];
  const key = randomBytes(32);
  const app = await buildPlatformApp({
    dataDir: dir, secretKey: key, insecureCookies: true,
    whisper: {
      detect: o.detect ?? (async () => [FOUND]), manifest: MANIFEST, redirectHosts: ['huggingface.co'],
      fetch: (async (url: string) => {
        fetchCalls.push(url);
        if (o.gate) await o.gate;
        return new Response(new Uint8Array(o.bytes ?? MODEL), { status: 200, headers: { 'content-length': String((o.bytes ?? MODEL).length) } });
      }) as unknown as typeof fetch,
    },
  });
  apps.push(app);
  p = openPlatformDb(dir);
  const acc = new Accounts(p, key);
  const mk = async (email: string, isAdmin: boolean) => {
    const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
    await acc.acceptInvite(token, { name: email, password: PW });
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: '10.0.0.7' });
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    return (method: 'GET' | 'POST' | 'DELETE', url: string) => app.inject({ method, url, headers: { cookie } });
  };
  return { app, fetchCalls, admin: await mk('root@x.test', true), plain: await mk('plain@x.test', false) };
}
const auditActions = (): string[] => p!.db.prepare('SELECT action FROM audit_log ORDER BY id').all().map((r) => (r as { action: string }).action);

describe('serverOnlyTranscription', () => {
  it('workspace admin can change method/model, gets 403 on custom', async () => {
    actorRole = 'admin';
    const app = await core('a', { serverOnly: true });
    const ok = await app.inject({ method: 'PUT', url: '/api/transcription', payload: { method: 'whisper', model: 'large-v3-turbo' } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().settings).toMatchObject({ method: 'whisper', model: 'large-v3-turbo' });
    const custom = { program: '/opt/evil/whisper', engine: 'whisper.cpp' };
    const refused = await app.inject({ method: 'PUT', url: '/api/transcription', payload: { custom } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().code).toBe('role');
    const mixed = await app.inject({ method: 'PUT', url: '/api/transcription', payload: { method: 'ask', custom } });
    expect(mixed.statusCode).toBe(403);
    expect((await app.inject({ url: '/api/transcription' })).json().settings).toMatchObject({ method: 'whisper', custom: null });
  });

  it('sending the current custom value (or null while none) is not a change', async () => {
    actorRole = 'admin';
    const app = await core('b', { serverOnly: true });
    expect((await app.inject({ method: 'PUT', url: '/api/transcription', payload: { custom: null, method: 'never' } })).statusCode).toBe(200);
    actorRole = 'server-admin';
    // The program is checked before it is saved: a fake absolute path is rejected by the probe, so seed the config directly.
    await new AppConfigStore(join(dir, 'b', 'config')).setTranscription({ custom: { engine: 'whisper.cpp', program: '/opt/w/whisper-cli' } });
    actorRole = 'admin';
    const same = await app.inject({ method: 'PUT', url: '/api/transcription', payload: { model: 'large-v3-turbo', custom: { program: '/opt/w/whisper-cli', engine: 'whisper.cpp' } } });
    expect(same.statusCode, same.body).toBe(200);
    const removed = await app.inject({ method: 'PUT', url: '/api/transcription', payload: { custom: null } });
    expect(removed.statusCode).toBe(403);
  });

  it('a server admin may change custom (the program is still checked first)', async () => {
    actorRole = 'server-admin';
    const app = await core('c', { serverOnly: true });
    const res = await app.inject({ method: 'PUT', url: '/api/transcription', payload: { custom: { program: '/nonexistent/whisper-cli', engine: 'whisper.cpp' } } });
    expect(res.statusCode).not.toBe(403);
  });

  it('absent, a workspace admin may still change custom (single-user behaviour)', async () => {
    actorRole = 'admin';
    const app = await core('d');
    const res = await app.inject({ method: 'PUT', url: '/api/transcription', payload: { custom: { program: '/nonexistent/whisper-cli', engine: 'whisper.cpp' } } });
    expect(res.statusCode).not.toBe(403);
  });
});

describe('/api/admin/whisper', () => {
  it('admin whisper status lists the PATH program (fake detect)', async () => {
    const { admin, plain } = await platform();
    const res = await admin('GET', '/api/admin/whisper');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      program: { path: FOUND.program, version: '1.7.2' }, install: null,
      models: [{ id: 'small', sizeBytes: MODEL.length, installed: false }, { id: 'large-v3-turbo', sizeBytes: WHISPER_MODELS['large-v3-turbo'].sizeBytes, installed: false }],
    });
    expect((await plain('GET', '/api/admin/whisper')).statusCode).toBe(403);
    expect((await plain('POST', '/api/admin/whisper/models/small')).statusCode).toBe(403);
    expect((await plain('DELETE', '/api/admin/whisper/models/small')).statusCode).toBe(403);
  });

  it('no program on the PATH answers program: null', async () => {
    const { admin } = await platform({ detect: async () => [] });
    expect((await admin('GET', '/api/admin/whisper')).json().program).toBeNull();
  });

  it('install route with a fake download writes into <dataDir>/whisper and audits', async () => {
    const { admin, fetchCalls } = await platform();
    const res = await admin('POST', '/api/admin/whisper/models/small');
    expect(res.statusCode, res.body).toBe(202);
    await vi.waitFor(async () => { expect((await admin('GET', '/api/admin/whisper')).json().models[0].installed).toBe(true); });
    expect(await readFile(join(dir, 'whisper', 'ggml-small.bin'))).toEqual(MODEL);
    expect(fetchCalls).toEqual(['https://huggingface.co/fake/small.bin']);
    expect((await readdir(join(dir, 'whisper'))).filter((f) => f.startsWith('.download'))).toEqual([]);
    await vi.waitFor(() => expect(auditActions()).toContain('whisper.model_installed'));
    expect((await admin('GET', '/api/admin/whisper')).json().install).toMatchObject({ model: 'small', state: 'done' });

    expect((await admin('DELETE', '/api/admin/whisper/models/small')).statusCode).toBe(200);
    expect((await admin('GET', '/api/admin/whisper')).json().models[0].installed).toBe(false);
    expect(auditActions()).toContain('whisper.model_removed');
  });

  it('shows progress while installing, refuses a second install of the same model, and a failed download is reported', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const { admin } = await platform({ gate });
    expect((await admin('POST', '/api/admin/whisper/models/small')).statusCode).toBe(202);
    const during = (await admin('GET', '/api/admin/whisper')).json();
    expect(during.install).toMatchObject({ model: 'small', state: 'running' });
    const again = await admin('POST', '/api/admin/whisper/models/small');
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe('install-running');
    expect((await admin('DELETE', '/api/admin/whisper/models/small')).statusCode).toBe(409);
    open();
    await vi.waitFor(async () => { expect((await admin('GET', '/api/admin/whisper')).json().install.state).toBe('done'); });

    const bad = await platform({ bytes: randomBytes(MODEL.length) });
    expect((await bad.admin('POST', '/api/admin/whisper/models/large-v3-turbo')).statusCode).toBe(202);
    await vi.waitFor(async () => { expect((await bad.admin('GET', '/api/admin/whisper')).json().install.state).toBe('failed'); });
  });

  it('an unknown model is 404', async () => {
    const { admin } = await platform();
    expect((await admin('POST', '/api/admin/whisper/models/huge')).statusCode).toBe(404);
    expect((await admin('DELETE', '/api/admin/whisper/models/huge')).statusCode).toBe(404);
  });

  it('models installed by the admin are visible to every workspace\'s transcription status', async () => {
    const { admin } = await platform();
    expect((await admin('POST', '/api/admin/whisper/models/small')).statusCode).toBe(202);
    await vi.waitFor(async () => { expect((await admin('GET', '/api/admin/whisper')).json().models[0].installed).toBe(true); });
    actorRole = 'member';
    for (const name of ['ws1', 'ws2']) {
      const app = await core(name, { serverOnly: true });
      const st = (await app.inject({ url: '/api/transcription' })).json();
      expect(st.models.find((m: { id: string }) => m.id === 'small')).toMatchObject({ installed: true });
      expect(st.models.find((m: { id: string }) => m.id === 'large-v3-turbo')).toMatchObject({ installed: false });
    }
    await mkdir(join(dir, 'x'), { recursive: true });
  });
});
