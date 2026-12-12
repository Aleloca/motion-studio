// @vitest-environment node
/**
 * Output contract v2 (Task 5b) end to end with the fake agent and a fake render engine: a turn delivers compositions
 * (validated, hashed, manifest v2, storyboards), the fix loop on composition problems, the advisory layer checks, phase 9
 * history, carry-over, followers and added formats on composition folders, the agent's `validate_composition` and
 * `preview_frames` (images, rate limit), the live preview session route, the export that renders a missing ★ first, and
 * `starFileMissing` versus `notRendered`. The real frames in Chrome are in previews.chrome.test.ts.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderState, type ApprovalRequest, type CreativeDetail, type FormatPreset, type JobSummary, type ManifestV2, type ServerMessage, type VersionEntry } from '@motion-studio/shared';
import WebSocket from 'ws';
import { AppConfigStore } from '../src/app-config.ts';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { AgentBridge } from '../src/bridge/bridge.ts';
import { CompositionFolderError, folderProblem, readCompositionFolder } from '../src/compositions/composition-files.ts';
import { checkComposition, checkTargets, writeNormalized } from '../src/creatives/composition-contract.ts';
import { acceptedDurationsOf } from '../src/creatives/composition-turn.ts';
import { UrlSigner } from '../src/server/signed-urls.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { storyboardDir, storyboardPlan, sweepStoryboardTemps } from '../src/creatives/previews.ts';
import { noteCoreTemp } from '../src/core-temps.ts';
import { Git } from '../src/git.ts';
import { compositionSchemaFile, CONTEXT_MD } from '../src/project-template.ts';
import { frameTime, type RenderFramesOptions, type RenderFramesResult } from '../src/render/frames.ts';
import { PreviewLane, PreviewLaneBusyError } from '../src/render/preview-lane.ts';
import { RenderError } from '../src/render/errors.ts';
import type { RenderCompositionOptions, RenderEngine, RenderResult } from '../src/render/renderer.ts';
import { buildTestCore, type TestCoreDeps } from './helpers/core-app.ts';
import { KeyCheckCache } from '../src/providers/key-check.ts';
import { MemoryVault } from '../src/secrets/vault.ts';
import { testDownloads } from './helpers/downloads.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const TOKEN = 'ef'.repeat(32);
const H = { 'x-motion-studio-ui': TOKEN };
const UI_ORIGIN = 'http://127.0.0.1:5999';
const PRESETS: FormatPreset[] = [
  { id: 'test-wide', channel: 'Test', name: 'Wide', width: 320, height: 180, kind: 'video', extensions: ['mp4'], targetBitrateKbps: 800 },
  { id: 'test-wide-b', channel: 'Test', name: 'Wide B', width: 320, height: 180, kind: 'video', extensions: ['mp4'], targetBitrateKbps: 800 },
  { id: 'test-wide-c', channel: 'Test', name: 'Wide C', width: 320, height: 180, kind: 'video', extensions: ['mp4'], targetBitrateKbps: 800 },
  { id: 'test-tall', channel: 'Test', name: 'Tall', width: 180, height: 320, kind: 'video', extensions: ['mp4'] },
  { id: 'test-still', channel: 'Test', name: 'Still', width: 320, height: 180, kind: 'image', extensions: ['png', 'jpg'] },
  // A size limit no render meets (I2: a render with problems).
  { id: 'test-tiny', channel: 'Test', name: 'Tiny', width: 200, height: 200, kind: 'video', extensions: ['mp4'], maxFileMB: 0.00001 },
  { id: 'test-logo', channel: 'Test', name: 'Logo', width: 256, height: 256, kind: 'image', extensions: ['png'], identity: 'logo' },
];

/** A minimal PNG header (what `imageSize` reads): enough for a fake frame. */
function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

interface Fake {
  engine: RenderEngine;
  renders: RenderCompositionOptions[];
  frames: Array<Omit<RenderFramesOptions, 'provider'>>;
  fail: Record<string, string>;
  kind: 'injected' | null;
  /** When set, renders wait for it. */
  gate: Promise<void> | null;
  /** Report 41 (review): called as frames are drawn. */
  onFrames: (() => void) | null;
}
function fakeEngine(): Fake {
  const f: Fake = { renders: [], frames: [], fail: {}, kind: 'injected', gate: null, onFrames: null, engine: null as unknown as RenderEngine };
  f.engine = {
    info: async () => ({ kind: f.kind }),
    provider: async () => { throw new Error('not used'); },
    frames: async (o: Omit<RenderFramesOptions, 'provider'>): Promise<RenderFramesResult> => {
      f.frames.push(o);
      f.onFrames?.();
      const c = o.composition;
      const height = Math.round((o.width * c.height) / c.width);
      return { frames: o.times.map((t) => ({ t: frameTime(c, t), data: png(o.width, height), width: o.width, height })), errors: [] };
    },
    render: async (o: Omit<RenderCompositionOptions, 'provider'>): Promise<RenderResult> => {
      f.renders.push(o as RenderCompositionOptions);
      if (f.gate) await f.gate;
      if (f.fail[o.format.id]) throw new RenderError('ffmpegFailed', f.fail[o.format.id]!);
      const still = !(o.composition.duration > 0);
      const temp = join(dirname(o.out), `.${basename(o.out)}.render-${randomBytes(6).toString('hex')}.tmp`);
      noteCoreTemp(temp);
      const body = `render of ${o.format.id} ${randomBytes(4).toString('hex')}`;
      await writeFile(temp, body);
      await o.beforeRename?.(temp);
      await rename(temp, o.out);
      return { file: o.out, sha256: createHash('sha256').update(body).digest('hex'), width: o.composition.width, height: o.composition.height,
        durationSec: still ? null : o.composition.duration, frames: 1, encoder: still ? null : 'libx264', audio: false, warnings: [] };
    },
  } as unknown as RenderEngine;
  return f;
}

let base: string;
let app: FastifyInstance;
let fake: Fake;
let ws: string;
let promptFile: string;
let bridge: AgentBridge;

