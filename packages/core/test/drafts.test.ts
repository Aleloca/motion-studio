// @vitest-environment node
/**
 * Remote MCP, Task 4 (spec §5.5): a person's draft on the server (`.studio/drafts/<userId>/<creative|@project>/`), seeded
 * from the latest version, edited file by file, and saved as a version with `origin: 'mcp'`
 * (`LocalSyncService.applyVersion`). The service on its own for the file rules; the core's draft routes for saves, on a
 * real project (a creative at v1 written by the fake agent). The platform's side (`draftPlatform`) is a fake: the
 * person is the request's actor, every lock is free.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messages, type FormatPreset, type JobSummary, type PlatformActor, type VersionEntry } from '@motion-studio/shared';
import { AppConfigStore } from '../src/app-config.ts';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { AgentBridge } from '../src/bridge/bridge.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { DraftError, DraftService, type DraftView } from '../src/creatives/drafts.ts';
import type { DraftPlatform } from '../src/creatives/local-sync.ts';
import { Git } from '../src/git.ts';
import { hardenedGitEnv } from '../src/git-safety.ts';
import { currentLocale } from '../src/i18n.ts';
import { sweepServerDrafts } from '../src/platform/main.ts';
import { buildTestCore } from './helpers/core-app.ts';
import { testDownloads } from './helpers/downloads.ts';

/** A hook run before each `copyFileNoFollow` (I1: a folder swapped for a link between the walk and the copy). */
const copyHook = vi.hoisted(() => ({ before: null as null | ((src: string) => void) }));
vi.mock('../src/creatives/core-files.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/creatives/core-files.ts')>();
  return { ...real, copyFileNoFollow: async (src: string, dest: string) => { copyHook.before?.(src); return real.copyFileNoFollow(src, dest); } };
});

const exec = promisify(execFile);
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const TOKEN = 'de'.repeat(32);
const H = { 'x-motion-studio-ui': TOKEN };
const PRESETS: FormatPreset[] = [
  { id: 'test-wide', channel: 'Test', name: 'Wide', width: 320, height: 180, kind: 'video', extensions: ['mp4'] },
  { id: 'test-tall', channel: 'Test', name: 'Tall', width: 180, height: 320, kind: 'video', extensions: ['mp4'] },
];
const ENV = ['FAKE_CLAUDE_SCENARIO', 'FAKE_CLAUDE_PROMPT_FILE'];
const MiB = 1024 * 1024;
const DAY = 86_400_000;

const ADA: PlatformActor = { userId: 'u-ada', label: 'ada@example.com', role: 'member' };
const BOB: PlatformActor = { userId: 'u-bob', label: 'bob@example.com', role: 'member' };
const NAMES: Record<string, string> = { 'u-ada': 'Ada', 'u-bob': 'Bob' };

let base: string;
let ws: string;
let app: FastifyInstance;
let actor: PlatformActor = ADA;
let released: Array<[string, string[]]>;

const projectDir = () => join(ws, 'acme');
const project = () => ({ root: ws, projectSlug: 'acme', projectDir: projectDir() });
const store = () => new CreativeStore(projectDir());
const owner = (a: PlatformActor) => ({ userId: a.userId, name: NAMES[a.userId]! });
const draftDir = (a: PlatformActor, target: string) => join(projectDir(), '.studio', 'drafts', a.userId, target);

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'ms-test-drafts-'));
  ws = join(base, 'ws');
  actor = ADA;
  released = [];
  const platform: DraftPlatform = {
    person: () => ({ name: NAMES[actor.userId]!, email: actor.label }),
    released: (p, scopes) => { released.push([p, scopes]); },
  };
  app = await buildTestCore({ requireSandbox: false, workspace: ws, downloads: testDownloads(join(base, 'downloads')),
    sandbox: async () => ({ available: false, reason: 'test' }),
    appConfig: new AppConfigStore(join(base, 'config')), git: new Git(),
    runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
    uiOrigins: () => [], bridge: new AgentBridge(), mcpCommand: [process.execPath, '-e', ''], draftPlatform: platform,
    trustedFront: { publicApiBase: '/api', actor: () => actor, authorize: () => undefined },
  });
  await app.inject({ method: 'POST', url: '/api/projects', headers: H, payload: { name: 'Acme' } });
  expect((await app.inject({ method: 'PUT', url: '/api/formats', headers: H, payload: { presets: PRESETS } })).statusCode).toBe(200);
  process.env.FAKE_CLAUDE_PROMPT_FILE = join(base, 'prompts.jsonl');
  process.env.FAKE_CLAUDE_SCENARIO = 'composition';
});
afterEach(async () => {
  copyHook.before = null;
  vi.restoreAllMocks();
  for (const k of ENV) delete process.env[k];
  await app?.close();
  rmSync(base, { recursive: true, force: true });
});

