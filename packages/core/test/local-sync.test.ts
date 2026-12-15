// @vitest-environment node
/**
 * Server phase 7, Task 4: `POST /api/projects/:slug/sync` turns a commit pushed to the project's quarantine repository into
 * a version (`origin: 'local'`), checked like an agent turn. The quarantine repository is the real GitGateway's (objects
 * borrowed from the project); the platform's side (`pluginSync`) is a fake: the person is Ada, every lock is free.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messages, type FormatPreset, type JobSummary, type VersionEntry } from '@motion-studio/shared';
import { AppConfigStore } from '../src/app-config.ts';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { AgentBridge } from '../src/bridge/bridge.ts';
import { readCompositionFolder } from '../src/compositions/composition-files.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { CreativeTurnService } from '../src/creatives/creative-turns.ts';
import { CodedError } from '../src/workspace-store.ts';
import type { PluginSync } from '../src/creatives/local-sync.ts';
import { Git } from '../src/git.ts';
import { hardenedGitEnv } from '../src/git-safety.ts';
import { currentLocale } from '../src/i18n.ts';
import { GitGateway } from '../src/platform/git-gateway.ts';
import { buildTestCore } from './helpers/core-app.ts';
import { testDownloads } from './helpers/downloads.ts';

const exec = promisify(execFile);
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const TOKEN = 'de'.repeat(32);
const H = { 'x-motion-studio-ui': TOKEN };
const PRESETS: FormatPreset[] = [
  { id: 'test-wide', channel: 'Test', name: 'Wide', width: 320, height: 180, kind: 'video', extensions: ['mp4'] },
  { id: 'test-tall', channel: 'Test', name: 'Tall', width: 180, height: 320, kind: 'video', extensions: ['mp4'] },
];
const WS = '00000000-0000-4000-8000-000000000001';
const ENV = ['FAKE_CLAUDE_SCENARIO', 'FAKE_CLAUDE_PROMPT_FILE'];

let base: string;
let ws: string;
let app: FastifyInstance;
let gateway: GitGateway;
let calls: { released: Array<[string, string[]]>; synced: Array<[string, unknown]>; writable: Array<[string, string[]]>; notLocked: Array<[string, string[]]> };

const projectDir = () => join(ws, 'acme');
const store = () => new CreativeStore(projectDir());
const incoming = () => gateway.incomingDir(WS, 'acme');
const s = () => messages(currentLocale()).sync;

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'ms-test-local-sync-'));
  ws = join(base, 'ws');
  gateway = new GitGateway(join(base, 'data'), () => {});
  calls = { released: [], synced: [], writable: [], notLocked: [] };
  const plugin: PluginSync = {
    incomingDir: (slug) => gateway.incomingDir(WS, slug),
    person: () => ({ name: 'Ada', email: 'ada@example.com' }),
    assertWritable: (project, scopes) => { calls.writable.push([project, scopes]); },
    assertNotLocked: (project, scopes) => { calls.notLocked.push([project, scopes]); },
    released: (project, scopes) => { calls.released.push([project, scopes]); },
    done: (project, ref) => gateway.deleteIncoming(WS, project, ref),
    synced: (project, details) => { calls.synced.push([project, details]); },
  };
  app = await buildTestCore({ requireSandbox: false, workspace: ws, downloads: testDownloads(join(base, 'downloads')),
    sandbox: async () => ({ available: false, reason: 'test' }),
    appConfig: new AppConfigStore(join(base, 'config')), git: new Git(),
    runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
    uiOrigins: () => [], bridge: new AgentBridge(), mcpCommand: [process.execPath, '-e', ''], pluginSync: plugin,
  });
  await app.inject({ method: 'POST', url: '/api/projects', headers: H, payload: { name: 'Acme' } });
  expect((await app.inject({ method: 'PUT', url: '/api/formats', headers: H, payload: { presets: PRESETS } })).statusCode).toBe(200);
  process.env.FAKE_CLAUDE_PROMPT_FILE = join(base, 'prompts.jsonl');
  process.env.FAKE_CLAUDE_SCENARIO = 'composition';
  await gateway.ensureIncoming(WS, 'acme', projectDir());
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const k of ENV) delete process.env[k];
  await app?.close();
  rmSync(base, { recursive: true, force: true });
});

async function waitJob(id: string, done = (j: JobSummary) => j.state !== 'queued' && j.state !== 'running'): Promise<JobSummary> {
  for (let i = 0; i < 3000; i++) {
    const j = ((await app.inject({ url: '/api/jobs', headers: H })).json() as JobSummary[]).find((x) => x.id === id);
    if (j && done(j)) return j;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timeout waiting for the job');
}
/** A creative at v1 (a composition per format, written by the fake agent). */
async function create(formats = ['test-wide']): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', headers: H, payload: {
    title: 'Launch', generate: true, brief: { goal: 'g', message: '', formats, durationSec: 4, assets: [], notes: '' },
  } });
  expect(r.statusCode, r.body).toBe(201);
  const done = await waitJob((r.json().job as JobSummary).id);
  expect(done.state, done.error).toBe('succeeded');
  return r.json().slug as string;
}

