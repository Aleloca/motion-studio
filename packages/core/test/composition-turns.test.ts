// @vitest-environment node
/**
 * Output contract v2 (Task 5b) end to end with the fake agent and a fake render engine: a turn delivers compositions
 * (validated, hashed, manifest v2, storyboards), the fix loop on composition problems, the advisory layer checks, phase 9
 * history, carry-over, followers and added formats on composition folders, the agent's `validate_composition` and
 * `preview_frames` (images, rate limit), the live preview session route, the export that renders a missing ★ first, and
 * `starFileMissing` versus `notRendered`. The real frames in Chrome are in previews.chrome.test.ts.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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
import { acceptedDurationsOf, seedTargets } from '../src/creatives/composition-turn.ts';
import { slotUntouched } from '../src/creatives/creative-turns.ts';
import { UrlSigner } from '../src/server/signed-urls.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { storyboardDir, storyboardPlan, sweepStoryboardTemps } from '../src/creatives/previews.ts';
import { noteCoreTemp } from '../src/core-temps.ts';
import { Git } from '../src/git.ts';
import { t } from '../src/i18n.ts';
import { compositionSchemaFile, CONTEXT_MD } from '../src/project-template.ts';
import { frameTime, type RenderFramesOptions, type RenderFramesResult } from '../src/render/frames.ts';
import { PreviewLane, PreviewLaneBusyError } from '../src/render/preview-lane.ts';
import { RenderError } from '../src/render/errors.ts';
import type { RenderCompositionOptions, RenderEngine, RenderResult } from '../src/render/renderer.ts';
import { buildTestCore, type TestCoreDeps } from './helpers/core-app.ts';
import { KeyCheckCache } from '../src/providers/key-check.ts';
import { MemoryVault } from '../src/secrets/vault.ts';
import { testDownloads } from './helpers/downloads.ts';
import { FONT } from './helpers/render-env.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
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

const ENV = ['FAKE_CLAUDE_VECTOR', 'FAKE_CLAUDE_VECTOR_DARK', 'FAKE_CLAUDE_NO_SCENES', 'FAKE_CLAUDE_SYMLINKS', 'FAKE_CLAUDE_SCENARIO', 'FAKE_CLAUDE_PROMPT_FILE', 'FAKE_CLAUDE_COMP_TAG', 'FAKE_CLAUDE_STRAY', 'FAKE_CLAUDE_DIRS', 'FAKE_CLAUDE_ALWAYS_INVALID', 'FAKE_CLAUDE_BRIDGE_CALLS', 'FAKE_CLAUDE_BRIDGE_LOG', 'FAKE_CLAUDE_TEXT', 'FAKE_CLAUDE_FONT', 'FAKE_CLAUDE_SEED_SNAPSHOT', 'FAKE_CLAUDE_EDIT_BG', 'FAKE_CLAUDE_EDIT_FORMAT'];

/** The server under test; `extra` adds deps (the final-wave wiring tests). */
async function boot(extra: Partial<TestCoreDeps> = {}) {
  app = await buildTestCore({ requireSandbox: false, workspace: ws, downloads: testDownloads(join(base, 'downloads')),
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
  await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
  expect((await app.inject({ method: 'PUT', url: '/api/formats', payload: { presets: PRESETS } })).statusCode).toBe(200);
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
    const j = ((await app.inject({ url: '/api/jobs' })).json() as JobSummary[]).find((x) => x.id === id);
    if (j && j.state !== 'queued' && j.state !== 'running') return j;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timeout waiting for the job');
}
async function create(formats: string[], o: { links?: Record<string, string>; durationSec?: number } = {}): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', payload: {
    title: 'Launch', generate: true, brief: { goal: 'g', message: '', formats, durationSec: o.durationSec ?? 4, assets: [], notes: '', ...(o.links ? { links: o.links } : {}) },
  } });
  expect(r.statusCode, r.body).toBe(201);
  const job = r.json().job as JobSummary;
  const done = await waitJob(job.id);
  expect(done.state, done.error).toBe('succeeded');
  return r.json().slug as string;
}
async function turn(slug: string, payload: object = {}): Promise<JobSummary> {
  const r = await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/turns`, payload });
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
const detail = async (slug: string) => (await app.inject({ url: `/api/projects/acme/creatives/${slug}` })).json() as CreativeDetail;
const systemTexts = async (slug: string) => (await store().readConversation(slug)).filter((e) => e.type === 'system').map((e) => (e as { text: string }).text);
async function render(slug: string, n: number, formats?: string[]) {
  const r = await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/versions/${n}/render`, payload: formats ? { formats } : {} });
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
    expect((await app.inject({ method: 'PUT', url: '/api/formats', payload: { presets: PRESETS } })).statusCode).toBe(200);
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
    expect((await app.inject({ url: '/api/approvals' })).json()).toEqual([]);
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
    const route = await app.inject({ url: `/api/projects/acme/creatives/${slug}/versions/1/storyboards/test-wide` });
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
    expect((await app.inject({ url: `/api/projects/acme/creatives/${slug}/versions/1/storyboards/test-wide` })).statusCode).toBe(200);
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
    const r = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', payload: {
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