async function waitJob(id: string): Promise<JobSummary> {
  for (let i = 0; i < 3000; i++) {
    const j = ((await app.inject({ url: '/api/jobs', headers: H })).json() as JobSummary[]).find((x) => x.id === id);
    if (j && j.state !== 'queued' && j.state !== 'running') return j;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timeout waiting for the job');
}
/** A creative at v1 (a composition per format, written by the fake agent). */
async function create(formats = ['test-wide', 'test-tall']): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', headers: H, payload: {
    title: 'Launch', generate: true, brief: { goal: 'g', message: '', formats, durationSec: 4, assets: [], notes: '' },
  } });
  expect(r.statusCode, r.body).toBe(201);
  const done = await waitJob((r.json().job as JobSummary).id);
  expect(done.state, done.error).toBe('succeeded');
  return r.json().slug as string;
}

const gitP = async (args: string[]) => (await exec('git', args, { cwd: projectDir(), env: hardenedGitEnv(projectDir()) })).stdout.trim();
const versions = (slug: string): Promise<VersionEntry[]> => store().readVersions(slug);
const comp = (slug: string, n: number, format: string) => JSON.parse(readFileSync(join(store().dir(slug), 'outputs', `v${n}`, 'compositions', format, 'composition.json'), 'utf8')) as Record<string, unknown> & { tracks: Array<{ clips: Array<{ props: Record<string, unknown> }> }> };
/** v1's composition of `format` with another background fill: valid, and not v1's. */
function edited(slug: string, format: string, fill: string, edit: (c: ReturnType<typeof comp>) => void = (c) => { c.tracks[0]!.clips[0]!.props.fill = fill; }): string {
  const c = comp(slug, 1, format);
  edit(c);
  return JSON.stringify(c, null, 2);
}
/** The draft routes, as `actor` (core paths: the platform adds `/w/<id>`). */
const D = (slug: string) => `/api/projects/acme/creatives/${slug}/draft`;
const route = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, headers: H, ...(payload ? { payload } : {}) });
async function openAs(a: PlatformActor, slug: string, formats?: string[]): Promise<DraftView> {
  actor = a;
  const r = await route('POST', D(slug), formats ? { formats } : {});
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as DraftView;
}
async function writeAs(a: PlatformActor, slug: string, path: string, text: string): Promise<void> {
  actor = a;
  const r = await route('PUT', `${D(slug)}/file`, { path, text });
  expect(r.statusCode, r.body).toBe(200);
}
async function saveAs(a: PlatformActor, slug: string, message: string, overwrite?: string[]): Promise<Record<string, unknown>> {
  actor = a;
  const r = await route('POST', `${D(slug)}/save`, { message, ...(overwrite ? { overwrite } : {}) });
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as Record<string, unknown>;
}
/** The service on its own (its saves are not used here). */
const service = (o: { now?: () => number; maxTotalBytes?: number } = {}) => new DraftService({
  applyVersion: vi.fn(async () => ({ version: 0, created: false })), now: o.now ?? Date.now,
  ...(o.maxTotalBytes !== undefined ? { limits: { maxTotalBytes: o.maxTotalBytes } } : {}),
});
const refusal = async (p: Promise<unknown>): Promise<string> => {
  try { await p; } catch (e) {
    expect(e).toBeInstanceOf(DraftError);
    return (e as DraftError).apiCode;
  }
  throw new Error('not refused');
};

describe('opening a draft', { timeout: 120_000 }, () => {
  it('open seeds the latest version\'s primary formats and work/, and is idempotent', async () => {
    const slug = await create();
    const work = join(store().dir(slug), 'work');
    mkdirSync(join(work, 'editor'), { recursive: true });
    mkdirSync(join(work, 'tmp'), { recursive: true });
    writeFileSync(join(work, 'notes.md'), 'one\n');
    writeFileSync(join(work, 'editor', 'x.json'), '{}');
    writeFileSync(join(work, 'tmp', 'y'), 'y');
    const svc = service();
    const view = await svc.open(project(), owner(ADA), slug);
    expect(view.target).toBe(slug);
    expect(view.base).toBe(1);
    expect([...view.formats].sort()).toEqual(['test-tall', 'test-wide']);
    const paths = view.files.map((f) => f.path);
    expect(paths).toContain('compositions/test-wide/composition.json');
    expect(paths).toContain('compositions/test-tall/composition.json');
    expect(paths).toContain('work/notes.md');
    expect(paths.some((p) => p.startsWith('work/editor') || p.startsWith('work/tmp'))).toBe(false);
    expect(view.files.every((f) => !f.changed)).toBe(true);
    expect(readFileSync(join(svc.dir(project(), owner(ADA), slug), 'compositions', 'test-wide', 'composition.json'), 'utf8'))
      .toBe(readFileSync(join(store().dir(slug), 'outputs', 'v1', 'compositions', 'test-wide', 'composition.json'), 'utf8'));
    const meta = JSON.parse(readFileSync(join(draftDir(ADA, slug), 'draft.json'), 'utf8')) as { base: number; seeded: Record<string, string> };
    expect(meta.base).toBe(1);
    expect(Object.keys(meta.seeded)).toContain('work/notes.md');

    // Re-opening returns the draft as it is (an edit stays).
    await svc.write(project(), owner(ADA), slug, 'work/notes.md', { text: 'two\n' });
    const again = await svc.open(project(), owner(ADA), slug);
    expect(again.base).toBe(1);
    expect(again.files.find((f) => f.path === 'work/notes.md')).toMatchObject({ changed: true });
    expect(readFileSync(join(draftDir(ADA, slug), 'work', 'notes.md'), 'utf8')).toBe('two\n');

    // Another person's draft is their own; one format asked: only that one.
    const bob = await svc.open(project(), owner(BOB), slug, ['test-wide']);
    expect(bob.formats).toEqual(['test-wide']);
    expect(bob.files.some((f) => f.path.startsWith('compositions/test-tall/'))).toBe(false);
    expect(await refusal(svc.open(project(), owner(BOB), 'launch-nope'))).toBe('not-found');
    // Drafts are never versioned.
    expect(await gitP(['status', '--porcelain', '--untracked-files=all'])).not.toContain('.studio/drafts');
  });
});