const ENV = ['FAKE_CLAUDE_VECTOR', 'FAKE_CLAUDE_VECTOR_DARK', 'FAKE_CLAUDE_NO_SCENES', 'FAKE_CLAUDE_SYMLINKS', 'FAKE_CLAUDE_SCENARIO', 'FAKE_CLAUDE_PROMPT_FILE', 'FAKE_CLAUDE_COMP_TAG', 'FAKE_CLAUDE_STRAY', 'FAKE_CLAUDE_DIRS', 'FAKE_CLAUDE_ALWAYS_INVALID', 'FAKE_CLAUDE_BRIDGE_CALLS', 'FAKE_CLAUDE_BRIDGE_LOG'];

/** The server under test; `extra` adds deps (the final-wave wiring tests). */
async function boot(extra: Partial<TestCoreDeps> = {}) {
  app = await buildTestCore({ workspace: ws, downloads: testDownloads(join(base, 'downloads')),
    sandbox: async () => ({ available: false, reason: 'test' }),
    appConfig: new AppConfigStore(join(base, 'config')), git: new Git(),
    runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
    render: fake.engine, uiOrigins: () => [UI_ORIGIN], bridge, mcpCommand: [process.execPath, '-e', ''],
    ...extra,
  });
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'ms-test-comp-turns-'));
  fake = fakeEngine();
  bridge = new AgentBridge();
  ws = join(base, 'ws');
  await boot();
  await app.inject({ method: 'POST', url: '/api/projects', headers: H, payload: { name: 'Acme' } });
  expect((await app.inject({ method: 'PUT', url: '/api/formats', headers: H, payload: { presets: PRESETS } })).statusCode).toBe(200);
  promptFile = join(base, 'prompts.jsonl');
  process.env.FAKE_CLAUDE_PROMPT_FILE = promptFile;
  process.env.FAKE_CLAUDE_SCENARIO = 'composition';
});
afterEach(async () => {
  for (const k of ENV) delete process.env[k];
  await app?.close();
  rmSync(base, { recursive: true, force: true });
});

const projectDir = () => join(ws, 'acme');
const store = () => new CreativeStore(projectDir());
const prompts = () => (existsSync(promptFile) ? readFileSync(promptFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { prompt: string }) : []);
async function waitJob(id: string): Promise<JobSummary> {
  for (let i = 0; i < 3000; i++) {
    const j = ((await app.inject({ url: '/api/jobs', headers: H })).json() as JobSummary[]).find((x) => x.id === id);
    if (j && j.state !== 'queued' && j.state !== 'running') return j;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timeout waiting for the job');
}
async function create(formats: string[], o: { links?: Record<string, string>; durationSec?: number } = {}): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', headers: H, payload: {
    title: 'Launch', generate: true, brief: { goal: 'g', message: '', formats, durationSec: o.durationSec ?? 4, assets: [], notes: '', ...(o.links ? { links: o.links } : {}) },
  } });
  expect(r.statusCode, r.body).toBe(201);
  const job = r.json().job as JobSummary;
  const done = await waitJob(job.id);
  expect(done.state, done.error).toBe('succeeded');
  return r.json().slug as string;
}
async function turn(slug: string, payload: object = {}): Promise<JobSummary> {
  const r = await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/turns`, headers: H, payload });
  expect(r.statusCode, r.body).toBe(202);
  const done = await waitJob((r.json() as JobSummary).id);
  expect(done.state, done.error).toBe('succeeded');
  return done;
}
/** Storyboards are made after the turn job, in the preview lane: wait for a file to appear. */
async function waitFile(path: string): Promise<void> {
  for (let i = 0; i < 1500 && !existsSync(path); i++) await new Promise((r) => setTimeout(r, 20));
  expect(existsSync(path), path).toBe(true);
}
const versionOf = async (slug: string, n: number): Promise<VersionEntry> => (await store().readVersions(slug)).find((v) => v.n === n)!;
const compDir = (slug: string, n: number, format: string) => join(store().dir(slug), 'outputs', `v${n}`, 'compositions', format);
const detail = async (slug: string) => (await app.inject({ url: `/api/projects/acme/creatives/${slug}`, headers: H })).json() as CreativeDetail;
const systemTexts = async (slug: string) => (await store().readConversation(slug)).filter((e) => e.type === 'system').map((e) => (e as { text: string }).text);
async function render(slug: string, n: number, formats?: string[]) {
  const r = await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/versions/${n}/render`, headers: H, payload: formats ? { formats } : {} });
  expect(r.statusCode, r.body).toBe(202);
  return waitJob((r.json() as JobSummary).id);
}

describe('final wave wiring through buildServer', { timeout: 120_000 }, () => {
  it('what the key checks know reaches the creative-turn prompt as "(missing permission: …)" (F5)', async () => {
    await app.close();
    const vault = new MemoryVault();
    await vault.set('elevenlabs', 'el-fake-0123456789');
    const keyChecks = new KeyCheckCache();
    keyChecks.record('elevenlabs', 'tts', 'missing', 'text_to_speech');
    await boot({ vault, keyChecks });
    // The MCP tools are listed only when the bridge has an address (never contacted here: the fake agent makes no call).
    bridge.setOrigin('http://127.0.0.1:1');
    expect((await app.inject({ method: 'PUT', url: '/api/formats', headers: H, payload: { presets: PRESETS } })).statusCode).toBe(200);
    await create(['test-wide']);
    const prompt = prompts()[0]!.prompt;
    expect(prompt).toContain('- tts: voice-over with OpenAI or ElevenLabs (missing permission: text_to_speech)');
    expect(prompt).toContain('- sound_effect: sound effects with ElevenLabs (ready)');
  });
  it('the config folder reaches the approve handler: a request for a path inside it is denied without a card (P4)', async () => {
    await app.close();
    const configDir = join(base, 'cfg-under-test');
    mkdirSync(join(configDir, 'run'), { recursive: true });
    writeFileSync(join(configDir, 'run', 'j9-fake.token'), 'fake-token-for-tests\n', { mode: 0o600 });
    await boot({ configDir, appConfig: new AppConfigStore(configDir) });
    const t = bridge.register({ jobId: 'jw', kind: 'creative', projectSlug: 'acme', projectDir: projectDir(), creativeSlug: 'c1', sandboxed: false, autoApproveAtStart: false, emit: () => {}, signal: new AbortController().signal });
    const r = await app.inject({ method: 'POST', url: '/api/bridge/approve', headers: { 'x-motion-studio-bridge': t }, payload: { tool_name: 'Read', input: { file_path: join(configDir, 'run', 'j9-fake.token') } } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ behavior: 'deny' });
    expect(r.json().message).toContain('Motion Studio');
    expect((await app.inject({ url: '/api/approvals', headers: H })).json()).toEqual([]);
  });
});

