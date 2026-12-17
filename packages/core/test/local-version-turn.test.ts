// @vitest-environment node
/**
 * Server phase 7, Task 5: a version pushed from a person's Claude Code (`origin: 'local'`, `author`) is built on like an editor
 * version: the next agent turn gets `work/editor/<format>/` and a prompt line naming the author.
 */
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FormatPreset, JobSummary, VersionEntry } from '@motion-studio/shared';
import { AppConfigStore } from '../src/app-config.ts';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { AgentBridge } from '../src/bridge/bridge.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { Git } from '../src/git.ts';
import { buildTestCore } from './helpers/core-app.ts';
import { testDownloads } from './helpers/downloads.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PRESETS: FormatPreset[] = [{ id: 'test-wide', channel: 'Test', name: 'Wide', width: 320, height: 180, kind: 'video', extensions: ['mp4'] }];
const ENV = ['FAKE_CLAUDE_SCENARIO', 'FAKE_CLAUDE_PROMPT_FILE'];

let base: string;
let ws: string;
let app: FastifyInstance;
let promptFile: string;

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'ms-test-local-turn-'));
  ws = join(base, 'ws');
  app = await buildTestCore({ requireSandbox: false, workspace: ws, downloads: testDownloads(join(base, 'downloads')),
    sandbox: async () => ({ available: false, reason: 'test' }),
    appConfig: new AppConfigStore(join(base, 'config')), git: new Git(),
    runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
    uiOrigins: () => [], bridge: new AgentBridge(), mcpCommand: [process.execPath, '-e', ''],
  });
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

const store = () => new CreativeStore(join(ws, 'acme'));
async function waitJob(id: string): Promise<JobSummary> {
  for (let i = 0; i < 3000; i++) {
    const j = ((await app.inject({ url: '/api/jobs' })).json() as JobSummary[]).find((x) => x.id === id);
    if (j && j.state !== 'queued' && j.state !== 'running') return j;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timeout waiting for the job');
}
async function create(): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', payload: {
    title: 'Launch', generate: true, brief: { goal: 'g', message: '', formats: ['test-wide'], durationSec: 4, assets: [], notes: '' },
  } });
  expect(r.statusCode, r.body).toBe(201);
  const done = await waitJob((r.json().job as JobSummary).id);
  expect(done.state, done.error).toBe('succeeded');
  return r.json().slug as string;
}
async function turn(slug: string): Promise<string> {
  const r = await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/turns`, payload: { text: 'louder' } });
  expect(r.statusCode, r.body).toBe(202);
  const done = await waitJob((r.json() as JobSummary).id);
  expect(done.state, done.error).toBe('succeeded');
  return (JSON.parse(readFileSync(promptFile, 'utf8').trim().split('\n').at(-1)!) as { prompt: string }).prompt;
}
/** What a sync records: version `n` is a copy of the latest one, made by `origin` (the composition files are carried as they are). */
async function record(slug: string, n: number, over: Partial<VersionEntry>): Promise<void> {
  const prev = (await store().readVersions(slug)).find((v) => v.n === n - 1)!;
  cpSync(join(store().dir(slug), 'outputs', `v${n - 1}`), join(store().dir(slug), 'outputs', `v${n}`), { recursive: true });
  await store().appendVersion(slug, { ...prev, n, basedOn: n - 1, ...over });
}

describe('a local version as the base of an agent turn', { timeout: 120_000 }, () => {
  it('gets work/editor/<format>/ and a prompt line naming the author', async () => {
    const slug = await create();
    await record(slug, 2, { origin: 'local', author: 'Ada', request: 'tighter intro' });
    const prompt = await turn(slug);
    expect(existsSync(join(store().dir(slug), 'work', 'editor', 'test-wide', 'composition.json'))).toBe(true);
    expect(prompt).toContain('v2 was made by Ada with Claude Code on their computer: tighter intro. Build on v2; keep those changes unless the user asks to change them.');
    expect(prompt).not.toContain('direct edits by the user:');
    expect(prompt).toContain(`creatives/${slug}/work/editor/<format-id>/`);
  });

  it('a version saved from a remote MCP draft (origin mcp) is named the same way, through the connector', async () => {
    const slug = await create();
    await record(slug, 2, { origin: 'mcp', author: 'Ada', request: 'tighter intro' });
    const prompt = await turn(slug);
    expect(existsSync(join(store().dir(slug), 'work', 'editor', 'test-wide', 'composition.json'))).toBe(true);
    expect(prompt).toContain('v2 was made by Ada with their own Claude, through the Motion Studio connector: tighter intro. Build on v2; keep those changes unless the user asks to change them.');
  });

  it('a chain mixing editor and local versions lists each line, oldest first', async () => {
    const slug = await create();
    await record(slug, 2, { origin: 'editor', request: 'bigger title' });
    await record(slug, 3, { origin: 'local', author: 'Ada', request: 'tighter intro' });
    const prompt = await turn(slug);
    const editor = prompt.indexOf('v2 contains direct edits by the user: bigger title. Build on v2; keep those edits unless the user asks to change them.');
    const local = prompt.indexOf('v3 was made by Ada with Claude Code on their computer: tighter intro. Build on v3; keep those changes unless the user asks to change them.');
    expect(editor).toBeGreaterThan(-1);
    expect(local).toBeGreaterThan(editor);
  });

  it('the turn after the agent\'s own version leaves no work/editor/', async () => {
    const slug = await create();
    await record(slug, 2, { origin: 'local', author: 'Ada', request: 'tighter intro' });
    await turn(slug);
    const prompt = await turn(slug);
    expect(existsSync(join(store().dir(slug), 'work', 'editor'))).toBe(false);
    expect(prompt).not.toContain('with Claude Code on their computer');
  });
});