describe('a draft from an older version (decision 2246)', { timeout: 120_000 }, () => {
  it('starts from that version and saves as the next one; a colleague\'s change since is a conflict', async () => {
    const slug = await create(['test-wide']);
    const fill = (n: number) => comp(slug, n, 'test-wide').tracks[0]!.clips[0]!.props.fill;
    const first = fill(1);
    await openAs(ADA, slug);
    await writeAs(ADA, slug, 'compositions/test-wide/composition.json', edited(slug, 'test-wide', '#111111'));
    expect(await saveAs(ADA, slug, 'dark')).toMatchObject({ version: 2 });

    actor = ADA;
    const view = (await route('POST', D(slug), { fromVersion: 1 })).json() as DraftView;
    expect(view.base).toBe(2);
    expect(view.files.find((f) => f.path === 'compositions/test-wide/composition.json')).toMatchObject({ changed: true });
    // A draft already open: save or discard it first.
    const again = await route('POST', D(slug), { fromVersion: 1 });
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe('draft-exists');
    expect(await saveAs(ADA, slug, 'back to the first')).toMatchObject({ version: 3 });
    expect(fill(3)).toBe(first);

    // From v2 while Bob saves v4 meanwhile: the composition is a conflict, never overwritten silently.
    actor = ADA;
    expect((await route('POST', D(slug), { fromVersion: 2 })).statusCode).toBe(200);
    await openAs(BOB, slug);
    await writeAs(BOB, slug, 'compositions/test-wide/composition.json', edited(slug, 'test-wide', '#222222'));
    expect(await saveAs(BOB, slug, 'bob')).toMatchObject({ version: 4 });
    expect(await saveAs(ADA, slug, 'ada')).toMatchObject({ conflicts: ['test-wide'] });

    // A version whose composition folder is gone: that format starts from the latest, never as its removal.
    actor = ADA;
    expect((await route('DELETE', D(slug))).statusCode).toBe(200);
    rmSync(join(store().dir(slug), 'outputs', 'v1', 'compositions', 'test-wide'), { recursive: true, force: true });
    const gone = (await route('POST', D(slug), { fromVersion: 1 })).json() as DraftView;
    expect(gone.files.find((f) => f.path === 'compositions/test-wide/composition.json')).toMatchObject({ changed: false });
    expect((await route('DELETE', D(slug))).statusCode).toBe(200);

    // A version that does not exist.
    actor = BOB;
    const missing = await route('POST', D(slug), { fromVersion: 9 });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().code).toBe('version-missing');
  });
});