describe('a composition turn', { timeout: 120_000 }, () => {
  it('delivers a validated, hashed composition per format, the manifest v2 and storyboards; the prompt points to the schema', async () => {
    const slug = await create(['test-wide', 'test-still']);
    const v1 = await versionOf(slug, 1);
    expect(v1).toMatchObject({ n: 1, status: 'complete', problems: [], outputs: [], tools: [], renderCommand: null });
    const wideHash = (await readCompositionFolder(compDir(slug, 1, 'test-wide'))).hash;
    const stillHash = (await readCompositionFolder(compDir(slug, 1, 'test-still'))).hash;
    expect(v1.compositions).toEqual([
      { format: 'test-wide', dir: 'compositions/test-wide', hash: wideHash, problems: [] },
      { format: 'test-still', dir: 'compositions/test-still', hash: stillHash, problems: [] },
    ]);
    const manifest = JSON.parse(readFileSync(join(store().dir(slug), 'outputs', 'v1', 'manifest.json'), 'utf8')) as ManifestV2;
    expect(manifest).toEqual({ schemaVersion: 2, compositions: v1.compositions, renders: [] });
    // The schema and the context, written by the core before the turn.
    expect(readFileSync(join(projectDir(), '.studio', 'composition.schema.json'), 'utf8')).toBe(compositionSchemaFile());
    expect(readFileSync(join(projectDir(), '.studio', 'context.md'), 'utf8')).toBe(CONTEXT_MD);
    const [first] = prompts();
    expect(first!.prompt).toContain('.studio/composition.schema.json');
    expect(first!.prompt).toContain('NEVER render final media');
    expect(first!.prompt).not.toContain('renderCommand');
    // Storyboards: the scene starts and the poster in the middle (decision 1040), 270 px wide, in the protected cache; a still has one frame.
    const sbDir = storyboardDir(projectDir(), slug, 1, 'test-wide');
    await waitFile(join(sbDir, 'storyboard.json'));
    await waitFile(join(storyboardDir(projectDir(), slug, 1, 'test-still'), 'storyboard.json'));
    const sb = JSON.parse(readFileSync(join(sbDir, 'storyboard.json'), 'utf8'));
    expect(sb).toMatchObject({ schemaVersion: 2, hash: wideHash, width: 270 });
    expect(sb.frames.map((f: { t: number; kind: string; scene?: string }) => [f.t, f.kind, f.scene])).toEqual([[0, 'scene', 'one'], [2, 'scene', 'two'], [2, 'poster', undefined]]);
    for (const f of sb.frames) expect(existsSync(join(sbDir, f.file))).toBe(true);
    const still = JSON.parse(readFileSync(join(storyboardDir(projectDir(), slug, 1, 'test-still'), 'storyboard.json'), 'utf8'));
    expect(still.frames).toHaveLength(1);
    expect(fake.frames.every((x) => x.width === 270 && x.imageFormat === 'jpeg')).toBe(true);
    expect(fake.renders).toEqual([]); // nothing is rendered until asked
    // The storyboard route (token): the index with signed, content-addressed image URLs and their expiry (fix I4).
    const route = await app.inject({ url: `/api/projects/acme/creatives/${slug}/versions/1/storyboards/test-wide`, headers: H });
    expect(route.statusCode, route.body).toBe(200);
    const body = route.json() as { hash: string; expiresAt: string; frames: Array<{ url: string }> };
    expect(body.hash).toBe(wideHash);
    expect(Date.parse(body.expiresAt) - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(body.frames[0]!.url).toContain(`/storyboard-files/1/test-wide/${wideHash.slice(0, 16)}/f-0.jpg?s=`);
    const img = await app.inject({ url: body.frames[0]!.url });
    expect(img.statusCode).toBe(200);
    expect(img.headers['cross-origin-resource-policy']).toBe('same-origin');
    // Without the signature, with a wrong one, or on another path: refused.
    const bare = body.frames[0]!.url.split('?')[0]!;
    expect((await app.inject({ url: bare })).statusCode).toBe(403);
    expect((await app.inject({ url: `${bare}?s=9999999999999.${'A'.repeat(43)}` })).statusCode).toBe(403);
    expect((await app.inject({ url: body.frames[0]!.url.replace('f-0.jpg', 'f-1.jpg') })).statusCode).toBe(403);
    expect((await app.inject({ url: body.frames[0]!.url.replace('f-0.jpg', 'storyboard.json') })).statusCode).toBe(403);
    // Regenerable: removed, it is made again on request.
    rmSync(sbDir, { recursive: true, force: true });
    expect((await app.inject({ url: `/api/projects/acme/creatives/${slug}/versions/1/storyboards/test-wide`, headers: H })).statusCode).toBe(200);
    expect(existsSync(join(sbDir, 'storyboard.json'))).toBe(true);
  });

  it('removes what the agent should not write (media, a manifest) and says so', async () => {
    process.env.FAKE_CLAUDE_STRAY = '1';
    const slug = await create(['test-wide']);
    const dir = join(store().dir(slug), 'outputs', 'v1');
    expect(readdirSync(dir).sort()).toEqual(['compositions', 'manifest.json']);
    expect(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).schemaVersion).toBe(2);
    expect((await systemTexts(slug)).some((x) => x.includes('test-wide.mp4'))).toBe(true);
  });

  it('Claude Code\'s empty .claude/.cc-writes is removed without a warning; a real .claude write is still reported (report 34)', async () => {
    process.env.FAKE_CLAUDE_DIRS = JSON.stringify(['compositions/.claude/.cc-writes', '.claude/.cc-writes']);
    const slug = await create(['test-wide']);
    const dir = join(store().dir(slug), 'outputs', 'v1');
    expect(readdirSync(dir).sort()).toEqual(['compositions', 'manifest.json']);
    expect(readdirSync(join(dir, 'compositions'))).toEqual(['test-wide']);
    expect((await systemTexts(slug)).some((x) => x.includes('.claude'))).toBe(false);
  });

  it('a .claude folder holding anything else fails the turn as nested agent configuration (decision 2069)', async () => {
    process.env.FAKE_CLAUDE_DIRS = JSON.stringify(['compositions/.claude/settings']);
    const r = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', headers: H, payload: {
      title: 'Launch', generate: true, brief: { goal: 'g', message: '', formats: ['test-wide'], durationSec: 4, assets: [], notes: '' },
    } });
    expect(r.statusCode, r.body).toBe(201);
    const done = await waitJob((r.json().job as JobSummary).id);
    expect(done.state).toBe('failed');
    expect(done.error).toContain('outputs/v1/compositions/.claude');
  });

  it('an invalid composition gets its problems and a fix attempt', async () => {
    process.env.FAKE_CLAUDE_SCENARIO = 'composition_invalid';
    const slug = await create(['test-wide']);
    const all = prompts();
    expect(all).toHaveLength(2);
    expect(all[1]!.prompt).toContain('do not meet the contract');
    expect(all[1]!.prompt).toMatch(/- compositions\/test-wide: .*fps/);
    expect(await versionOf(slug, 1)).toMatchObject({ status: 'complete', problems: [] });
  });

  it('a logo without its negative "dark" clip gets the problem and a fix attempt (note 9)', async () => {
    process.env.FAKE_CLAUDE_VECTOR = '1';
    process.env.FAKE_CLAUDE_VECTOR_DARK = 'fix';
    const slug = await create(['test-logo']);
    const all = prompts();
    expect(all).toHaveLength(2);
    expect(all[0]!.prompt).toMatch(/"id": "dark"/);
    expect(all[1]!.prompt).toContain('do not meet the contract');
    expect(all[1]!.prompt).toMatch(/- compositions\/test-logo: .*"id": "dark", "hidden": true/);
    expect(await versionOf(slug, 1)).toMatchObject({ status: 'complete', problems: [] });
    expect(existsSync(join(compDir(slug, 1, 'test-logo'), 'assets', 'logo-dark.svg'))).toBe(true);
  });

  it('the repair turn carries the user\'s words verbatim, delimited as theirs, so their constraints reach it (F4)', async () => {
    const slug = await create(['test-wide']);
    process.env.FAKE_CLAUDE_SCENARIO = 'composition_invalid';
    const words = 'Make the title bigger. Do not generate any voice-over.';
    await turn(slug, { text: words });
    const all = prompts();
    const fix = all.at(-1)!.prompt;
    expect(fix).toContain('do not meet the contract');
    expect(fix).toContain(`<user_request>\n${words}\n</user_request>`);
    expect(fix).toContain('Respect every constraint in them');
    expect(fix).toContain("If the user's request did not ask for a new or changed version, reply without creating one and end the turn.");
    // The first attempt of that turn had the request as usual; the brief's own repair (first turn) has no user words.
    expect(all.at(-2)!.prompt).toContain(words);
  });

  it('a composition still invalid after the fix attempts: an incomplete version whose problems the follower shares', async () => {
    process.env.FAKE_CLAUDE_SCENARIO = 'composition_invalid';
    process.env.FAKE_CLAUDE_ALWAYS_INVALID = '1';
    const slug = await create(['test-wide', 'test-wide-b']);
    expect(prompts()).toHaveLength(3);
    const v1 = await versionOf(slug, 1);
    expect(v1.status).toBe('incomplete');
    const wide = v1.compositions!.find((c) => c.format === 'test-wide')!;
    expect(wide.problems!.length).toBeGreaterThan(0);
    expect(v1.problems).toEqual(wide.problems);
    expect(v1.compositions!.find((c) => c.format === 'test-wide-b')).toEqual({ ...wide, format: 'test-wide-b', followsFormat: 'test-wide' });
    // No storyboard for a composition that does not validate.
    expect(existsSync(storyboardDir(projectDir(), slug, 1, 'test-wide'))).toBe(false);
    expect((await detail(slug)).formats!.find((f) => f.id === 'test-wide')!.starFileMissing).toBe(false);
  });

  it('the static checks of html layers are advisory: a warning in the chat, never a problem', async () => {
    process.env.FAKE_CLAUDE_SCENARIO = 'composition_layer';
    const slug = await create(['test-wide']);
    expect(prompts()).toHaveLength(1);
    expect(await versionOf(slug, 1)).toMatchObject({ status: 'complete', problems: [] });
    expect((await systemTexts(slug)).some((x) => x.includes('layers/fx.html') && x.includes('fetch'))).toBe(true);
  });
});