const gitP = async (args: string[], cwd = projectDir()) => (await exec('git', args, { cwd, env: hardenedGitEnv(cwd) })).stdout.trim();
const head = () => gitP(['rev-parse', 'HEAD']);
const versions = (slug: string): Promise<VersionEntry[]> => store().readVersions(slug);
const v1Composition = (slug: string, format = 'test-wide') => JSON.parse(readFileSync(join(store().dir(slug), 'outputs', 'v1', 'compositions', format, 'composition.json'), 'utf8')) as Record<string, unknown> & { tracks: Array<{ clips: Array<{ props: Record<string, unknown> }> }> };
const refThere = async (ref: string) => exec('git', ['--git-dir', incoming(), 'rev-parse', '--verify', '--quiet', ref], { env: hardenedGitEnv() }).then(() => true, () => false);

/**
 * What the plugin does: a clone of the project at its HEAD (its sources: `outputs/` is not in git), the changes (`null` deletes, `{ link }` a symlink), one commit
 * by the person, pushed to `refs/incoming/<uuid>` of the quarantine repository.
 */
async function pushChanges(files: Record<string, string | null | { link: string }>): Promise<{ base: string; commit: string; ref: string }> {
  const clone = mkdtempSync(join(base, 'clone-'));
  const env = { ...hardenedGitEnv(), GIT_AUTHOR_NAME: 'Ada', GIT_AUTHOR_EMAIL: 'ada@example.com', GIT_COMMITTER_NAME: 'Ada', GIT_COMMITTER_EMAIL: 'ada@example.com' };
  await exec('git', ['clone', '-q', projectDir(), clone], { env });
  for (const [path, content] of Object.entries(files)) {
    const file = join(clone, ...path.split('/'));
    if (content === null) { rmSync(file, { force: true }); continue; }
    mkdirSync(dirname(file), { recursive: true });
    if (typeof content === 'string') writeFileSync(file, content);
    else symlinkSync(content.link, file);
  }
  // `-f`: `outputs/` is ignored by the project's .gitignore (versions are not in git), the plugin sends them all the same.
  await exec('git', ['add', '-A', '-f'], { cwd: clone, env });
  await exec('git', ['commit', '-q', '-m', 'local'], { cwd: clone, env });
  const ref = `refs/incoming/${randomUUID()}`;
  await exec('git', ['push', '-q', incoming(), `HEAD:${ref}`], { cwd: clone, env });
  const out = { base: (await exec('git', ['rev-parse', 'HEAD~1'], { cwd: clone, env })).stdout.trim(), commit: (await exec('git', ['rev-parse', 'HEAD'], { cwd: clone, env })).stdout.trim(), ref };
  rmSync(clone, { recursive: true, force: true });
  return out;
}
const sync = (body: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/projects/acme/sync', headers: H, payload: body });
const compPath = (slug: string, n: number, format = 'test-wide') => `creatives/${slug}/outputs/v${n}/compositions/${format}/composition.json`;
/** v1's composition of `format` with another background fill: valid, and not v1's. */
function changed(slug: string, format = 'test-wide', edit: (c: ReturnType<typeof v1Composition>) => void = (c) => { c.tracks[0]!.clips[0]!.props.fill = '#ff0000'; }): string {
  const c = v1Composition(slug, format);
  edit(c);
  return JSON.stringify(c, null, 2);
}
const stagingLeft = () => {
  const dir = join(projectDir(), '.studio', 'cache', 'sync');
  return existsSync(dir) ? readdirSync(dir) : [];
};

describe('a push becomes a version', { timeout: 120_000 }, () => {
  it('a new composition in outputs/v2: v2 with origin local, author and request; the commit is the person\'s; the incoming ref is gone', async () => {
    const slug = await create(['test-wide', 'test-tall']);
    const pushed = await pushChanges({ [compPath(slug, 2)]: changed(slug) });
    const r = await sync({ ...pushed, message: 'tighter intro' });
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json() as { head: string; versions: unknown[]; changed: string[] };
    expect(body.versions).toEqual([{ creative: slug, version: 2 }]);
    expect(body.changed).toEqual([compPath(slug, 2)]);
    expect(body.head).toBe(await head());
    const v2 = (await versions(slug)).find((v) => v.n === 2)!;
    expect(v2).toMatchObject({ origin: 'local', author: 'Ada', request: 'tighter intro', basedOn: 1, status: 'complete', problems: [] });
    // The other primary is carried as it was; the pushed one is the new composition, normalised on disk.
    const v1 = (await versions(slug)).find((v) => v.n === 1)!;
    expect(v2.compositions!.find((c) => c.format === 'test-tall')).toEqual(v1.compositions!.find((c) => c.format === 'test-tall'));
    expect(v2.compositions!.find((c) => c.format === 'test-wide')!.hash).not.toBe(v1.compositions!.find((c) => c.format === 'test-wide')!.hash);
    expect(existsSync(join(store().dir(slug), 'outputs', 'v2', 'manifest.json'))).toBe(true);
    // The commit is the person's (`outputs/` is not in git: the version's records are what it holds here).
    expect(await gitP(['log', '-1', '--format=%an <%ae>|%cn <%ce>'])).toBe('Ada <ada@example.com>|Ada <ada@example.com>');
    expect(await gitP(['log', '-1', '--format=%s'])).toBe(`Claude Code (Ada): tighter intro · ${s().stateCommit}`);
    expect(await gitP(['show', 'HEAD:' + `creatives/${slug}/versions.json`])).toContain('"origin": "local"');
    expect(await gitP(['status', '--porcelain'])).toBe('');
    expect(await refThere(pushed.ref)).toBe(false);
    expect(stagingLeft()).toEqual([]);
    // The platform is told: locks checked, then released, and the audit row.
    expect(calls.writable).toEqual([['acme', [slug]]]);
    expect(calls.released).toEqual([['acme', [slug]]]);
    expect(calls.synced).toEqual([['acme', { changed: [compPath(slug, 2)], versions: [{ creative: slug, version: 2 }] }]]);
  });

  it('only work/notes.md: 200 with no version, the file in the new commit', async () => {
    const slug = await create();
    const pushed = await pushChanges({ [`creatives/${slug}/work/notes.md`]: 'my notes\n' });
    const r = await sync({ ...pushed, message: 'notes' });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ versions: [], changed: [`creatives/${slug}/work/notes.md`] });
    expect(readFileSync(join(store().dir(slug), 'work', 'notes.md'), 'utf8')).toBe('my notes\n');
    expect(await gitP(['show', `HEAD:creatives/${slug}/work/notes.md`])).toBe('my notes');
    expect(await gitP(['log', '-1', '--format=%an <%ae>'])).toBe('Ada <ada@example.com>');
    expect((await versions(slug)).map((v) => v.n)).toEqual([1]);
    expect(calls.released).toEqual([]);
  });

  it('dryRun: 200 with the planned versions; nothing changes on disk or in git, and the incoming ref is deleted', async () => {
    const slug = await create();
    const before = await head();
    const pushed = await pushChanges({ [compPath(slug, 2)]: changed(slug), [`creatives/${slug}/work/notes.md`]: 'x\n' });
    const r = await sync({ ...pushed, message: 'check', dryRun: true });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ head: before, versions: [{ creative: slug, version: 2 }] });
    expect(await head()).toBe(before);
    expect(await gitP(['status', '--porcelain'])).toBe('');
    expect(existsSync(join(store().dir(slug), 'outputs', 'v2'))).toBe(false);
    expect(existsSync(join(store().dir(slug), 'work', 'notes.md'))).toBe(false);
    expect((await versions(slug)).map((v) => v.n)).toEqual([1]);
    expect(await refThere(pushed.ref)).toBe(false);
    expect(stagingLeft()).toEqual([]);
    expect(calls.synced).toEqual([]);
    // The locks are only looked at: nothing taken.
    expect(calls.writable).toEqual([]);
    expect(calls.notLocked).toEqual([['acme', [slug]]]);
  });
});