describe('the file rules', { timeout: 120_000 }, () => {
  it('path rules: hostile paths, links planted in the draft, and paths outside the draft\'s kind are refused', async () => {
    const slug = await create(['test-wide']);
    const svc = service();
    const me = owner(ADA);
    await svc.open(project(), me, slug);
    const outside = join(base, 'outside.txt');
    writeFileSync(outside, 'keep');
    for (const path of [
      'compositions/test-wide/../../creative.json', 'compositions\\test-wide\\x', '/etc/passwd', 'work/editor/a', 'work/tmp/a',
      'work/EDITOR/a', '', 'work/a\0b', 'work//a', 'work/./a', 'draft.json', 'creative.json', 'compositions/test-tall/composition.json',
      'brand/brand-kit.json', 'C:/x', 'work',
    ]) {
      expect(await refusal(svc.write(project(), me, slug, path, { text: 'x' })), path).toBe('path-refused');
    }
    expect(await refusal(svc.read(project(), me, slug, '../../creative.json'))).toBe('path-refused');
    // A link planted in the draft: neither written through nor read.
    const dir = svc.dir(project(), me, slug);
    symlinkSync(outside, join(dir, 'work', 'link.txt'));
    symlinkSync(base, join(dir, 'work', 'linked-dir'));
    expect(await refusal(svc.write(project(), me, slug, 'work/link.txt', { text: 'x' }))).toBe('path-refused');
    expect(await refusal(svc.read(project(), me, slug, 'work/link.txt'))).toBe('path-refused');
    expect(await refusal(svc.write(project(), me, slug, 'work/linked-dir/outside.txt', { text: 'x' }))).toBe('path-refused');
    expect(await refusal(svc.remove(project(), me, slug, 'work/linked-dir/outside.txt'))).toBe('path-refused');
    expect(readFileSync(outside, 'utf8')).toBe('keep');
    // The brand draft: its two files only.
    await svc.open(project(), me, '@project');
    expect(await refusal(svc.write(project(), me, '@project', 'brand/other.json', { text: '{}' }))).toBe('path-refused');
    expect(await refusal(svc.write(project(), me, '@project', 'work/notes.md', { text: 'x' }))).toBe('path-refused');
    await svc.write(project(), me, '@project', 'brand/guidelines.md', { text: '# Voice\n' });
    expect(await svc.read(project(), me, '@project', 'brand/guidelines.md')).toMatchObject({ text: '# Voice\n', mime: 'text/markdown' });
  });

  /**
   * I1: `work/` is the agent's to write, so a folder of it may be swapped for a link between the walk that lists the files
   * and the copy that opens them (O_NOFOLLOW guards the last component only). The swap is made right before the first copy.
   */
  function swapOnFirstCopy(work: string, outside: string) {
    copyHook.before = (src) => {
      if (!src.endsWith(join('work', 'a.txt'))) return;
      copyHook.before = null;
      renameSync(join(work, 'sub'), join(work, 'sub-moved'));
      symlinkSync(outside, join(work, 'sub'));
    };
  }
  function outsideDir(): string {
    const outside = join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'x.txt'), 'SECRET');
    return outside;
  }

  it('open: a work/ folder swapped for a link after the walk is refused, nothing from outside lands in the draft', async () => {
    const slug = await create(['test-wide']);
    const work = join(store().dir(slug), 'work');
    mkdirSync(join(work, 'sub'), { recursive: true });
    writeFileSync(join(work, 'a.txt'), 'a');
    writeFileSync(join(work, 'sub', 'x.txt'), 'inside');
    swapOnFirstCopy(work, outsideDir());
    const svc = service();
    expect(await refusal(svc.open(project(), owner(ADA), slug))).toBe('path-refused');
    const leaked = join(draftDir(ADA, slug), 'work', 'sub', 'x.txt');
    expect(existsSync(leaked) ? readFileSync(leaked, 'utf8') : null).toBeNull();
  });

  it('rebase: a work/ folder swapped for a link before a followed file is copied is refused, nothing from outside lands', async () => {
    const slug = await create(['test-wide']);
    const work = join(store().dir(slug), 'work');
    mkdirSync(join(work, 'sub'), { recursive: true });
    writeFileSync(join(work, 'a.txt'), 'a');
    writeFileSync(join(work, 'sub', 'x.txt'), 'inside');
    const svc = service();
    await svc.open(project(), owner(ADA), slug);
    // The server changes both files; the draft did not touch them, so a rebase follows them.
    writeFileSync(join(work, 'a.txt'), 'a2');
    writeFileSync(join(work, 'sub', 'x.txt'), 'inside2');
    swapOnFirstCopy(work, outsideDir());
    expect(await refusal(svc.rebase(project(), owner(ADA), slug))).toBe('path-refused');
    const leaked = join(draftDir(ADA, slug), 'work', 'sub', 'x.txt');
    expect(existsSync(leaked) ? readFileSync(leaked, 'utf8') : null).not.toBe('SECRET');
  });

  it('size caps: one write over 5 MiB, and a draft over its total, are refused', async () => {
    const slug = await create(['test-wide']);
    const me = owner(ADA);
    const svc = service();
    await svc.open(project(), me, slug);
    expect(await refusal(svc.write(project(), me, slug, 'work/big.bin', { base64: Buffer.alloc(5 * MiB + 1).toString('base64') }))).toBe('draft-file-too-large');
    expect(await refusal(svc.write(project(), me, slug, 'work/big.txt', { text: 'x'.repeat(5 * MiB + 1) }))).toBe('draft-file-too-large');
    await svc.write(project(), me, slug, 'work/ok.bin', { base64: Buffer.alloc(5 * MiB).toString('base64') });
    expect(await refusal(svc.write(project(), me, slug, 'work/both.txt', { text: 'a', base64: 'YQ==' }))).toBe('draft-content');
    // The total, with a small cap in place of 500 MiB.
    const small = service({ maxTotalBytes: 6 * MiB });
    expect(await refusal(small.write(project(), me, slug, 'work/more.bin', { base64: Buffer.alloc(2 * MiB).toString('base64') }))).toBe('draft-too-large');
    // Replacing a file counts its new size only.
    await small.write(project(), me, slug, 'work/ok.bin', { base64: Buffer.alloc(MiB).toString('base64') });
  });

  it('edit replaces exactly one occurrence, else edit-not-unique', async () => {
    const slug = await create(['test-wide']);
    const me = owner(ADA);
    const svc = service();
    await svc.open(project(), me, slug);
    await svc.write(project(), me, slug, 'work/notes.md', { text: 'a b a\n' });
    await svc.edit(project(), me, slug, 'work/notes.md', 'b', 'c');
    expect((await svc.read(project(), me, slug, 'work/notes.md')).text).toBe('a c a\n');
    expect(await refusal(svc.edit(project(), me, slug, 'work/notes.md', 'a', 'z'))).toBe('edit-not-unique');
    expect(await refusal(svc.edit(project(), me, slug, 'work/notes.md', 'zzz', 'z'))).toBe('edit-not-unique');
    expect(await refusal(svc.edit(project(), me, slug, 'work/missing.md', 'a', 'z'))).toBe('draft-file-missing');
    // Ranges of a large file.
    expect(await svc.read(project(), me, slug, 'work/notes.md', { offset: 2, length: 1 })).toMatchObject({ text: 'c', size: 6 });
    // Delete, list.
    await svc.remove(project(), me, slug, 'work/notes.md');
    expect((await svc.list(project(), me, slug)).some((f) => f.path === 'work/notes.md')).toBe(false);
  });

  it('copy_from_assets copies a library file into the composition\'s assets/', async () => {
    const slug = await create(['test-wide']);
    const me = owner(ADA);
    const svc = service();
    await svc.open(project(), me, slug);
    writeFileSync(join(projectDir(), 'assets', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    await svc.copyFromAssets(project(), me, slug, 'logo.svg', 'compositions/test-wide/assets/logo.svg');
    expect((await svc.read(project(), me, slug, 'compositions/test-wide/assets/logo.svg')).text).toContain('<svg');
    expect(await refusal(svc.copyFromAssets(project(), me, slug, '../creatives/x', 'work/x'))).toBe('path-refused');
    expect(await refusal(svc.copyFromAssets(project(), me, slug, 'nope.png', 'work/x.png'))).toBe('draft-asset-missing');
  });

  it('sweep deletes drafts untouched for 14 days', async () => {
    const slug = await create(['test-wide']);
    let clock = Date.now();
    const svc = service({ now: () => clock });
    await svc.open(project(), owner(ADA), slug);
    clock += 10 * DAY;
    await svc.open(project(), owner(BOB), slug);
    clock += 5 * DAY;
    expect(await svc.sweep(projectDir(), 14 * DAY)).toBe(1);
    expect(existsSync(draftDir(ADA, slug))).toBe(false);
    expect(existsSync(draftDir(BOB, slug))).toBe(true);
  });

  it('the server\'s daily sweep reaches every project of every workspace', async () => {
    const data = join(base, 'data');
    const old = join(data, 'workspaces', 'w1', 'projects', 'acme', '.studio', 'drafts', 'u-ada', '@project');
    const fresh = join(data, 'workspaces', 'w2', 'projects', 'beta', '.studio', 'drafts', 'u-bob', '@project');
    for (const [d, at] of [[old, Date.now() - 15 * DAY], [fresh, Date.now()]] as const) {
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'draft.json'), JSON.stringify({ base: 0, seeded: {}, formats: [], openedAt: at, touchedAt: at }));
    }
    expect(await sweepServerDrafts(data)).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(data, 'workspaces', 'w1', 'projects', 'acme', '.studio', 'drafts', 'u-ada'))).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });
});