describe('phase 9 on composition folders', { timeout: 150_000 }, () => {
  it('the history compares composition hashes; a carried composition is a verified copy of every file', async () => {
    process.env.FAKE_CLAUDE_COMP_TAG = 'same';
    const slug = await create(['test-wide', 'test-tall']);
    const v1 = await versionOf(slug, 1);
    process.env.FAKE_CLAUDE_COMP_TAG = 'changed';
    await turn(slug, { text: 'only the wide one', formats: ['test-wide'] });
    const v2 = await versionOf(slug, 2);
    const tall1 = v1.compositions!.find((c) => c.format === 'test-tall')!;
    expect(v2.compositions!.find((c) => c.format === 'test-tall')).toEqual(tall1);
    expect(v2.compositions!.find((c) => c.format === 'test-wide')!.hash).not.toBe(v1.compositions!.find((c) => c.format === 'test-wide')!.hash);
    // A real copy: same bytes, its own inode, one link.
    const a = lstatSync(join(compDir(slug, 1, 'test-tall'), 'composition.json'));
    const b = lstatSync(join(compDir(slug, 2, 'test-tall'), 'composition.json'));
    expect(b.isFile() && b.nlink === 1 && b.ino !== a.ino).toBe(true);
    expect((await readCompositionFolder(compDir(slug, 2, 'test-tall'))).hash).toBe(tall1.hash);
    // The agent was asked for the wide format only.
    expect(prompts()[1]!.prompt).not.toContain('compositions/test-tall');
    // Regenerating everything with the same content as v2: the wide history does not grow, the tall one does.
    await turn(slug, { text: 'again' });
    const formats = (await detail(slug)).formats!;
    expect(formats.find((f) => f.id === 'test-wide')!.history).toEqual([1, 2]);
    expect(formats.find((f) => f.id === 'test-tall')!.history).toEqual([1, 3]);
  });

  it('a legacy base carries nothing: every primary is a target of the composition turn', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', headers: H, payload: {
      title: 'Old', generate: false, brief: { goal: 'g', message: '', formats: ['test-wide', 'test-tall'], durationSec: 4, assets: [], notes: '' } } });
    const slug = r.json().slug as string;
    const legacyOut = (format: string, w: number, h: number) => ({ format, file: `${format}.mp4`, width: w, height: h, durationSec: 4, verified: true, preview: null, sha256: 'b'.repeat(64), problems: [] });
    await store().appendVersion(slug, { n: 1, commit: null, sessionId: null, status: 'complete', createdAt: new Date().toISOString(), request: 'r', problems: [], tools: ['remotion'], renderCommand: 'npx remotion render', basedOn: null,
      outputs: [legacyOut('test-wide', 320, 180), legacyOut('test-tall', 180, 320)] });
    await turn(slug, { text: 'wide only', formats: ['test-wide'] });
    expect(prompts()[0]!.prompt).toContain('compositions/test-tall');
    const v2 = await versionOf(slug, 2);
    expect(v2.compositions!.map((c) => c.format)).toEqual(['test-wide', 'test-tall']);
    expect(v2).toMatchObject({ outputs: [], renderCommand: null, tools: [] });
    // Across the boundary the history counts the composition as new.
    expect((await detail(slug)).formats!.find((f) => f.id === 'test-tall')!.history).toEqual([1, 2]);
  });

  it('a composition changed on disk after its version was saved is not carried: it becomes a target', async () => {
    const slug = await create(['test-wide', 'test-tall']);
    writeFileSync(join(compDir(slug, 1, 'test-tall'), 'extra.txt'), 'x');
    await turn(slug, { text: 'wide', formats: ['test-wide'] });
    expect(prompts()[1]!.prompt).toContain('compositions/test-tall');
  });

  it('a render of an unchanged composition is carried with it (same bytes, still current)', async () => {
    const slug = await create(['test-wide', 'test-tall']);
    expect((await render(slug, 1, ['test-tall'])).state).toBe('succeeded');
    const r1 = (await versionOf(slug, 1)).outputs.find((o) => o.format === 'test-tall')!;
    await turn(slug, { text: 'wide', formats: ['test-wide'] });
    const v2 = await versionOf(slug, 2);
    const r2 = v2.outputs.find((o) => o.format === 'test-tall')!;
    expect(r2).toMatchObject({ file: r1.file, sha256: r1.sha256, fromComposition: r1.fromComposition });
    expect(renderState(v2, 'test-tall')).toBe('rendered');
    expect(statSync(join(store().dir(slug), 'outputs', 'v2', r2.file)).ino).not.toBe(statSync(join(store().dir(slug), 'outputs', 'v1', r1.file)).ino);
    const manifest = JSON.parse(readFileSync(join(store().dir(slug), 'outputs', 'v2', 'manifest.json'), 'utf8')) as ManifestV2;
    expect(manifest.renders.map((r) => r.format)).toEqual(['test-tall']);
    // Decision 974 (review nit): the carried render keeps its record of quality, size and encoder, in versions and manifest.
    expect(r1.render).toBeDefined();
    expect(r2.render).toEqual(r1.render);
    expect(manifest.renders[0]!.render).toEqual(r1.render);
    expect(fake.renders).toHaveLength(1);
  });

  it('followers use the primary\'s composition (also for a link added later) and formats are added without the agent', async () => {
    const slug = await create(['test-wide', 'test-wide-b'], { links: {} });
    expect((await versionOf(slug, 1)).compositions!.map((c) => c.followsFormat)).toEqual([undefined, undefined]);
    // Linked after the fact (decisions log 140): the next version's entry follows the primary.
    const link = await app.inject({ method: 'PUT', url: `/api/projects/acme/creatives/${slug}/links`, headers: H, payload: { follower: 'test-wide-b', primary: 'test-wide' } });
    expect(link.statusCode, link.body).toBe(200);
    await turn(slug, { text: 'go' });
    const v2 = await versionOf(slug, 2);
    const wide = v2.compositions!.find((c) => c.format === 'test-wide')!;
    expect(v2.compositions!.find((c) => c.format === 'test-wide-b')).toEqual({ format: 'test-wide-b', dir: 'compositions/test-wide', hash: wide.hash, followsFormat: 'test-wide', problems: [] });
    expect(existsSync(compDir(slug, 2, 'test-wide-b'))).toBe(false);
    expect(prompts()[1]!.prompt).not.toContain('compositions/test-wide-b');
    // A format added to the brief that can follow: a version without the agent.
    const c = (await detail(slug)).creative;
    const put = await app.inject({ method: 'PUT', url: `/api/projects/acme/creatives/${slug}`, headers: H, payload: { brief: { ...c.brief, formats: [...c.brief.formats, 'test-wide-c'] } } });
    expect(put.statusCode, put.body).toBe(200);
    const before = prompts().length;
    await turn(slug, {});
    expect(prompts()).toHaveLength(before);
    const v3 = await versionOf(slug, 3);
    expect(v3.request).toContain('Wide C');
    expect(v3.compositions!.find((x) => x.format === 'test-wide-c')).toMatchObject({ dir: 'compositions/test-wide', hash: wide.hash, followsFormat: 'test-wide' });
    expect(v3.compositions!.find((x) => x.format === 'test-wide')).toEqual(wide);
    // History by composition hash: the primary did not change in v3.
    const formats = (await detail(slug)).formats!;
    expect(formats.find((f) => f.id === 'test-wide')!.history).toEqual([1, 2]);
  });
});