describe('the draft of a change (server report of 2026-12-15)', { timeout: 120_000 }, () => {
  const seedDir = () => join(base, 'seed-seen');
  const clipsOf = (dir: string) => (JSON.parse(readFileSync(join(dir, 'composition.json'), 'utf8')) as { tracks: Array<{ clips: Array<{ id: string; props?: { text?: string } }> }> }).tracks.flatMap((t) => t.clips);

  it('a change starts with each target\'s delivery folder an exact copy of the base\'s composition, and the prompt says to edit it in place', async () => {
    process.env.FAKE_CLAUDE_TEXT = '1';
    process.env.FAKE_CLAUDE_FONT = FONT;
    const slug = await create(['test-wide', 'test-tall']);
    delete process.env.FAKE_CLAUDE_TEXT;
    delete process.env.FAKE_CLAUDE_FONT;
    const v1 = await versionOf(slug, 1);
    process.env.FAKE_CLAUDE_SEED_SNAPSHOT = seedDir();
    process.env.FAKE_CLAUDE_SCENARIO = 'composition_edit';
    process.env.FAKE_CLAUDE_EDIT_FORMAT = 'test-wide';
    await turn(slug, { text: 'A red background on the wide one' });
    // What the agent found when it started: the base's folders, byte for byte (the same composition hash).
    for (const f of ['test-wide', 'test-tall']) {
      expect((await readCompositionFolder(join(seedDir(), f))).hash).toBe(v1.compositions!.find((c) => c.format === f)!.hash);
    }
    const prompt = prompts().at(-1)!.prompt;
    expect(prompt).toContain(`- creatives/${slug}/outputs/v2/compositions/<format-id>/ already holds a draft for these formats (test-wide, test-tall): Motion Studio put there an exact copy of v1's composition`);
    expect(prompt).toContain('Work on it in place');
    expect(prompt).toContain('Never copy from the earlier versions\' folders');
    expect(prompt).toContain(`- Never write into the other \`creatives/${slug}/outputs/v*\` folders: they hold earlier versions.`);
  });

  it('the agent editing one file of the draft makes a version with only that change: the other layers and the other format stay as they were', async () => {
    process.env.FAKE_CLAUDE_TEXT = '1';
    process.env.FAKE_CLAUDE_FONT = FONT;
    const slug = await create(['test-wide', 'test-tall']);
    delete process.env.FAKE_CLAUDE_TEXT;
    delete process.env.FAKE_CLAUDE_FONT;
    const v1 = await versionOf(slug, 1);
    process.env.FAKE_CLAUDE_SCENARIO = 'composition_edit';
    process.env.FAKE_CLAUDE_EDIT_FORMAT = 'test-wide';
    await turn(slug, { text: 'A red background on the wide one' });
    const v2 = await versionOf(slug, 2);
    expect(v2).toMatchObject({ status: 'complete', problems: [] });
    const hash = (v: VersionEntry, f: string) => v.compositions!.find((c) => c.format === f)!.hash;
    expect(hash(v2, 'test-wide')).not.toBe(hash(v1, 'test-wide'));
    expect(hash(v2, 'test-tall')).toBe(hash(v1, 'test-tall'));
    // The text layer v1 had is still there, with its text: the agent did not rebuild the composition. Only the background changed.
    expect(clipsOf(compDir(slug, 2, 'test-wide')).find((c) => c.id === 'title')!.props!.text).toBe('Hello');
    const v1Wide = JSON.parse(readFileSync(join(compDir(slug, 1, 'test-wide'), 'composition.json'), 'utf8')) as Record<string, unknown>;
    expect(JSON.parse(readFileSync(join(compDir(slug, 2, 'test-wide'), 'composition.json'), 'utf8'))).toEqual({ ...v1Wide, background: '#ff0000' });
  });

  it('an agent that leaves the drafts as they are (e.g. a subtitles-only turn) makes no new version and no repair attempt', async () => {
    const slug = await create(['test-wide', 'test-tall']);
    const before = prompts().length;
    process.env.FAKE_CLAUDE_SCENARIO = 'ok';
    await turn(slug, { text: 'Add subtitles' });
    expect(prompts().length).toBe(before + 1);
    expect(prompts().at(-1)!.prompt).toContain('already holds a draft');
    expect(prompts().at(-1)!.prompt).toContain('- A turn that leaves these drafts exactly as they are (e.g. one that only calls a tool) makes no new version.');
    expect((await store().readVersions(slug)).map((v) => v.n)).toEqual([1]);
    expect(await systemTexts(slug)).toContain(t().jobs.noOutputChanged({ n: 1, brief: false }));
    // The unsaved folder (the drafts) is gone: the next turn takes v2 again.
    expect(existsSync(join(store().dir(slug), 'outputs', 'v2'))).toBe(false);
  });

  it('a base with problems whose drafts the agent leaves as they are: no repair attempt either (the drafts are not the agent\'s writes)', async () => {
    // A text clip with no font: v1 is incomplete after its repairs.
    process.env.FAKE_CLAUDE_TEXT = '1';
    const slug = await create(['test-wide']);
    delete process.env.FAKE_CLAUDE_TEXT;
    expect((await versionOf(slug, 1)).status).toBe('incomplete');
    const before = prompts().length;
    process.env.FAKE_CLAUDE_SCENARIO = 'ok';
    await turn(slug, { text: 'Add subtitles' });
    expect(prompts().length).toBe(before + 1);
    expect((await store().readVersions(slug)).map((v) => v.n)).toEqual([1]);
    expect(await systemTexts(slug)).toContain(t().jobs.noOutputChanged({ n: 1, brief: false }));
  });

  it('a regenerate turn is seeded too, and told to rework the draft rather than rebuild it from memory (review I2)', async () => {
    const slug = await create(['test-wide']);
    const v1 = await versionOf(slug, 1);
    process.env.FAKE_CLAUDE_SEED_SNAPSHOT = seedDir();
    await turn(slug, { formats: ['test-wide'] });
    expect((await readCompositionFolder(join(seedDir(), 'test-wide'))).hash).toBe(v1.compositions![0]!.hash);
    const prompt = prompts().at(-1)!.prompt;
    expect(prompt).toContain('already holds a draft for this format (test-wide)');
    expect(prompt).toContain('rework this draft (its assets are already here)');
  });

  it('a hard link planted in the base is detached first: the draft is still made (review M3)', async () => {
    const slug = await create(['test-wide']);
    const v1 = await versionOf(slug, 1);
    linkSync(join(compDir(slug, 1, 'test-wide'), 'composition.json'), join(store().dir(slug), 'work', 'second-name.json'));
    process.env.FAKE_CLAUDE_SEED_SNAPSHOT = seedDir();
    process.env.FAKE_CLAUDE_SCENARIO = 'composition_edit';
    await turn(slug, { text: 'Red' });
    expect((await readCompositionFolder(join(seedDir(), 'test-wide'))).hash).toBe(v1.compositions![0]!.hash);
    expect((await systemTexts(slug)).some((x) => x.includes('composition.json'))).toBe(true);
  });

  it('a base whose composition no longer has its recorded hash gets no draft for it; the others do (review M6)', async () => {
    const slug = await create(['test-wide', 'test-tall']);
    // Changed on disk after its version was saved: not carriable, so the agent builds it as before.
    writeFileSync(join(compDir(slug, 1, 'test-wide'), 'extra.txt'), 'changed later');
    process.env.FAKE_CLAUDE_SEED_SNAPSHOT = seedDir();
    await turn(slug, { text: 'Again' });
    expect(existsSync(join(seedDir(), 'test-wide'))).toBe(false);
    expect((await readCompositionFolder(join(seedDir(), 'test-tall'))).hash).toBe((await versionOf(slug, 1)).compositions!.find((c) => c.format === 'test-tall')!.hash);
    expect(prompts().at(-1)!.prompt).toContain('already holds a draft for this format (test-tall)');
  });

  it('a first generation has no draft', async () => {
    process.env.FAKE_CLAUDE_SEED_SNAPSHOT = seedDir();
    await create(['test-wide']);
    expect(existsSync(seedDir())).toBe(false);
    expect(prompts()[0]!.prompt).not.toContain('already holds a draft');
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
    const r = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', payload: {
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
    const link = await app.inject({ method: 'PUT', url: `/api/projects/acme/creatives/${slug}/links`, payload: { follower: 'test-wide-b', primary: 'test-wide' } });
    expect(link.statusCode, link.body).toBe(200);
    await turn(slug, { text: 'go' });
    const v2 = await versionOf(slug, 2);
    const wide = v2.compositions!.find((c) => c.format === 'test-wide')!;
    expect(v2.compositions!.find((c) => c.format === 'test-wide-b')).toEqual({ format: 'test-wide-b', dir: 'compositions/test-wide', hash: wide.hash, followsFormat: 'test-wide', problems: [] });
    expect(existsSync(compDir(slug, 2, 'test-wide-b'))).toBe(false);
    expect(prompts()[1]!.prompt).not.toContain('compositions/test-wide-b');
    // A format added to the brief that can follow: a version without the agent.
    const c = (await detail(slug)).creative;
    const put = await app.inject({ method: 'PUT', url: `/api/projects/acme/creatives/${slug}`, payload: { brief: { ...c.brief, formats: [...c.brief.formats, 'test-wide-c'] } } });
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
      card = ((await app.inject({ url: '/api/approvals' })).json() as ApprovalRequest[])[0];
      if (!card) await new Promise((r) => setTimeout(r, 20));
    }
    expect(card).toMatchObject({ kind: 'question', toolName: 'AskUserQuestion', questions: input.questions, detail: '' });
    const r = await app.inject({ method: 'POST', url: `/api/approvals/${card!.id}/answer`, payload: { answers: [{ selected: [0] }] } });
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
    const sock = new WebSocket(`${url.replace('http', 'ws')}/api/events`, { headers: { origin: url } });
    const events: ServerMessage[] = [];
    sock.on('message', (d) => events.push(JSON.parse(String(d)) as ServerMessage));
    await new Promise((r) => sock.once('open', r));
    const r = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', payload: {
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
      card = ((await app.inject({ url: '/api/approvals' })).json() as ApprovalRequest[]).find((a) => a.id !== not);
      if (!card) await new Promise((res) => setTimeout(res, 20));
    }
    expect(card).toBeDefined();
    return card!;
  }
  const answer = (card: ApprovalRequest) => app.inject({ method: 'POST', url: `/api/approvals/${card.id}/answer`, payload: { answers: [{ selected: [0] }] } });
  const cancel = async (job: JobSummary) => { await app.inject({ method: 'POST', url: `/api/jobs/${job.id}/cancel` }); return waitJob(job.id); };
  const compJson = (slug: string) => join(compDir(slug, 1, 'test-wide'), 'composition.json');
  const storyboard = (slug: string, format: string) => app.inject({ url: `/api/projects/acme/creatives/${slug}/versions/1/storyboards/${format}` });
  const preview = (slug: string, format: string) => app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/versions/1/preview-session`, payload: { format, parentOrigin: UI_ORIGIN } });

  it('broadcasts the checked format with its hash; its storyboard and live preview work before the version is recorded, the others do not', async () => {
    const w = await waiting(['test-wide', 'test-wide-b']);
    try {
      const ready = w.events.filter((e) => e.type === 'formatReady');
      expect(ready).toEqual([{ type: 'formatReady', jobId: w.job.id, project: 'acme', creative: w.slug, n: 1, format: 'test-wide', hash: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
      const hash = (ready[0] as { hash: string }).hash;
      // A window that connects now (a reload, a reconnection) gets the ready formats with its snapshot (review C).
      const address = app.server.address() as { port: number };
      const late = new WebSocket(`ws://127.0.0.1:${address.port}/api/events`, { headers: { origin: `http://127.0.0.1:${address.port}` } });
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
      expect((await app.inject({ url: `/api/projects/acme/creatives/${w.slug}/versions/2/storyboards/test-wide` })).statusCode).toBe(404);
      // The turn goes on and records v1 at the end, with the hash it announced.
      expect((await app.inject({ method: 'POST', url: `/api/approvals/${w.card.id}/answer`, payload: { answers: [{ selected: [0] }] } })).statusCode).toBe(200);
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
      const other = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', payload: { title: 'Other', generate: false, brief: { goal: 'g', message: '', formats: ['test-wide'], durationSec: 4, assets: [], notes: '' } } });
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
      const del = await app.inject({ method: 'DELETE', url: `/api/projects/acme/creatives/${w.slug}/versions/1/preview-session/${pv.json().token as string}` });
      expect(del.statusCode).toBe(404);
    } finally { w.close(); }
  });

  it('a stopped turn takes its formats back: nothing is served for them any more', async () => {
    const w = await waiting(['test-wide', 'test-wide-b']);
    try {
      expect(w.events.some((e) => e.type === 'formatReady')).toBe(true);
      expect((await app.inject({ method: 'POST', url: `/api/jobs/${w.job.id}/cancel` })).statusCode).toBe(200);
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
    const foreign = await app.inject({ method: 'POST', url, payload: { ...payload, parentOrigin: 'http://localhost:6000' } });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().code).toBe('preview-origin');
    expect((await app.inject({ method: 'POST', url, payload: { ...payload, format: 'nope' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: url.replace('/1/', '/9/'), payload })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url, payload: { ...payload, extra: 1 } })).statusCode).toBe(400);
    const r = await app.inject({ method: 'POST', url, payload });
    expect(r.statusCode, r.body).toBe(200);
    const s = r.json() as { url: string; origin: string; format: string; hash: string; width: number };
    const origin = ((await app.inject({ url: '/api/preview/origin' })).json() as { origin: string }).origin;
    expect(s.origin).toBe(origin);
    expect(s.url.startsWith(`${origin}/`)).toBe(true);
    expect(s.url).toContain(`mode=preview&parentOrigin=${encodeURIComponent(UI_ORIGIN)}`);
    expect(s).toMatchObject({ format: 'test-wide', width: 320, hash: (await versionOf(slug, 1)).compositions![0]!.hash });
    // A follower previews its primary's composition.
    const follower = await app.inject({ method: 'POST', url, payload: { ...payload, format: 'test-wide-b' } });
    expect(follower.json()).toMatchObject({ format: 'test-wide', hash: s.hash });
    // A composition changed after its version was saved is not previewed as that version.
    writeFileSync(join(compDir(slug, 1, 'test-wide'), 'extra.txt'), 'x');
    const changed = await app.inject({ method: 'POST', url, payload });
    expect(changed.statusCode).toBe(409);
  });

  it('a session can be ended early, only by its own creative and version (Task 8 fix I2)', async () => {
    const slug = await create(['test-wide']);
    const other = await create(['test-wide']);
    const mint = async (c: string) => (await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${c}/versions/1/preview-session`,
      payload: { format: 'test-wide', parentOrigin: UI_ORIGIN } })).json() as { url: string; token: string };
    const s = await mint(slug);
    expect(s.url).toContain(`/${s.token}/runtime/`);
    const page = async () => (await fetch(s.url)).status;
    expect(await page()).toBe(200);
    const del = (c: string, n: number | string, token = s.token, headers: Record<string, string> = {}) =>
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


describe('export of v2 versions', { timeout: 120_000 }, () => {
  it('renders a missing ★ render first, then copies; a rendered one is copied as it is', async () => {
    const slug = await create(['test-wide', 'test-still']);
    const prep = await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/export/prepare`, payload: { picks: { 'test-wide': 1 } } });
    expect(prep.statusCode, prep.body).toBe(200);
    const job = (prep.json() as { renders: Array<{ version: number; formats: string[]; job: JobSummary }> }).renders;
    expect(job.map((x) => [x.version, x.formats])).toEqual([[1, ['test-wide']]]);
    await waitJob(job[0]!.job.id);
    const dest = join(base, 'out');
    const r = await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/export`, payload: { destination: dest, picks: { 'test-wide': 1, 'test-still': 1 } } });
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json() as { files: string[]; rendered?: unknown };
    expect(body.rendered).toEqual([{ version: 1, formats: ['test-still'] }]);
    expect([...body.files].sort()).toEqual(['launch-test-still-v1.png', 'launch-test-wide-v1.mp4']);
    expect(fake.renders.map((x) => x.format.id)).toEqual(['test-wide', 'test-still']);
    // Again: everything is rendered, nothing is rendered twice.
    const again = await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/export`, payload: { destination: dest, picks: { 'test-wide': 1 } } });
    expect(again.statusCode, again.body).toBe(200);
    expect((again.json() as { rendered?: unknown }).rendered).toBeUndefined();
    expect(fake.renders).toHaveLength(2);
  });

  it('a render that fails: 409 export-render-failed, nothing copied', async () => {
    const slug = await create(['test-wide']);
    fake.fail['test-wide'] = 'boom';
    const dest = join(base, 'out2');
    const r = await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/export`, payload: { destination: dest, picks: { 'test-wide': 1 } } });
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('export-render-failed');
    expect(existsSync(dest)).toBe(false);
  });

  it('starFileMissing is for legacy files; an unrendered v2 ★ is notRendered, and a ★ may be picked on it', async () => {
    const slug = await create(['test-wide']);
    const star = async () => (await detail(slug)).formats!.find((f) => f.id === 'test-wide')!;
    expect(await star()).toMatchObject({ starFileMissing: false, starRender: 'notRendered', exportVersion: 1 });
    await render(slug, 1);
    expect(await star()).toMatchObject({ starFileMissing: false, starRender: 'rendered' });
    const out = (await versionOf(slug, 1)).outputs[0]!;
    rmSync(join(store().dir(slug), 'outputs', 'v1', out.file));
    expect(await star()).toMatchObject({ starFileMissing: false, starRender: 'notRendered' });
    // A later legacy version whose file is gone: missing, as in phase 9.
    await store().appendVersion(slug, { n: 2, commit: null, sessionId: null, status: 'complete', createdAt: new Date().toISOString(), request: 'r', problems: [], tools: [], renderCommand: null, basedOn: 1,
      outputs: [{ format: 'test-wide', file: 'test-wide.mp4', width: 320, height: 180, durationSec: 4, verified: true, preview: null, sha256: 'a'.repeat(64), problems: [] }] });
    expect(await star()).toMatchObject({ exportVersion: 2, starFileMissing: true, starRender: 'missing' });
    // A ★ pick on the unrendered v2 version is allowed (export renders it).
    const pick = await app.inject({ method: 'PUT', url: `/api/projects/acme/creatives/${slug}/export-picks`, payload: { format: 'test-wide', version: 1 } });
    expect(pick.statusCode, pick.body).toBe(200);
    expect(await star()).toMatchObject({ exportVersion: 1, starFileMissing: false, starRender: 'notRendered' });
  });
});

describe('units', () => {
  describe('drafts (server report of 2026-12-15)', () => {
    /** A creative folder with v1's composition of `test-wide` and `test-tall` (each a composition.json and an asset). */
    const creativeWithV1 = async () => {
      const dir = join(base, 'units-creative');
      const comps: Array<{ format: string; dir: string; hash: string }> = [];
      for (const f of ['test-wide', 'test-tall']) {
        const d = join(dir, 'outputs', 'v1', 'compositions', f);
        mkdirSync(join(d, 'assets'), { recursive: true });
        writeFileSync(join(d, 'composition.json'), JSON.stringify({ f }));
        writeFileSync(join(d, 'assets', 'a.txt'), `asset of ${f}`);
        comps.push({ format: f, dir: `compositions/${f}`, hash: (await readCompositionFolder(d)).hash });
      }
      return { dir, v1: { n: 1, compositions: comps, outputs: [], problems: [] } as unknown as VersionEntry };
    };
    const seed = async () => {
      const c = await creativeWithV1();
      const seeded = await seedTargets({ creativeDir: c.dir, n: 2, base: c.v1, targets: ['test-wide', 'test-tall'], editorCopies: [] });
      return { ...c, seeded, v2: join(c.dir, 'outputs', 'v2') };
    };

    it('slotUntouched: the drafts as seeded are untouched; empty folders too; any other change is the agent\'s write (review M6)', async () => {
      const { seeded, v2 } = await seed();
      expect([...seeded.keys()]).toEqual(['test-wide', 'test-tall']);
      expect(await slotUntouched(v2, seeded)).toBe(true);
      mkdirSync(join(v2, 'compositions', 'test-wide', '.claude', '.cc-writes'), { recursive: true });
      mkdirSync(join(v2, 'scratch'), { recursive: true });
      expect(await slotUntouched(v2, seeded)).toBe(true);
      // Without the seeds, the same folder holds files: written.
      expect(await slotUntouched(v2)).toBe(false);
    });
    it('slotUntouched: a draft replaced by a symlink, an extra file in a draft, a stray file next to compositions/, a removed draft are writes', async () => {
      const cases: Array<(v2: string, dir: string) => void> = [
        (v2, dir) => { rmSync(join(v2, 'compositions', 'test-wide'), { recursive: true }); symlinkSync(join(dir, 'outputs', 'v1', 'compositions', 'test-wide'), join(v2, 'compositions', 'test-wide')); },
        (v2) => writeFileSync(join(v2, 'compositions', 'test-tall', 'assets', 'more.txt'), 'x'),
        (v2) => writeFileSync(join(v2, 'notes.txt'), 'x'),
        (v2) => writeFileSync(join(v2, 'compositions', 'stray.json'), '{}'),
        (v2) => rmSync(join(v2, 'compositions', 'test-tall'), { recursive: true }),
      ];
      for (const [k, change] of cases.entries()) {
        const { seeded, v2, dir } = await seed();
        change(v2, dir);
        expect(await slotUntouched(v2, seeded), `case ${k}`).toBe(false);
        rmSync(dir, { recursive: true, force: true });
      }
    });
    it('seedTargets: a format whose copy fails has no draft, the others do; an unsafe compositions folder throws (review M4)', async () => {
      const c = await creativeWithV1();
      // The base's asset is no longer the recorded one: test-wide cannot be copied.
      writeFileSync(join(c.dir, 'outputs', 'v1', 'compositions', 'test-wide', 'assets', 'a.txt'), 'changed');
      const seeded = await seedTargets({ creativeDir: c.dir, n: 2, base: c.v1, targets: ['test-wide', 'test-tall'], editorCopies: [] });
      expect([...seeded.keys()]).toEqual(['test-tall']);
      expect(existsSync(join(c.dir, 'outputs', 'v2', 'compositions', 'test-wide'))).toBe(false);
      // outputs/v3/compositions is a link elsewhere: never followed, the turn fails.
      mkdirSync(join(c.dir, 'outputs', 'v3'), { recursive: true });
      mkdirSync(join(base, 'elsewhere'), { recursive: true });
      symlinkSync(join(base, 'elsewhere'), join(c.dir, 'outputs', 'v3', 'compositions'));
      await expect(seedTargets({ creativeDir: c.dir, n: 3, base: c.v1, targets: ['test-tall'], editorCopies: [] })).rejects.toThrow();
      expect(readdirSync(join(base, 'elsewhere'))).toEqual([]);
    });
  });
  it('the startup sweep removes old storyboard temp folders only', async () => {
    const pdir = mkdtempSync(join(tmpdir(), 'ms-test-sb-sweep-'));
    try {
      const v = join(pdir, '.studio', 'cache', 'storyboards', 'c1', 'v2');
      for (const name of ['test-wide.0123456789ab.tmp', 'test-wide', 'test-wide.tmp', 'test-tall.ffffffffffff.tmp']) mkdirSync(join(v, name), { recursive: true });
      const later = Date.now() + 11 * 60_000;
      expect((await sweepStoryboardTemps(pdir, { now: later })).sort()).toEqual(['c1/v2/test-tall.ffffffffffff.tmp', 'c1/v2/test-wide.0123456789ab.tmp']);
      expect(readdirSync(v).sort()).toEqual(['test-wide', 'test-wide.tmp']);
      mkdirSync(join(v, 'x.0123456789ab.tmp'));
      expect(await sweepStoryboardTemps(pdir)).toEqual([]); // too recent: may be written right now
    } finally {
      rmSync(pdir, { recursive: true, force: true });
    }
  });

  it('storyboard plan and frame times', () => {
    expect(storyboardPlan({ duration: 0, fps: 30, scenes: [] })).toEqual([{ t: 0, kind: 'poster' }]);
    expect(storyboardPlan({ duration: 0.5, fps: 30, scenes: [{ id: 'b', start: 0.2, duration: 0.3 }, { id: 'a', start: 0, duration: 0.2 }] }))
      .toEqual([{ t: 0, kind: 'scene', scene: 'a' }, { t: 0.2, kind: 'scene', scene: 'b' }, { t: 7 / 30, kind: 'poster' }]);
    // Decision 1040: the poster is the middle of the video (its first second looks alike in every variant), on a frame.
    expect(storyboardPlan({ duration: 6, fps: 30, scenes: [] })).toEqual([{ t: 3, kind: 'poster' }]);
    expect(storyboardPlan({ duration: 1, fps: 24, scenes: [] })).toEqual([{ t: 12 / 24, kind: 'poster' }]);
    expect(storyboardPlan({ duration: 0.1, fps: 30, scenes: [] })).toEqual([{ t: 1 / 30, kind: 'poster' }]);
    expect(frameTime({ duration: 2, fps: 30 }, 5)).toBeCloseTo(59 / 30);
    expect(frameTime({ duration: 2, fps: 30 }, 1)).toBe(1);
    expect(frameTime({ duration: 0, fps: 30 }, 3)).toBe(0);
  });

  it('the preview lane is bounded: slots, a short queue, refusal beyond it, aborted waiters leave', async () => {
    const lane = new PreviewLane({ slots: 1, maxWaiting: 1 });
    let release!: () => void;
    const first = lane.run(() => new Promise<string>((r) => { release = () => r('a'); }));
    const ctl = new AbortController();
    const waiting = lane.run(async () => 'b', ctl.signal);
    await expect(lane.run(async () => 'c')).rejects.toBeInstanceOf(PreviewLaneBusyError);
    ctl.abort(new Error('gone'));
    await expect(waiting).rejects.toThrow('gone');
    const third = lane.run(async () => 'd');
    release();
    expect(await first).toBe('a');
    expect(await third).toBe('d');
    expect(lane.load).toEqual({ active: 0, waiting: 0 });
  });

  it('acceptedDurationsOf: only a duration the user chose in the editor, recorded, clean, and only while the brief is unchanged (decisions log 270)', () => {
    const entry = (format: string, o: { problems?: string[]; userDuration?: { durationSec: number; briefDurationSec: number }; followsFormat?: string } = {}) =>
      ({ format, dir: `compositions/${format}`, hash: 'a'.repeat(64), problems: o.problems ?? [], ...(o.userDuration ? { userDuration: o.userDuration } : {}), ...(o.followsFormat ? { followsFormat: o.followsFormat } : {}) });
    const version = (compositions: unknown[], origin?: 'editor') => ({ n: 3, commit: null, sessionId: null, status: 'complete', createdAt: '2026-10-13T10:00:00.000Z', request: 'r', outputs: [], problems: [], tools: [], renderCommand: null, basedOn: 2, compositions, ...(origin ? { origin } : {}) }) as unknown as VersionEntry;
    // An agent version at 10 s, the brief since changed to 6 s: nothing recorded, so nothing accepted (flagged again).
    expect(acceptedDurationsOf(version([entry('test-wide')]), ['test-wide'], PRESETS, 6).size).toBe(0);
    // An editor version that chose 7 s against a 4 s brief: accepted while the brief still says 4 s.
    const edited = version([entry('test-wide', { userDuration: { durationSec: 7, briefDurationSec: 4 } }), entry('test-wide-b', { problems: ['p'], userDuration: { durationSec: 7, briefDurationSec: 4 } }), entry('test-short', { followsFormat: 'test-wide', userDuration: { durationSec: 7, briefDurationSec: 4 } })], 'editor');
    expect([...acceptedDurationsOf(edited, ['test-wide', 'test-wide-b', 'test-short', 'missing'], PRESETS, 4)]).toEqual([['test-wide', 7]]);
    // The brief changed since (to 6 s, or to 7 s itself): the choice no longer holds.
    expect(acceptedDurationsOf(edited, ['test-wide'], PRESETS, 6).size).toBe(0);
    expect(acceptedDurationsOf(edited, ['test-wide'], PRESETS, 7).size).toBe(0);
    expect(acceptedDurationsOf(edited, ['test-wide'], PRESETS, null).size).toBe(0);
    expect(acceptedDurationsOf(undefined, ['test-wide'], PRESETS, 4).size).toBe(0);
  });

  it('an old store composition with an HTML/CSS device frame layer still validates (decision 803)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ms-test-comp-'));
    try {
      // The frame layer is a real clip of a visual track, so the check reads and validates it (not an orphan file).
      mkdirSync(join(dir, 'layers'));
      writeFileSync(join(dir, 'layers', 'device-frame.html'), '<!doctype html><html><body><div style="border-radius:40px;border:12px solid #222;width:160px;height:300px"></div></body></html>');
      const frame = { id: 'frame', type: 'html', src: 'layers/device-frame.html', start: 0, duration: 2, props: { x: 0, y: 0, width: 320, height: 180 } };
      writeFileSync(join(dir, 'composition.json'), JSON.stringify({ $schema: 'motion-studio/composition@1', width: 320, height: 180, fps: 30, duration: 2, background: '#000000', fonts: [], scenes: [], tracks: [{ id: 'visual', kind: 'visual', clips: [frame] }] }));
      await writeNormalized(dir);
      expect(JSON.parse(readFileSync(join(dir, 'composition.json'), 'utf8')).tracks[0].clips.map((c: { src?: string }) => c.src)).toEqual(['layers/device-frame.html']);
      const r = await checkComposition(dir, 'test-wide', PRESETS[0]!, 2);
      expect(r.problems).toEqual([]);
      expect(r.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names equal after NFC are a clear problem; links are refused; the json is normalised after the agent', async () => {
    expect(folderProblem(new CompositionFolderError('ambiguous', 'assets/é.png')).key).toBe('composition.ambiguousNames');
    const dir = mkdtempSync(join(tmpdir(), 'ms-test-comp-'));
    try {
      const preset = PRESETS[0]!;
      writeFileSync(join(dir, 'composition.json'), JSON.stringify({ $schema: 'motion-studio/composition@1', width: 320, height: 180, fps: 30, duration: 2, background: '#000000', fonts: [], scenes: [], tracks: [] }));
      await writeNormalized(dir);
      expect(JSON.parse(readFileSync(join(dir, 'composition.json'), 'utf8')).scenes).toEqual([{ id: 'scene-1', start: 0, duration: 2 }]);
      expect((await checkComposition(dir, 'test-wide', preset, 2)).ok).toBe(true);
      // Far from the brief's duration: a problem (the phase 8 rule).
      expect((await checkComposition(dir, 'test-wide', preset, 10)).problems.map((p) => p.key)).toEqual(['composition.durationOffBrief']);
      // A duration the base accepted (a direct edit's) is not off the brief while it is kept; another one is (decisions log 262).
      expect((await checkComposition(dir, 'test-wide', preset, 10, 2)).ok).toBe(true);
      expect((await checkComposition(dir, 'test-wide', preset, 10, 3)).problems.map((p) => p.key)).toEqual(['composition.durationOffBrief']);
      // No brief duration (a direct save): never checked.
      expect((await checkComposition(dir, 'test-wide', preset, null)).ok).toBe(true);
      mkdirSync(join(dir, 'layers'));
      writeFileSync(join(dir, 'layers', 'x.html'), '<script>new Worker("w.js")</script>');
      const warned = await checkComposition(dir, 'test-wide', preset, 2);
      expect(warned.ok).toBe(true);
      expect(warned.warnings.map((w) => w.key)).toContain('composition.layerWorker');
      symlinkSync('/etc/hosts', join(dir, 'assets-link'));
      const linked = await checkComposition(dir, 'test-wide', preset, 2);
      expect(linked).toMatchObject({ ok: false, hash: null });
      expect(linked.problems.map((p) => p.key)).toEqual(['composition.folderUnreadable']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('review fixes (Task 5b)', { timeout: 150_000 }, () => {
  it('I1: pin frames go to the protected cache through real folders and a fresh temp, never through a planted link', async () => {
    const slug = await create(['test-wide']);
    const pins = [{ format: 'test-wide', x: 0.5, y: 0.5, timeSec: 1 }];
    const cache = join(projectDir(), '.studio', 'cache', 'pin-frames', slug);
    // v2: a normal pinned turn.
    await turn(slug, { text: 'bigger', pins });
    const frame = join(cache, 'v2', '2-1.jpg');
    expect(lstatSync(frame).isFile()).toBe(true);
    expect(prompts()[1]!.prompt).toContain(`.studio/cache/pin-frames/${slug}/v2/2-1.jpg`);
    expect(existsSync(join(store().dir(slug), 'work', '.feedback'))).toBe(false);
    // v3: its folder is a link to another folder: nothing is written there, no attachment.
    const outside = mkdtempSync(join(tmpdir(), 'ms-test-outside-'));
    try {
      symlinkSync(outside, join(cache, 'v3'));
      await turn(slug, { text: 'again', pins });
      expect(readdirSync(outside)).toEqual([]);
      expect(prompts()[2]!.prompt).not.toContain('pin-frames');
      // v4: a link planted at the file's own name is replaced as an entry; its target is untouched.
      mkdirSync(join(cache, 'v4'));
      writeFileSync(join(outside, 'victim.txt'), 'keep');
      symlinkSync(join(outside, 'victim.txt'), join(cache, 'v4', '4-1.jpg'));
      await turn(slug, { text: 'once more', pins });
      expect(readFileSync(join(outside, 'victim.txt'), 'utf8')).toBe('keep');
      expect(lstatSync(join(cache, 'v4', '4-1.jpg')).isFile()).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('T10: a range ending at the duration of a composition never rendered gets its end frame, grabbed at the last frame', async () => {
    const slug = await create(['test-wide']);
    const c = JSON.parse(readFileSync(join(store().dir(slug), 'outputs', 'v1', 'compositions', 'test-wide', 'composition.json'), 'utf8')) as { duration: number; fps: 24 | 25 | 30 | 50 | 60 };
    expect(renderState((await store().readVersions(slug))[0]!, 'test-wide')).not.toBe('rendered');
    const before = fake.frames.length;
    await turn(slug, { text: 'end', pins: [{ format: 'test-wide', x: 0.5, y: 0.5, timeSec: 1, range: { start: 1, end: c.duration } }] });
    // The pin frames are single-time grabs (a storyboard asks for several times at once, and may land meanwhile).
    const asked = fake.frames.slice(before).filter((o) => o.imageFormat === 'jpeg' && o.times.length === 1).map((o) => o.times[0]!);
    expect(asked[0]).toBe(frameTime(c, 1));
    // The end: the last frame, never the duration itself.
    expect(asked[1]).toBeCloseTo(c.duration - 1 / c.fps, 6);
    const cache = join(projectDir(), '.studio', 'cache', 'pin-frames', slug, 'v2');
    expect(readdirSync(cache).filter((f) => f.endsWith('.jpg')).sort()).toEqual(['2-1.jpg', '2-1e.jpg']);
  });

  it('I2: an export waits for a render job of other formats, then renders its own', async () => {
    const slug = await create(['test-wide', 'test-still']);
    let release!: () => void;
    fake.gate = new Promise((r) => { release = r; });
    const reel = await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/versions/1/render`, payload: { formats: ['test-wide'] } });
    expect(reel.statusCode).toBe(202);
    const prep = await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/export/prepare`, payload: { picks: { 'test-still': 1 } } });
    // A follow-up job for the still is queued behind the running one (I3): it covers the export's formats.
    const prepared = (prep.json() as { renders: Array<{ covers: boolean; job: { formats?: string[]; state: string } }> }).renders[0]!;
    expect(prepared.covers).toBe(true);
    expect(prepared.job).toMatchObject({ formats: ['test-still'], state: 'queued' });
    const exp = app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/export`, payload: { destination: join(base, 'out'), picks: { 'test-still': 1 } } });
    await new Promise((r) => setTimeout(r, 300));
    release();
    fake.gate = null;
    const r = await exp;
    expect(r.statusCode, r.body).toBe(200);
    expect(fake.renders.map((x) => x.format.id)).toEqual(['test-wide', 'test-still']);
    expect((r.json() as { files: string[] }).files).toEqual(['launch-test-still-v1.png']);
  });

  it('I2: an export does not copy a render it just made that has problems; once the user ticks it again, it is copied', async () => {
    const slug = await create(['test-wide', 'test-tiny']);
    const picks = { 'test-wide': 1, 'test-tiny': 1 };
    const first = await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/export`, payload: { destination: join(base, 'out1'), picks } });
    expect(first.statusCode, first.body).toBe(200);
    const r1 = first.json() as { files: string[]; skipped: string[]; excluded: Array<{ format: string; version: number; problems: string[]; issues: Array<{ code: string }> }> };
    expect(r1.files).toEqual(['launch-test-wide-v1.mp4']);
    // Stated apart, with its problems and their codes (P2): never a silent exclusion, never mixed with missing files.
    expect(r1.skipped).toEqual([]);
    expect(r1.excluded).toEqual([{ format: 'test-tiny', version: 1, problems: [expect.any(String)], issues: [{ code: 'tooLarge', params: { size: expect.any(Number), max: 0.00001 } }] }]);
    // The render with problems is now on record: a second export (the row ticked again) copies it.
    const again = await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/export`, payload: { destination: join(base, 'out2'), picks: { 'test-tiny': 1 } } });
    expect(again.statusCode, again.body).toBe(200);
    expect((again.json() as { files: string[] }).files).toEqual(['launch-test-tiny-v1.mp4']);
    // Only the problem render, made now: nothing exported, a localized 409 naming the problem.
    const slug2 = await create(['test-tiny']);
    const only = await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug2}/export`, payload: { destination: join(base, 'out3'), picks: { 'test-tiny': 1 } } });
    expect(only.statusCode).toBe(409);
    expect(only.json()).toMatchObject({ code: 'export-render-problems' });
  });

  it('I3: a composition turn never shows the agent a render command, even from a legacy base', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', payload: {
      title: 'Old', generate: false, brief: { goal: 'g', message: '', formats: ['test-wide'], durationSec: 4, assets: [], notes: '' } } });
    const slug = r.json().slug as string;
    await store().appendVersion(slug, { n: 1, commit: null, sessionId: 's1', status: 'complete', createdAt: new Date().toISOString(), request: 'r', problems: [], tools: ['remotion'],
      renderCommand: 'npx remotion render Main outputs/v1/test-wide.mp4', basedOn: null,
      outputs: [{ format: 'test-wide', file: 'test-wide.mp4', width: 320, height: 180, durationSec: 4, verified: true, preview: null, sha256: 'b'.repeat(64), problems: [] }] });
    const c = (await detail(slug)).creative;
    await app.inject({ method: 'PUT', url: `/api/projects/acme/creatives/${slug}`, payload: { brief: { ...c.brief, formats: ['test-wide', 'test-tall'] } } });
    await turn(slug, {});
    const p = prompts()[0]!.prompt;
    const request = p.slice(p.indexOf('## Request\n') + 11, p.indexOf('\n\n', p.indexOf('## Request\n')));
    expect(request).toContain('test-tall');
    expect(request).not.toMatch(/render|remotion|npx|renderCommand/i);
    expect((await versionOf(slug, 2)).request).not.toMatch(/render|remotion/i);
  });

  it('stray removal never follows links the agent planted', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'ms-test-outside-'));
    try {
      writeFileSync(join(outside, 'keep.txt'), 'keep');
      process.env.FAKE_CLAUDE_SYMLINKS = JSON.stringify([['x', outside], ['compositions/test-tall', outside]]);
      const slug = await create(['test-wide']);
      expect(readdirSync(outside)).toEqual(['keep.txt']);
      expect(readdirSync(join(store().dir(slug), 'outputs', 'v1')).sort()).toEqual(['compositions', 'manifest.json']);
      expect(readdirSync(join(store().dir(slug), 'outputs', 'v1', 'compositions'))).toEqual(['test-wide']);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('the agent\'s original is kept before normalising, and validate_composition reports the final hash', async () => {
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    bridge.setOrigin(url);
    const log = join(base, 'bridge.jsonl');
    process.env.FAKE_CLAUDE_NO_SCENES = '1';
    process.env.FAKE_CLAUDE_BRIDGE_LOG = log;
    process.env.FAKE_CLAUDE_BRIDGE_CALLS = JSON.stringify([['validate_composition', { format: 'test-wide' }]]);
    const slug = await create(['test-wide']);
    const v1 = await versionOf(slug, 1);
    const call = JSON.parse(readFileSync(log, 'utf8').trim()) as { body: { formats: Array<{ hash: string }> } };
    expect(call.body.formats[0]!.hash).toBe(v1.compositions![0]!.hash);
    const original = JSON.parse(readFileSync(join(projectDir(), '.studio', 'cache', 'agent-originals', slug, 'v1', 'test-wide.json'), 'utf8'));
    expect(original.scenes).toEqual([]);
    expect(JSON.parse(readFileSync(join(compDir(slug, 1, 'test-wide'), 'composition.json'), 'utf8')).scenes).toHaveLength(1);
  });

  it('a linked target composition folder is refused without following it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ms-test-linked-'));
    try {
      const outside = join(root, 'outside');
      mkdirSync(outside);
      writeFileSync(join(outside, 'composition.json'), '{"secret": true}');
      const versionDir = join(root, 'creative', 'outputs', 'v1');
      mkdirSync(join(versionDir, 'compositions'), { recursive: true });
      symlinkSync(outside, join(versionDir, 'compositions', 'test-wide'));
      const r = await checkTargets({ versionDir, targets: ['test-wide'], presets: PRESETS, briefDurationSec: null, locale: 'en' });
      expect(r.checks).toEqual([]);
      expect(r.problems).toHaveLength(1);
      expect(r.problems[0]).toContain('cannot be read safely');
      expect(r.problems[0]).not.toContain('outside');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('signed URLs: bound to the path, refused once expired, compared in constant time', () => {
    let now = 1_000;
    const s = new UrlSigner(500, () => now);
    const { url, expiresAt } = s.sign('/a/b/f-0.jpg');
    const token = new URLSearchParams(url.split('?')[1]).get('s');
    expect(expiresAt).toBe(1_500);
    expect(s.verify('/a/b/f-0.jpg', token)).toBe(true);
    expect(s.verify('/a/b/f-1.jpg', token)).toBe(false);
    expect(s.verify('/a/b/f-0.jpg', undefined)).toBe(false);
    expect(new UrlSigner(500, () => now).verify('/a/b/f-0.jpg', token)).toBe(false); // another process key
    now = 1_500;
    expect(s.verify('/a/b/f-0.jpg', token)).toBe(false);
  });

  it('creative files are same-origin resources too (CORP)', async () => {
    const slug = await create(['test-wide']);
    const r = await app.inject({ url: `/api/projects/acme/creatives/${slug}/files/outputs/v1/manifest.json` });
    expect(r.statusCode).toBe(200);
    expect(r.headers['cross-origin-resource-policy']).toBe('same-origin');
  });
});