describe('saving a draft', { timeout: 120_000 }, () => {
  /**
   * Review Focus 3, ported from the retired plugin sync: a save that fails after its first write leaves nothing behind
   * (`rollback`): HEAD back at the base, no outputs/v2, the creative's records and work/ as they were, the draft kept and
   * the lock not released.
   */
  async function failedSave(inject: () => void) {
    const slug = await create();
    mkdirSync(join(store().dir(slug), 'work'), { recursive: true });
    writeFileSync(join(store().dir(slug), 'work', 'notes.md'), 'one\n');
    await new Git().commitAll(projectDir(), 'notes');
    const before = await gitP(['rev-parse', 'HEAD']);
    const read = (...rel: string[]) => readFileSync(join(store().dir(slug), ...rel), 'utf8');
    const records = () => ['versions.json', 'creative.json', 'conversation.jsonl'].map((f) => (existsSync(join(store().dir(slug), f)) ? read(f) : null));
    const recordsBefore = records();
    const notes = read('work', 'notes.md');
    await openAs(ADA, slug);
    await writeAs(ADA, slug, 'compositions/test-wide/composition.json', edited(slug, 'test-wide', '#ff0000'));
    await writeAs(ADA, slug, 'work/notes.md', 'changed in the draft\n');
    await writeAs(ADA, slug, 'work/new.md', 'new\n');
    inject();
    actor = ADA;
    const r = await route('POST', `${D(slug)}/save`, { message: 'fails half-way' });
    expect(r.statusCode).toBe(500);
    vi.restoreAllMocks();
    expect(await gitP(['rev-parse', 'HEAD'])).toBe(before);
    expect(existsSync(join(store().dir(slug), 'outputs', 'v2'))).toBe(false);
    expect(records()).toEqual(recordsBefore);
    expect(read('work', 'notes.md')).toBe(notes);
    expect(existsSync(join(store().dir(slug), 'work', 'new.md'))).toBe(false);
    expect(await gitP(['status', '--porcelain'])).toBe('');
    expect((await versions(slug)).map((v) => v.n)).toEqual([1]);
    expect(existsSync(draftDir(ADA, slug))).toBe(true);
    expect(released).toEqual([]);
  }

  it('recording the version fails after the first commit: everything is rolled back, the draft kept', async () => {
    await failedSave(() => {
      vi.spyOn(CreativeStore.prototype, 'appendVersion').mockRejectedValue(new Error('injected: recording failed'));
    });
  });

  it('the state commit fails after the version was recorded: everything is rolled back, the draft kept', async () => {
    await failedSave(() => {
      const commitAll = Git.prototype.commitAll;
      vi.spyOn(Git.prototype, 'commitAll').mockImplementation(function (this: Git, ...args: Parameters<Git['commitAll']>) {
        if (args[1].includes(messages(currentLocale()).sync.stateCommit)) return Promise.reject(new Error('injected: state commit failed'));
        return commitAll.apply(this, args);
      });
    });
  });

  it('save makes version N+1 with origin mcp, author, message, carried primaries, and deletes the draft', async () => {
    const slug = await create();
    await openAs(ADA, slug);
    await writeAs(ADA, slug, 'compositions/test-wide/composition.json', edited(slug, 'test-wide', '#ff0000'));
    expect(await saveAs(ADA, slug, 'tighter intro')).toEqual({ version: 2, created: true });
    const all = await versions(slug);
    const v1 = all.find((v) => v.n === 1)!;
    const v2 = all.find((v) => v.n === 2)!;
    expect(v2).toMatchObject({ origin: 'mcp', author: 'Ada', request: 'tighter intro', basedOn: 1, status: 'complete', problems: [] });
    expect(v2.compositions!.find((c) => c.format === 'test-tall')).toEqual(v1.compositions!.find((c) => c.format === 'test-tall'));
    expect(comp(slug, 2, 'test-wide').tracks[0]!.clips[0]!.props.fill).toBe('#ff0000');
    expect(existsSync(draftDir(ADA, slug))).toBe(false);
    expect(await gitP(['log', '-1', '--format=%an <%ae>'])).toBe('Ada <ada@example.com>');
    expect(await gitP(['log', '-1', '--format=%s'])).toBe(`Claude (Ada): tighter intro · ${messages(currentLocale()).sync.stateCommit}`);
    expect(await gitP(['status', '--porcelain'])).toBe('');
    expect(released).toEqual([['acme', [slug]]]);
  });

  it('save with invalid composition returns problems and writes nothing', async () => {
    const slug = await create();
    const head = await gitP(['rev-parse', 'HEAD']);
    await openAs(ADA, slug);
    await writeAs(ADA, slug, 'compositions/test-wide/composition.json', edited(slug, 'test-wide', '', (c) => { c.fps = 7; }));
    actor = ADA;
    const v = await route('POST', `${D(slug)}/validate`);
    expect(v.json()).toMatchObject({ ok: false });
    const r = await saveAs(ADA, slug, 'bad');
    const problems = r.problems as Array<{ where: string; text: string }>;
    expect(problems.length).toBeGreaterThan(0);
    expect(problems[0]!.where).toBe('test-wide');
    expect((await versions(slug)).map((x) => x.n)).toEqual([1]);
    expect(await gitP(['rev-parse', 'HEAD'])).toBe(head);
    expect(existsSync(draftDir(ADA, slug))).toBe(true);
    expect(released).toEqual([]);
  });

  it('a newer version on an untouched format: save follows the server and succeeds', async () => {
    const slug = await create();
    await openAs(ADA, slug);
    await writeAs(ADA, slug, 'compositions/test-wide/composition.json', edited(slug, 'test-wide', '#ff0000'));
    await openAs(BOB, slug);
    await writeAs(BOB, slug, 'compositions/test-tall/composition.json', edited(slug, 'test-tall', '#00ff00'));
    expect(await saveAs(BOB, slug, 'bob tall')).toEqual({ version: 2, created: true });
    expect(await saveAs(ADA, slug, 'ada wide')).toEqual({ version: 3, created: true });
    const v3 = (await versions(slug)).find((v) => v.n === 3)!;
    expect(v3.basedOn).toBe(2);
    expect(comp(slug, 3, 'test-tall').tracks[0]!.clips[0]!.props.fill).toBe('#00ff00');
    expect(comp(slug, 3, 'test-wide').tracks[0]!.clips[0]!.props.fill).toBe('#ff0000');
  });

  it('a newer version on an edited format: save returns conflicts [format]; overwrite [format] saves', async () => {
    const slug = await create();
    await openAs(ADA, slug);
    await writeAs(ADA, slug, 'compositions/test-wide/composition.json', edited(slug, 'test-wide', '#ff0000'));
    await openAs(BOB, slug);
    await writeAs(BOB, slug, 'compositions/test-wide/composition.json', edited(slug, 'test-wide', '#0000ff'));
    expect(await saveAs(BOB, slug, 'bob wide')).toEqual({ version: 2, created: true });
    expect(await saveAs(ADA, slug, 'ada wide')).toEqual({ conflicts: ['test-wide'] });
    expect((await versions(slug)).map((v) => v.n)).toEqual([1, 2]);
    actor = ADA;
    expect((await route('POST', `${D(slug)}/rebase`, {})).json()).toEqual({ conflicts: ['test-wide'] });
    expect(await saveAs(ADA, slug, 'ada wide', ['test-wide'])).toEqual({ version: 3, created: true });
    expect(comp(slug, 3, 'test-wide').tracks[0]!.clips[0]!.props.fill).toBe('#ff0000');
  });

  it('work/ file changed on both sides is a conflict; deleted in draft and untouched upstream is deleted', async () => {
    const slug = await create(['test-wide']);
    const work = join(store().dir(slug), 'work');
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, 'notes.md'), 'one\n');
    writeFileSync(join(work, 'old.md'), 'old\n');
    await gitP(['add', '-A']);
    await openAs(ADA, slug);
    await openAs(BOB, slug);
    await writeAs(ADA, slug, 'work/notes.md', 'ada\n');
    actor = ADA;
    expect((await route('DELETE', `${D(slug)}/file?path=${encodeURIComponent('work/old.md')}`)).statusCode).toBe(200);
    await writeAs(BOB, slug, 'work/notes.md', 'bob\n');
    // Only work/: no new version (M4: `created: false`).
    expect(await saveAs(BOB, slug, 'bob notes')).toEqual({ version: 1, created: false });
    expect(readFileSync(join(work, 'notes.md'), 'utf8')).toBe('bob\n');
    expect(await saveAs(ADA, slug, 'ada notes')).toEqual({ conflicts: ['work/notes.md'] });
    expect(await saveAs(ADA, slug, 'ada notes', ['work/notes.md'])).toEqual({ version: 1, created: false });
    expect(readFileSync(join(work, 'notes.md'), 'utf8')).toBe('ada\n');
    expect(existsSync(join(work, 'old.md'))).toBe(false);
    expect(await gitP(['log', '-1', '--format=%an'])).toBe('Ada');
  });

  it('take_server on a conflict: the draft takes the server\'s side, is no longer conflicting, and saves after a new edit', async () => {
    const slug = await create(['test-wide']);
    const work = join(store().dir(slug), 'work');
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, 'notes.md'), 'one\n');
    await gitP(['add', '-A']);
    await openAs(ADA, slug);
    await openAs(BOB, slug);
    await writeAs(ADA, slug, 'compositions/test-wide/composition.json', edited(slug, 'test-wide', '#ff0000'));
    await writeAs(ADA, slug, 'work/notes.md', 'ada\n');
    await writeAs(BOB, slug, 'compositions/test-wide/composition.json', edited(slug, 'test-wide', '#0000ff'));
    await writeAs(BOB, slug, 'work/notes.md', 'bob\n');
    expect(await saveAs(BOB, slug, 'bob wide')).toEqual({ version: 2, created: true });
    expect(await saveAs(ADA, slug, 'ada wide')).toEqual({ conflicts: ['test-wide', 'work/notes.md'] });
    // The server's side, by format id and by draft path (a composition file names its format).
    actor = ADA;
    const r = await route('POST', `${D(slug)}/rebase`, { takeServer: ['compositions/test-wide/composition.json', 'work/notes.md'] });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ conflicts: [] });
    const dir = draftDir(ADA, slug);
    expect(readFileSync(join(dir, 'work', 'notes.md'), 'utf8')).toBe('bob\n');
    expect(readFileSync(join(dir, 'compositions', 'test-wide', 'composition.json'), 'utf8'))
      .toBe(readFileSync(join(store().dir(slug), 'outputs', 'v2', 'compositions', 'test-wide', 'composition.json'), 'utf8'));
    expect((await route('GET', `${D(slug)}/files`)).json().every((f: { changed: boolean }) => !f.changed)).toBe(true);
    expect((await route('POST', `${D(slug)}/rebase`, {})).json()).toEqual({ conflicts: [] });
    // Re-applied on the new content, then saved.
    const v2 = comp(slug, 2, 'test-wide');
    v2.tracks[0]!.clips[0]!.props.fill = '#ff00ff';
    await writeAs(ADA, slug, 'compositions/test-wide/composition.json', JSON.stringify(v2, null, 2));
    expect(await saveAs(ADA, slug, 'ada wide again')).toEqual({ version: 3, created: true });
    expect(comp(slug, 3, 'test-wide').tracks[0]!.clips[0]!.props.fill).toBe('#ff00ff');
    expect(readFileSync(join(work, 'notes.md'), 'utf8')).toBe('bob\n');
  });

  it('take_server on save, and a unit named both in overwrite and take_server is refused', async () => {
    const slug = await create(['test-wide']);
    const work = join(store().dir(slug), 'work');
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, 'notes.md'), 'one\n');
    await gitP(['add', '-A']);
    await openAs(ADA, slug);
    await openAs(BOB, slug);
    await writeAs(ADA, slug, 'work/notes.md', 'ada\n');
    await writeAs(ADA, slug, 'work/mine.md', 'mine\n');
    await writeAs(BOB, slug, 'work/notes.md', 'bob\n');
    expect(await saveAs(BOB, slug, 'bob notes')).toEqual({ version: 1, created: false });
    actor = ADA;
    for (const [url, extra] of [[`${D(slug)}/rebase`, {}], [`${D(slug)}/save`, { message: 'x' }]] as const) {
      const both = await route('POST', url, { ...extra, overwrite: ['work/notes.md'], takeServer: ['work/notes.md'] });
      expect(both.statusCode, both.body).toBe(400);
      expect(both.json().code).toBe('draft-both-sides');
    }
    expect(readFileSync(join(draftDir(ADA, slug), 'work', 'notes.md'), 'utf8')).toBe('ada\n');
    // On save: the conflicting file follows the server, the rest of the draft is saved.
    const r = await route('POST', `${D(slug)}/save`, { message: 'ada mine', takeServer: ['work/notes.md'] });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ version: 1, created: false });
    expect(readFileSync(join(work, 'notes.md'), 'utf8')).toBe('bob\n');
    expect(readFileSync(join(work, 'mine.md'), 'utf8')).toBe('mine\n');
  });

  it('brand draft saves brand-kit.json after schema check', async () => {
    actor = ADA;
    const open = await route('POST', '/api/projects/acme/brand/draft', {});
    expect(open.statusCode, open.body).toBe(200);
    expect((open.json() as DraftView).target).toBe('@project');
    const put = (text: string) => route('PUT', '/api/projects/acme/brand/draft/file', { path: 'brand/brand-kit.json', text });
    expect((await put(JSON.stringify({ schemaVersion: 2 }))).statusCode).toBe(200);
    const bad = await route('POST', '/api/projects/acme/brand/draft/save', { message: 'kit' });
    expect((bad.json() as { problems: unknown[] }).problems.length).toBeGreaterThan(0);
    const kit = { schemaVersion: 1, colors: [{ id: 'c1', hex: '#112233', name: 'Ink', role: 'primary', source: { kind: 'manual', ref: null } }], fonts: [], logos: [], tone: null, dos: [], donts: [], photoStyle: null };
    expect((await put(JSON.stringify(kit, null, 2))).statusCode).toBe(200);
    const ok = await route('POST', '/api/projects/acme/brand/draft/save', { message: 'kit' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toEqual({ version: 0, created: false });
    expect(JSON.parse(readFileSync(join(projectDir(), 'brand', 'brand-kit.json'), 'utf8'))).toEqual(kit);
    expect(await gitP(['log', '-1', '--format=%an %s'])).toBe('Ada Claude (Ada): kit');
    expect(existsSync(draftDir(ADA, '@project'))).toBe(false);
    expect(released).toEqual([['acme', ['@project']]]);
  });

  it('the owner is the acting person: another one\'s draft is never reached', async () => {
    const slug = await create(['test-wide']);
    await openAs(ADA, slug);
    await writeAs(ADA, slug, 'work/secret.md', 'mine\n');
    actor = BOB;
    const r = await route('GET', `${D(slug)}/file?path=${encodeURIComponent('work/secret.md')}`);
    expect(r.statusCode).toBe(404);
    expect(r.json().code).toBe('draft-missing');
    // Discarding drops only one's own.
    actor = ADA;
    expect((await route('DELETE', D(slug))).statusCode).toBe(200);
    expect(existsSync(draftDir(ADA, slug))).toBe(false);
  });
});