describe('the agent\'s composition tools', { timeout: 120_000 }, () => {
  it('validate_composition checks; preview_frames returns PNG images, at most 540 px wide, 10 calls per turn', async () => {
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    bridge.setOrigin(url);
    const log = join(base, 'bridge.jsonl');
    const good = ['preview_frames', { format: 'test-wide', times: [0, 1.5] }];
    process.env.FAKE_CLAUDE_BRIDGE_LOG = log;
    process.env.FAKE_CLAUDE_BRIDGE_CALLS = JSON.stringify([
      ['validate_composition', {}],
      ['validate_composition', { format: 'nope' }],
      ['preview_frames', { format: 'test-wide', times: [0, 1, 2, 3, 4, 5, 6] }],
      ['preview_frames', { format: 'test-tall', times: [0] }],
      ...Array.from({ length: 11 }, () => good),
    ]);
    await create(['test-wide']);
    const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { tool: string; status: number; body: Record<string, unknown> });
    expect(calls[0]).toMatchObject({ status: 200, body: { problems: [], formats: [{ format: 'test-wide', ok: true }] } });
    expect(calls[1]!.status).toBe(400);
    expect(calls[2]!.status).toBe(400); // more than 6 times: refused, not counted
    expect(calls[3]!.status).toBe(400); // not a format of this turn
    const previews = calls.slice(4);
    expect(previews.slice(0, 10).every((c) => c.status === 200)).toBe(true);
    expect(previews[10]!.status).toBe(429);
    const ok = previews[0]!.body as { ok: boolean; frames: Array<{ t: number; width: number }>; images: Array<{ mimeType: string; data: string }> };
    expect(ok.ok).toBe(true);
    expect(ok.frames).toEqual([{ t: 0, width: 320, height: 180 }, { t: 1.5, width: 320, height: 180 }]);
    expect(ok.images.map((i) => i.mimeType)).toEqual(['image/png', 'image/png']);
    expect(Buffer.from(ok.images[0]!.data, 'base64').subarray(1, 4).toString('latin1')).toBe('PNG');
    const agentFrames = fake.frames.filter((f) => f.imageFormat === 'png');
    expect(agentFrames).toHaveLength(10);
    expect(agentFrames.every((f) => f.width === 320 && f.versionDir === 'outputs/v1')).toBe(true);
  });
});