describe('refusals change nothing', { timeout: 120_000 }, () => {
  it('a composition that fails the contract: 422 sync-problems, the problem named <creative>/<format>; no outputs/v2, no commit, no staging', async () => {
    const slug = await create();
    const before = await head();
    const pushed = await pushChanges({ [compPath(slug, 2)]: changed(slug, 'test-wide', (c) => { c.fps = 7; }) });
    const r = await sync({ ...pushed, message: 'bad' });
    expect(r.statusCode, r.body).toBe(422);
    const body = r.json() as { code: string; problems: string[] };
    expect(body.code).toBe('sync-problems');
    expect(body.problems.length).toBeGreaterThan(0);
    expect(body.problems[0]!.startsWith(`${slug}/test-wide: `)).toBe(true);
    expect(existsSync(join(store().dir(slug), 'outputs', 'v2'))).toBe(false);
    expect(await head()).toBe(before);
    expect(stagingLeft()).toEqual([]);
    expect(calls.writable).toEqual([]);
  });

  it('paths Motion Studio owns: every one is a problem', async () => {
    const slug = await create();
    const before = await head();
    const pushed = await pushChanges({
      [`creatives/${slug}/versions.json`]: '{}\n',
      [`creatives/${slug}/outputs/v1/manifest.json`]: '{}\n',
      '.studio/settings.json': '{}\n',
    });
    const r = await sync({ ...pushed, message: 'sneaky' });
    expect(r.statusCode, r.body).toBe(422);
    const problems = (r.json() as { problems: string[] }).problems;
    expect(problems.sort()).toEqual([
      s().managed({ path: '.studio/settings.json' }),
      s().managed({ path: `creatives/${slug}/outputs/v1/manifest.json` }),
      s().managed({ path: `creatives/${slug}/versions.json` }),
    ].sort());
    expect(await head()).toBe(before);
  });

  it('the server moved on: 409 sync-behind', async () => {
    const slug = await create();
    const pushed = await pushChanges({ [compPath(slug, 2)]: changed(slug) });
    writeFileSync(join(projectDir(), 'other.md'), 'a colleague\n');
    await new Git().commitAll(projectDir(), 'a colleague');
    const r = await sync({ ...pushed, message: 'late' });
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json()).toEqual({ code: 'sync-behind', error: s().behind });
    expect(existsSync(join(store().dir(slug), 'outputs', 'v2'))).toBe(false);
  });

  it('outputs/v3 when the latest is v1: 422, write the new version in outputs/v2', async () => {
    const slug = await create();
    const pushed = await pushChanges({ [compPath(slug, 3)]: changed(slug) });
    const r = await sync({ ...pushed, message: 'skip' });
    expect(r.statusCode, r.body).toBe(422);
    expect((r.json() as { problems: string[] }).problems).toEqual([s().wrongVersion({ creative: slug, n: 2 })]);
    expect((r.json() as { problems: string[] }).problems[0]).toContain('outputs/v2');
  });

  it('a symlink: 422', async () => {
    const slug = await create();
    const pushed = await pushChanges({ [`creatives/${slug}/work/link`]: { link: '/etc/passwd' } });
    const r = await sync({ ...pushed, message: 'link' });
    expect(r.statusCode, r.body).toBe(422);
    expect((r.json() as { problems: string[] }).problems).toEqual([s().link({ path: `creatives/${slug}/work/link` })]);
    expect(existsSync(join(store().dir(slug), 'work', 'link'))).toBe(false);
  });

  it('an invalid brand/brand-kit.json: 422', async () => {
    await create();
    const pushed = await pushChanges({ 'brand/brand-kit.json': '{"colors": 3}\n' });
    const r = await sync({ ...pushed, message: 'brand' });
    expect(r.statusCode, r.body).toBe(422);
    const problems = (r.json() as { problems: string[] }).problems;
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('brand/brand-kit.json');
  });

  it('a turn of the creative queued: 409 sync-busy', async () => {
    const slug = await create();
    const pushed = await pushChanges({ [compPath(slug, 2)]: changed(slug) });
    process.env.FAKE_CLAUDE_SCENARIO = 'hang';
    const t = await app.inject({ method: 'POST', url: `/api/projects/acme/creatives/${slug}/turns`, headers: H, payload: { text: 'go' } });
    expect(t.statusCode, t.body).toBe(202);
    const job = t.json() as JobSummary;
    try {
      const r = await sync({ ...pushed, message: 'busy' });
      expect(r.statusCode, r.body).toBe(409);
      expect(r.json()).toEqual({ code: 'sync-busy', error: s().busy });
      // Nothing of the sync was written: v2 holds at most the turn's own drafts, exact copies of v1's compositions.
      const v2Dir = join(store().dir(slug), 'outputs', 'v2');
      if (existsSync(v2Dir)) {
        const v1 = (await store().readVersions(slug))[0]!;
        expect(readdirSync(v2Dir)).toEqual(['compositions']);
        for (const name of readdirSync(join(v2Dir, 'compositions'))) {
          expect((await readCompositionFolder(join(v2Dir, 'compositions', name))).hash).toBe(v1.compositions!.find((c) => c.format === name)!.hash);
        }
      }
    } finally {
      await app.inject({ method: 'POST', url: `/api/jobs/${job.id}/cancel`, headers: H });
      await waitJob(job.id);
    }
  });

  it('a commit that is not the ref\'s: 404 sync-commit-missing; a bad body: 400 invalid-request', async () => {
    const slug = await create();
    const pushed = await pushChanges({ [compPath(slug, 2)]: changed(slug) });
    const r = await sync({ ...pushed, commit: pushed.base, message: 'x' });
    expect(r.statusCode, r.body).toBe(404);
    expect(r.json().code).toBe('sync-commit-missing');
    const bad = await sync({ ...pushed, ref: 'refs/heads/main', message: 'x' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBe('invalid-request');
  });

  it('work/editor and work/tmp, in any case, are Motion Studio\'s', async () => {
    const slug = await create();
    const pushed = await pushChanges({ [`creatives/${slug}/work/Editor/x.json`]: '{}\n', [`creatives/${slug}/work/TMP/y.txt`]: 'y\n' });
    const r = await sync({ ...pushed, message: 'case' });
    expect(r.statusCode, r.body).toBe(422);
    expect((r.json() as { problems: string[] }).problems.sort()).toEqual([
      s().managed({ path: `creatives/${slug}/work/Editor/x.json` }), s().managed({ path: `creatives/${slug}/work/TMP/y.txt` }),
    ].sort());
  });

  it('a work/ file of a discarded variant: 409 variant-discarded, nothing written', async () => {
    const slug = await create();
    const pushed = await pushChanges({ [`creatives/${slug}/work/notes.md`]: 'n\n' });
    vi.spyOn(CreativeTurnService.prototype, 'assertNotDiscarded').mockImplementation(async (ref) => {
      if (ref.creativeSlug === slug) throw new CodedError(409, 'discarded', 'variant-discarded');
    });
    const r = await sync({ ...pushed, message: 'notes' });
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().code).toBe('variant-discarded');
    expect(existsSync(join(store().dir(slug), 'work', 'notes.md'))).toBe(false);
  });
});

