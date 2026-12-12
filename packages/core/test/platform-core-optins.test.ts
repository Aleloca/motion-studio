// @vitest-environment node
/**
 * Core opt-ins for running behind the platform (server phase 1, Task 6): `trustedFront` skips the loopback and UI-token
 * checks (the platform authenticated the request) and makes every client-facing `/api/…` URL start with `publicApiBase`.
 * Without it the core behaves as it always did.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { writeFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FormatPreset, JobSummary } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { AppConfigStore } from '../src/app-config.ts';
import { Git } from '../src/git.ts';
import { fetchTransport } from '../src/providers/safe-fetch.ts';
import { MemoryVault } from '../src/secrets/vault.ts';
import { frameTime, type RenderFramesOptions, type RenderFramesResult } from '../src/render/frames.ts';
import type { RenderCompositionOptions, RenderEngine, RenderResult } from '../src/render/renderer.ts';
import { buildServer } from '../src/server/app.ts';
import { apiUrl } from '../src/server/api-base.ts';
import { testDownloads } from './helpers/downloads.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const TOKEN = 'ab'.repeat(32);
const H = { 'x-motion-studio-ui': TOKEN };
const BASE = '/api/w/0b6f1c1e-6f0a-4a43-9d1a-3f6a7d9b2c11';
const PRESETS: FormatPreset[] = [{ id: 'test-wide', channel: 'Test', name: 'Wide', width: 320, height: 180, kind: 'video', extensions: ['mp4'], targetBitrateKbps: 800 }];
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
const actor = () => ({ userId: 'u1', label: 'Ada', role: 'admin' as const });

function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1'); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20);
  return b;
}
const engine = {
  info: async () => ({ kind: 'injected' }),
  provider: async () => { throw new Error('not used'); },
  frames: async (o: Omit<RenderFramesOptions, 'provider'>): Promise<RenderFramesResult> => {
    const c = o.composition;
    const height = Math.round((o.width * c.height) / c.width);
    return { frames: o.times.map((t) => ({ t: frameTime(c, t), data: png(o.width, height), width: o.width, height })), errors: [] };
  },
  render: async (o: Omit<RenderCompositionOptions, 'provider'>): Promise<RenderResult> => {
    const temp = join(dirname(o.out), `.${basename(o.out)}.${randomBytes(4).toString('hex')}.tmp`);
    await writeFile(temp, 'x'); await rename(temp, o.out);
    return { file: o.out, sha256: createHash('sha256').update('x').digest('hex'), width: 1, height: 1, durationSec: 1, frames: 1, encoder: 'libx264', audio: false, warnings: [] };
  },
} as unknown as RenderEngine;

const fakeFetch = (async (url: string) => {
  if (url.startsWith('https://api.elevenlabs.io/v2/voices')) return new Response(JSON.stringify({ voices: [{ voice_id: 'v1', name: 'Rachel', labels: {}, preview_url: 'https://files.elevenlabs.io/p.mp3' }] }), { status: 200 });
  if (url.startsWith('https://fonts.google.com/metadata/fonts')) return new Response(`)]}'\n${JSON.stringify({ familyMetadataList: [{ family: 'Manrope', category: 'Sans Serif', fonts: { 400: {}, 700: {} }, popularity: 1 }] })}`, { status: 200 });
  return new Response('no', { status: 404 });
}) as unknown as typeof fetch;

let base: string;
let app: FastifyInstance;
beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'ms-test-optins-')); });
afterEach(async () => { await app?.close(); rmSync(base, { recursive: true, force: true }); });

async function boot(trusted: boolean | 'without-authorize') {
  const vault = new MemoryVault();
  await vault.set('elevenlabs', 'xi-secret-key-0123456789');
  app = await buildServer({ downloads: testDownloads(join(base, 'downloads')),
    uiToken: TOKEN, sandbox: async () => ({ available: false, reason: 'test' }), appConfig: new AppConfigStore(join(base, 'config')), configDir: join(base, 'config'),
    git: new Git(), doctor: async () => [], runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), vault, render: engine,
    mcpCommand: [process.execPath, '-e', ''], chromeInstaller: null,
    voicesHttp: { fetch: fakeFetch, transport: fetchTransport(fakeFetch), lookup: async () => [{ address: '1.2.3.4', family: 4 }] },
    fontsHttp: { fetch: fakeFetch, transport: fetchTransport(fakeFetch), lookup: async () => [{ address: '142.250.180.3', family: 4 }] },
    ...(trusted === true ? { trustedFront: { publicApiBase: BASE, actor, authorize: () => undefined } } : {}),
    // A front that forgot its policy check (only possible past the type): the core must fail closed.
    ...(trusted === 'without-authorize' ? { trustedFront: { publicApiBase: BASE, actor } as unknown as NonNullable<Parameters<typeof buildServer>[0]['trustedFront']> } : {}),
  });
  const h = trusted ? {} : H;
  await app.inject({ method: 'PUT', url: '/api/workspace', headers: h, payload: { path: join(base, 'ws') } });
  await app.inject({ method: 'POST', url: '/api/projects', headers: h, payload: { name: 'Acme' } });
  await app.inject({ method: 'PUT', url: '/api/formats', headers: h, payload: { presets: PRESETS } });
  return h;
}

describe('trustedFront', () => {
  it('without trustedFront a non-loopback Host is still refused', async () => {
    await boot(false);
    expect((await app.inject({ url: '/api/projects', headers: { ...H, host: 'studio.example.com' } })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/projects', headers: { ...H, origin: 'https://evil.example' } })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/projects' })).statusCode).toBe(401);
  });
  it('with trustedFront a non-loopback Host and no UI token are accepted', async () => {
    await boot(true);
    const r = await app.inject({ url: '/api/projects', headers: { host: 'studio.example.com', origin: 'https://studio.example.com' } });
    expect(r.statusCode, r.body).toBe(200);
  });
  it('a trustedFront without authorize fails closed: every request answers 403', async () => {
    await boot('without-authorize');
    for (const url of ['/api/projects', '/api/health', '/api/no-such-route']) {
      const r = await app.inject({ url, headers: { host: 'studio.example.com' } });
      expect(r.statusCode, url).toBe(403);
      expect(r.json().code).toBe('route-unclassified');
    }
  });
  it('apiUrl joins a base and a path', () => {
    expect(apiUrl('/api', '/x/y')).toBe('/api/x/y');
    expect(apiUrl(`${BASE}/`, '/x')).toBe(`${BASE}/x`);
  });
});

describe('agentSecurityServerAdminOnly', () => {
  it('absent, a trusted front\'s workspace admin may change the sandbox settings as before', async () => {
    const h = await boot(true);
    const res = await app.inject({ method: 'PUT', url: '/api/settings', headers: h, payload: { sandboxMode: 'off', autoApproveSandboxed: false } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ sandboxMode: 'off', autoApproveSandboxed: false });
  });
});

describe('publicApiBase', () => {
  it('the voice and font preview URLs carry the base, and still verify once the platform maps them back to /api', async () => {
    const h = await boot(true);
    const voice = (await app.inject({ url: '/api/voices?provider=elevenlabs', headers: h })).json().voices[0].previewUrl as string;
    expect(voice).toMatch(new RegExp(`^${BASE}/voices/preview/elevenlabs/v1\\?s=\\d+\\.`));
    const font = (await app.inject({ url: '/api/fonts/google?q=man', headers: h })).json().families[0].previewUrl as string;
    expect(font).toMatch(new RegExp(`^${BASE}/fonts/google/preview/400/Manrope\\?s=\\d+\\.`));
    // The signature covers the /api path the core serves (the fake upstream has no font, so not 200: just not the 403 of a bad signature).
    expect((await app.inject({ url: font.replace(BASE, '/api'), headers: h })).statusCode).not.toBe(403);
    expect((await app.inject({ url: font.replace(BASE, '/api').replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')), headers: h })).statusCode).toBe(403);
    expect((await app.inject({ url: voice.replace(BASE, '/api'), headers: h })).statusCode).not.toBe(403);
  });
  it('the default base stays /api', async () => {
    const h = await boot(false);
    const font = (await app.inject({ url: '/api/fonts/google?q=man', headers: h })).json().families[0].previewUrl as string;
    expect(font).toMatch(/^\/api\/fonts\/google\/preview\/400\/Manrope\?s=\d+\./);
  });
  it('the storyboard and pin-frame URLs in the creative responses start with the base', async () => {
    const h = await boot(true);
    process.env.FAKE_CLAUDE_SCENARIO = 'composition';
    try {
      const c = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', headers: h, payload: {
        title: 'Launch', generate: true, brief: { goal: 'g', message: '', formats: ['test-wide'], durationSec: 4, assets: [], notes: '' },
      } });
      expect(c.statusCode, c.body).toBe(201);
      const slug = c.json().slug as string;
      const jobId = (c.json().job as JobSummary).id;
      for (let i = 0; i < 3000; i++) {
        const j = ((await app.inject({ url: '/api/jobs', headers: h })).json() as JobSummary[]).find((x) => x.id === jobId);
        if (j && j.state !== 'queued' && j.state !== 'running') { expect(j.state, j.error).toBe('succeeded'); break; }
        await new Promise((r) => setTimeout(r, 20));
      }
      // The storyboard is made after the turn, in the preview lane: ask until it is there.
      let sb = await app.inject({ url: `/api/projects/acme/creatives/${slug}/versions/1/storyboards/test-wide`, headers: h });
      for (let i = 0; i < 1500 && sb.statusCode !== 200; i++) { await new Promise((r) => setTimeout(r, 20)); sb = await app.inject({ url: `/api/projects/acme/creatives/${slug}/versions/1/storyboards/test-wide`, headers: h }); }
      expect(sb.statusCode, sb.body).toBe(200);
      const frames = sb.json().frames as Array<{ url: string }>;
      expect(frames[0]!.url).toMatch(new RegExp(`^${BASE}/projects/acme/creatives/${slug}/storyboard-files/1/test-wide/[0-9a-f]+/f-0\\.jpg\\?s=`));
      expect((await app.inject({ url: frames[0]!.url.replace(BASE, '/api') })).statusCode).toBe(200);

      const dir = join(base, 'ws', 'acme', '.studio', 'cache', 'pin-frames', slug, 'v1');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, '1-1.jpg'), JPEG);
      const pf = await app.inject({ url: `/api/projects/acme/creatives/${slug}/pin-frames/1`, headers: h });
      expect(pf.statusCode, pf.body).toBe(200);
      const url = pf.json().frames[0].url as string;
      expect(url).toMatch(new RegExp(`^${BASE}/projects/acme/creatives/${slug}/pin-frame-files/1/1-1\\.jpg\\?s=\\d+\\.`));
      expect((await app.inject({ url: url.replace(BASE, '/api') })).statusCode).toBe(200);
    } finally { delete process.env.FAKE_CLAUDE_SCENARIO; }
  });
});