describe('the agent\'s AskUserQuestion (user note 8)', { timeout: 120_000 }, () => {
  it('waits on a question card; the answer reaches the fake CLI as allow + answers, and the conversation keeps question and answer', async () => {
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    bridge.setOrigin(url);
    const log = join(base, 'bridge.jsonl');
    const question = 'Il brief dice circa 30 s, il titolo 12 s: quale durata uso?';
    const input = { questions: [{ question, header: 'Durata', multiSelect: false, options: [{ label: '12 s', description: 'Come nel titolo' }, { label: '30 s', description: 'Come nel brief' }] }] };
    process.env.FAKE_CLAUDE_BRIDGE_LOG = log;
    process.env.FAKE_CLAUDE_BRIDGE_CALLS = JSON.stringify([['approve', { tool_name: 'AskUserQuestion', input, tool_use_id: 'toolu_ask1' }]]);
    const created = create(['test-wide']);
    let card: ApprovalRequest | undefined;
    for (let i = 0; i < 1500 && !card; i++) {
      card = ((await app.inject({ url: '/api/approvals', headers: H })).json() as ApprovalRequest[])[0];
      if (!card) await new Promise((r) => setTimeout(r, 20));
    }
    expect(card).toMatchObject({ kind: 'question', toolName: 'AskUserQuestion', questions: input.questions, detail: '' });
    const r = await app.inject({ method: 'POST', url: `/api/approvals/${card!.id}/answer`, headers: H, payload: { answers: [{ selected: [0] }] } });
    expect(r.statusCode, r.body).toBe(200);
    const slug = await created;
    const [call] = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { status: number; body: unknown });
    expect(call).toEqual({ tool: 'approve', status: 200, body: { behavior: 'allow', updatedInput: { ...input, answers: { [question]: '12 s' } } } });
    const events = (await store().readConversation(slug)).flatMap((e) => (e.type === 'agent' ? [e.event] : []));
    expect(events).toContainEqual({ kind: 'question_answered', outcome: 'answered', toolUseId: 'toolu_ask1', items: [{ header: 'Durata', question, answer: '12 s' }] });
    expect(events.some((e) => e.kind === 'approval_decided')).toBe(false);
  });
});