describe('a failure half-way leaves nothing behind (Review Focus 3)', { timeout: 120_000 }, () => {
  it('recording the second of two creatives fails: no commit, no outputs/v2, both versions.json unchanged, work/ restored', async () => {
    const a = await create();
    const b = await create();
    const [first, second] = [a, b].sort() as [string, string];
    const before = await head();
    const read = (slug: string, ...rel: string[]) => readFileSync(join(store().dir(slug), ...rel), 'utf8');
    const records = (slug: string) => ['versions.json', 'creative.json', 'conversation.jsonl'].map((f) => (existsSync(join(store().dir(slug), f)) ? read(slug, f) : null));
    const recordsBefore = { [first]: records(first), [second]: records(second) };
    const scene = read(first, 'work', 'scene.txt');
    const pushed = await pushChanges({
      [compPath(first, 2)]: changed(first), [compPath(second, 2)]: changed(second),
      [`creatives/${first}/work/scene.txt`]: 'pushed\n', [`creatives/${first}/work/new.md`]: 'new\n', 'brand/guidelines.md': '# pushed\n',
    });
    const append = CreativeStore.prototype.appendVersion;
    vi.spyOn(CreativeStore.prototype, 'appendVersion').mockImplementation(function (this: CreativeStore, slug, entry) {
      if (slug === second) return Promise.reject(new Error('injected: recording failed'));
      return append.call(this, slug, entry);
    });
    const r = await sync({ ...pushed, message: 'two at once' });
    expect(r.statusCode).toBe(500);
    expect(await head()).toBe(before);
    for (const slug of [first, second]) {
      expect(existsSync(join(store().dir(slug), 'outputs', 'v2'))).toBe(false);
      expect(records(slug)).toEqual(recordsBefore[slug]);
    }
    expect(read(first, 'work', 'scene.txt')).toBe(scene);
    expect(existsSync(join(store().dir(first), 'work', 'new.md'))).toBe(false);
    expect(existsSync(join(projectDir(), 'brand', 'guidelines.md')) ? readFileSync(join(projectDir(), 'brand', 'guidelines.md'), 'utf8') : null).not.toBe('# pushed\n');
    expect(await gitP(['status', '--porcelain'])).toBe('');
    expect(stagingLeft()).toEqual([]);
    expect(calls.released).toEqual([]);
    expect(calls.synced).toEqual([]);
  });
});