describe('report 41: each format shown as soon as the agent\'s check passes', { timeout: 120_000 }, () => {
  const question = (id: string) => ['approve', { tool_name: 'AskUserQuestion', tool_use_id: id, input: { questions: [{ question: 'Quale?', header: 'Scelta', multiSelect: false,
    options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }] } }];
  /** A first generation of `formats` whose agent validates `test-wide` and then waits on a question card; the events it broadcasts. */
  async function waiting(formats: string[], calls: unknown[] = [['validate_composition', { format: 'test-wide' }], question('toolu_q41')]) {
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    bridge.setOrigin(url);
    process.env.FAKE_CLAUDE_BRIDGE_LOG = join(base, 'bridge.jsonl');
    process.env.FAKE_CLAUDE_BRIDGE_CALLS = JSON.stringify(calls);
    const sock = new WebSocket(`${url.replace('http', 'ws')}/api/events?t=${TOKEN}`, { headers: { origin: url } });
    const events: ServerMessage[] = [];
    sock.on('message', (d) => events.push(JSON.parse(String(d)) as ServerMessage));
    await new Promise((r) => sock.once('open', r));
    const r = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', headers: H, payload: {
      title: 'Launch', generate: true, brief: { goal: 'g', message: '', formats, durationSec: 4, assets: [], notes: '' },
    } });
    expect(r.statusCode, r.body).toBe(201);
    const card = await nextCard();
    return { slug: r.json().slug as string, job: r.json().job as JobSummary, card, events, close: () => sock.close() };
  }
  /** The next question card the agent waits on (one is answered before the next shows). */
  async function nextCard(not?: string): Promise<ApprovalRequest> {
    let card: ApprovalRequest | undefined;
    for (let i = 0; i < 1500 && !card; i++) {
      card = ((await app.inject({ url: '/api/approvals', headers: H })).json() as ApprovalRequest[]).find((a) => a.id !== not);
      if (!card) await new Promise((res) => setTimeout(res, 20));
    }
    expect(card).toBeDefined();
    return card!;
  }
  const answer = (card: ApprovalRequest) => app.inject({ method: 'POST', url: `/api/approvals/${card.id}/answer`, headers: H, payload: { answers: [{ selected: [0] }] } });
  const cancel = async (job: JobSummary) => { await app.inject({ method: 'POST', url: `/api/jobs/${job.id}/cancel`, headers: H }); return waitJob(job.id); };
  const compJson = (slug: string) => join(compDir(slug, 1, 'test-wide'), 'composition.json');
  const storyboard = (slug: string, format: string) => app.inject({ url: `/api/projects/acme/creatives/${slug}/versions/1/storyboards/${format}`, headers: H });
  const preview = (slug: string, format: string) => app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/versions/1/preview-session`, headers: H, payload: { format, parentOrigin: UI_ORIGIN } });

  it('broadcasts the checked format with its hash; its storyboard and live preview work before the version is recorded, the others do not', async () => {
    const w = await waiting(['test-wide', 'test-wide-b']);
    try {
      const ready = w.events.filter((e) => e.type === 'formatReady');
      expect(ready).toEqual([{ type: 'formatReady', jobId: w.job.id, project: 'acme', creative: w.slug, n: 1, format: 'test-wide', hash: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
      const hash = (ready[0] as { hash: string }).hash;
      // A window that connects now (a reload, a reconnection) gets the ready formats with its snapshot (review C).
      const address = app.server.address() as { port: number };
      const late = new WebSocket(`ws://127.0.0.1:${address.port}/api/events?t=${TOKEN}`, { headers: { origin: `http://127.0.0.1:${address.port}` } });
      const snapshot = await new Promise<ServerMessage>((res) => late.once('message', (d) => res(JSON.parse(String(d)) as ServerMessage)));
      late.close();
      expect(snapshot).toMatchObject({ type: 'snapshot', ready: { [w.job.id]: { 'test-wide': { n: 1, hash } } } });
      // Nothing is recorded yet.
      expect(await store().readVersions(w.slug)).toEqual([]);
      const sb = await storyboard(w.slug, 'test-wide');
      expect(sb.statusCode, sb.body).toBe(200);
      expect(sb.json()).toMatchObject({ format: 'test-wide', hash });
      const img = await app.inject({ url: (sb.json() as { frames: Array<{ url: string }> }).frames[0]!.url });
      expect(img.statusCode).toBe(200);
      const pv = await preview(w.slug, 'test-wide');
      expect(pv.statusCode, pv.body).toBe(200);
      expect(pv.json()).toMatchObject({ format: 'test-wide', hash });
      // Not checked yet, not a format of the turn, another version: as before (404).
      expect((await storyboard(w.slug, 'test-wide-b')).statusCode).toBe(404);
      expect((await preview(w.slug, 'test-wide-b')).statusCode).toBe(404);
      expect((await storyboard(w.slug, 'nope')).statusCode).toBe(404);
      expect((await app.inject({ url: `/api/projects/acme/creatives/${w.slug}/versions/2/storyboards/test-wide`, headers: H })).statusCode).toBe(404);
      // The turn goes on and records v1 at the end, with the hash it announced.
      expect((await app.inject({ method: 'POST', url: `/api/approvals/${w.card.id}/answer`, headers: H, payload: { answers: [{ selected: [0] }] } })).statusCode).toBe(200);
      expect((await waitJob(w.job.id)).state).toBe('succeeded');
      expect((await versionOf(w.slug, 1)).compositions!.find((c) => c.format === 'test-wide')!.hash).toBe(hash);
    } finally { w.close(); }
  });

  it('a composition the check normalises (no scenes) is served all the same: the hash announced is the one on disk', async () => {
    process.env.FAKE_CLAUDE_NO_SCENES = '1';
    const w = await waiting(['test-wide']);
    try {
      const ready = w.events.find((e) => e.type === 'formatReady') as { hash: string } | undefined;
      expect(ready).toBeDefined();
      const sb = await storyboard(w.slug, 'test-wide');
      expect(sb.statusCode, sb.body).toBe(200);
      expect(sb.json().hash).toBe(ready!.hash);
      const pv = await preview(w.slug, 'test-wide');
      expect(pv.statusCode, pv.body).toBe(200);
      expect(pv.json().hash).toBe(ready!.hash);
      await answer(w.card);
      expect((await waitJob(w.job.id)).state).toBe('succeeded');
      // Normalisation added a scene: the version records another hash than the one served during the turn.
      expect((await versionOf(w.slug, 1)).compositions!.find((c) => c.format === 'test-wide')!.hash).not.toBe(ready!.hash);
    } finally { w.close(); }
  });

  it('a later failing check takes the format back (hash null); a file changed after the check is refused; another creative\'s v1 is not served', async () => {
    const w = await waiting(['test-wide', 'test-wide-b'], [['validate_composition', { format: 'test-wide' }], question('toolu_q1'), ['validate_composition', { format: 'test-wide' }], question('toolu_q2')]);
    try {
      // Another creative of the project asking for "its" v1 of the same format: nothing.
      const other = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', headers: H, payload: { title: 'Other', generate: false, brief: { goal: 'g', message: '', formats: ['test-wide'], durationSec: 4, assets: [], notes: '' } } });
      expect(other.statusCode, other.body).toBe(201);
      expect((await storyboard(other.json().slug as string, 'test-wide')).statusCode).toBe(404);
      expect((await preview(other.json().slug as string, 'test-wide')).statusCode).toBe(404);
      // Changed after the check (a valid composition, another content): its preview and storyboard are refused.
      const c = JSON.parse(readFileSync(compJson(w.slug), 'utf8')) as { fps: number; duration: number };
      writeFileSync(compJson(w.slug), JSON.stringify({ ...c, duration: c.duration + 1 }));
      expect((await preview(w.slug, 'test-wide')).statusCode).toBe(409);
      expect((await storyboard(w.slug, 'test-wide')).statusCode).toBe(404);
      // Now broken: the agent's next check fails and the format is taken back.
      writeFileSync(compJson(w.slug), JSON.stringify({ ...c, fps: 7 }));
      await answer(w.card);
      await nextCard(w.card.id);
      expect(w.events.filter((e) => e.type === 'formatReady').map((e) => (e as { hash: string | null }).hash === null)).toEqual([false, true]);
      expect((await storyboard(w.slug, 'test-wide')).statusCode).toBe(404);
      expect((await cancel(w.job)).state).toBe('cancelled');
    } finally { w.close(); }
  });

  it('a symlink in the version being written is never served', async () => {
    const w = await waiting(['test-wide']);
    try {
      const file = compJson(w.slug);
      const copy = join(base, 'outside.json');
      writeFileSync(copy, readFileSync(file));
      rmSync(file);
      symlinkSync(copy, file);
      expect((await preview(w.slug, 'test-wide')).statusCode).not.toBe(200);
      expect((await storyboard(w.slug, 'test-wide')).statusCode).toBe(404);
      expect((await cancel(w.job)).state).toBe('cancelled');
    } finally { w.close(); }
  });

  it('a storyboard whose composition changes while its frames are drawn is not kept', async () => {
    const w = await waiting(['test-wide']);
    try {
      const file = compJson(w.slug);
      const c = JSON.parse(readFileSync(file, 'utf8')) as { duration: number };
      fake.onFrames = () => { writeFileSync(file, JSON.stringify({ ...c, duration: c.duration + 1 })); fake.onFrames = null; };
      expect((await storyboard(w.slug, 'test-wide')).statusCode).toBe(404);
      expect(existsSync(join(storyboardDir(projectDir(), w.slug, 1, 'test-wide'), 'storyboard.json'))).toBe(false);
      expect((await cancel(w.job)).state).toBe('cancelled');
    } finally { w.close(); }
  });

  it('a turn that ends without recording its version ends the live previews of it', async () => {
    const w = await waiting(['test-wide']);
    try {
      const pv = await preview(w.slug, 'test-wide');
      expect(pv.statusCode, pv.body).toBe(200);
      expect((await cancel(w.job)).state).toBe('cancelled');
      const del = await app.inject({ method: 'DELETE', url: `/api/projects/acme/creatives/${w.slug}/versions/1/preview-session/${pv.json().token as string}`, headers: H });
      expect(del.statusCode).toBe(404);
    } finally { w.close(); }
  });

  it('a stopped turn takes its formats back: nothing is served for them any more', async () => {
    const w = await waiting(['test-wide', 'test-wide-b']);
    try {
      expect(w.events.some((e) => e.type === 'formatReady')).toBe(true);
      expect((await app.inject({ method: 'POST', url: `/api/jobs/${w.job.id}/cancel`, headers: H })).statusCode).toBe(200);
      expect((await waitJob(w.job.id)).state).toBe('cancelled');
      expect(await store().readVersions(w.slug)).toEqual([]);
      expect((await storyboard(w.slug, 'test-wide')).statusCode).toBe(404);
      expect((await preview(w.slug, 'test-wide')).statusCode).toBe(404);
    } finally { w.close(); }
  });
});

describe('live preview sessions', { timeout: 120_000 }, () => {
  it('need a UI origin as parent, and mint a preview session on the composition server', async () => {
    const slug = await create(['test-wide', 'test-wide-b']);
    const url = `/api/projects/acme/creatives/${slug}/versions/1/preview-session`;
    const payload = { format: 'test-wide', parentOrigin: UI_ORIGIN };
    const foreign = await app.inject({ method: 'POST', url, headers: H, payload: { ...payload, parentOrigin: 'http://localhost:6000' } });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().code).toBe('preview-origin');
    expect((await app.inject({ method: 'POST', url, headers: H, payload: { ...payload, format: 'nope' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: url.replace('/1/', '/9/'), headers: H, payload })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url, headers: H, payload: { ...payload, extra: 1 } })).statusCode).toBe(400);
    const r = await app.inject({ method: 'POST', url, headers: H, payload });
    expect(r.statusCode, r.body).toBe(200);
    const s = r.json() as { url: string; origin: string; format: string; hash: string; width: number };
    const origin = ((await app.inject({ url: '/api/preview/origin', headers: H })).json() as { origin: string }).origin;
    expect(s.origin).toBe(origin);
    expect(s.url.startsWith(`${origin}/`)).toBe(true);
    expect(s.url).toContain(`mode=preview&parentOrigin=${encodeURIComponent(UI_ORIGIN)}`);
    expect(s).toMatchObject({ format: 'test-wide', width: 320, hash: (await versionOf(slug, 1)).compositions![0]!.hash });
    // A follower previews its primary's composition.
    const follower = await app.inject({ method: 'POST', url, headers: H, payload: { ...payload, format: 'test-wide-b' } });
    expect(follower.json()).toMatchObject({ format: 'test-wide', hash: s.hash });
    // A composition changed after its version was saved is not previewed as that version.
    writeFileSync(join(compDir(slug, 1, 'test-wide'), 'extra.txt'), 'x');
    const changed = await app.inject({ method: 'POST', url, headers: H, payload });
    expect(changed.statusCode).toBe(409);
  });

  it('a session can be ended early, only by its own creative and version (Task 8 fix I2)', async () => {
    const slug = await create(['test-wide']);
    const other = await create(['test-wide']);
    const mint = async (c: string) => (await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${c}/versions/1/preview-session`, headers: H,
      payload: { format: 'test-wide', parentOrigin: UI_ORIGIN } })).json() as { url: string; token: string };
    const s = await mint(slug);
    expect(s.url).toContain(`/${s.token}/runtime/`);
    const page = async () => (await fetch(s.url)).status;
    expect(await page()).toBe(200);
    const del = (c: string, n: number | string, token = s.token, headers: Record<string, string> = H) =>
      app.inject({ method: 'DELETE', url: `/api/projects/acme/creatives/${c}/versions/${n}/preview-session/${token}`, headers });
    // Another creative, another version, a malformed token: nothing is touched.
    expect((await del(other, 1)).statusCode).toBe(404);
    expect((await del(slug, 2)).statusCode).toBe(404);
    expect((await del(slug, 1, 'short')).statusCode).toBe(404);
    expect(await page()).toBe(200);
    const r = await del(slug, 1);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ revoked: true });
    expect(await page()).toBe(404);
    expect((await del(slug, 1)).statusCode).toBe(404);
  });
});

