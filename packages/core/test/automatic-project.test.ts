// @vitest-environment node
/**
 * Service API phase 1, Task 3: an automatic project is made only by a service client, never exists for a person's request,
 * and is never archived or trashed (Task 8 purges it).
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git, hasLongEncodedRun } from '../src/git.ts';
import { execCommand, type CommandExec } from '../src/exec.ts';
import { NoMediaTools } from '../src/media/media-tools.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { ServiceClients } from '../src/platform/svc/clients.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { AUTOMATIC_MEDIA_IGNORE } from '../src/project-template.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
let dir: string;
let p: PlatformDb;
let app: FastifyInstance;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ms-automatic-')); });
afterEach(async () => {
  await app?.close();
  p?.close();
  app = undefined as never;
  p = undefined as never;
  rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  const key = randomBytes(32);
  const git = new Git();
  p = openPlatformDb(dir);
  const host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key,
    baseDeps: {
      git, runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
      sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [], media: NoMediaTools,
    },
  });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: () => {} });
  const acc = new Accounts(p, key);
  const { token } = acc.createInvite({ email: 'u@x.test', isAdmin: true, createdBy: null });
  const user = (await acc.acceptInvite(token, { name: 'N', password: PW })).user;
  const ws = new Workspaces(p, dir).create('A', user.id).id;
  const clients = new ServiceClients(p.db, key);
  const a = clients.create(ws, 'Trion', user.id, null);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: user.email, password: PW } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const person = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url: `/api/w/${ws}${url}`, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const A = (method: 'GET' | 'POST', url: string, payload?: unknown) =>
    app.inject({ method, url: `/api/svc/v1${url}`, headers: { authorization: `Bearer ${a.key}` }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const dirOf = (slug: string) => join(dir, 'workspaces', ws, 'projects', slug);
  return { ws, a, person, A, git, dirOf };
}

describe('automatic projects', () => {
  it('a workspace project is never automatic: the core route with `automatic` from a person answers 400', async () => {
    const { a, person } = await setup();
    const res = await person('POST', '/projects', { name: 'Mine', automatic: { clientId: a.client.id } });
    expect(res.statusCode, res.body).toBe(400);
    const plain = await person('POST', '/projects', { name: 'Mine' });
    expect(plain.statusCode, plain.body).toBe(201);
    expect(plain.json().project.automatic).toBeUndefined();
  });

  it('a person cannot make an existing project automatic', async () => {
    const { person } = await setup();
    const made = (await person('POST', '/projects', { name: 'Mine' })).json();
    await person('PUT', `/projects/${made.slug}`, { name: 'Mine', automatic: { clientId: 'x' } });
    expect((await person('GET', `/projects/${made.slug}`)).json().project.automatic).toBeUndefined();
  });

  it('is marked with its client and the media ignore lines are case-insensitive brackets', async () => {
    const { a, A, person } = await setup();
    const made = await A('POST', '/projects', { externalRef: 'x', name: 'Auto' });
    const list = (await person('GET', '/projects')).json() as Array<{ project: { automatic?: { clientId: string }; name: string } }>;
    expect(list.find((x) => x.project.name === 'Auto')?.project.automatic).toEqual({ clientId: a.client.id });
    expect(made.statusCode).toBe(201);
    expect(AUTOMATIC_MEDIA_IGNORE).toContain('*.[pP][nN][gG]');
    expect(AUTOMATIC_MEDIA_IGNORE).toContain('*.[wW][oO][fF][fF]2');
    expect(AUTOMATIC_MEDIA_IGNORE).toContain('*.[mM]4[vV]');
  });

  it('is never archived or deleted, even by a person; an ordinary project still can be archived', async () => {
    const { A, person } = await setup();
    await A('POST', '/projects', { externalRef: 'x', name: 'Auto' });
    const auto = ((await person('GET', '/projects')).json() as Array<{ slug: string; project: { automatic?: unknown } }>).find((x) => x.project.automatic)!;
    // Final review I1: people never change a client's project; the route policy refuses before the core's own guard.
    const archive = await person('POST', `/projects/${auto.slug}/archive`);
    expect(archive.statusCode, archive.body).toBe(403);
    expect(archive.json().code).toBe('client-project');
    const del = await person('DELETE', `/projects/${auto.slug}`);
    expect(del.statusCode, del.body).toBe(403);
    expect(del.json().code).toBe('client-project');
    expect((await person('GET', `/projects/${auto.slug}`)).json().project.archivedAt).toBeUndefined();
    const plain = (await person('POST', '/projects', { name: 'Plain' })).json();
    expect((await person('POST', `/projects/${plain.slug}/archive`)).statusCode).toBe(200);
  });
});

describe('the Git policy of an automatic project (the platform\'s record, not the project\'s files)', () => {
  const put = (root: string, rel: string, data: string | Buffer) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), data); };
  const tracked = (root: string) => execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  const BIN = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 0, 3]);

  async function autoProject() {
    const s = await setup();
    await s.A('POST', '/projects', { externalRef: 'x', name: 'Auto' });
    const slug = (p.db.prepare('SELECT project_slug AS s FROM service_objects LIMIT 1').get() as { s: string }).s;
    return { ...s, slug, root: s.dirOf(slug) };
  }

  it('a nested .gitignore that re-allows media does not let it in; unknown, binary and big files stay out', async () => {
    const { git, root } = await autoProject();
    put(root, 'creatives/c/.gitignore', '!*.png\n!*.jfif\n');
    put(root, 'creatives/c/a.png', BIN);
    put(root, 'creatives/c/photo.jfif', 'text that looks fine');
    put(root, 'creatives/c/scan', BIN);
    put(root, 'creatives/c/big.json', `{"x":"${'a'.repeat(2 * 1024 * 1024)}"}`);
    put(root, 'creatives/c/bin.json', BIN);
    put(root, 'creatives/c/ok.json', '{"ok":true}');
    put(root, 'creatives/c/pic.svg', '<svg/>');
    expect(await git.commitAll(root, 'work')).not.toBeNull();
    const files = tracked(root);
    expect(files).toEqual(expect.arrayContaining(['project.json', 'creatives/c/ok.json', 'creatives/c/.gitignore']));
    for (const f of ['creatives/c/a.png', 'creatives/c/photo.jfif', 'creatives/c/scan', 'creatives/c/big.json', 'creatives/c/bin.json', 'creatives/c/pic.svg']) expect(files, f).not.toContain(f);
  });

  it('with the .gitignore deleted nothing media is committed; commitPaths skips a refused path without failing', async () => {
    const { git, root } = await autoProject();
    unlinkSync(join(root, '.gitignore'));
    put(root, 'creatives/c/work/b.JPG', BIN);
    put(root, 'creatives/c/notes.md', 'hello');
    await git.commitAll(root, 'work');
    expect(tracked(root).filter((f) => /jpg/i.test(f))).toEqual([]);
    put(root, 'creatives/c/c.mp4', BIN);
    put(root, 'creatives/c/c.json', '{}');
    const sha = await git.commitPaths(root, ['creatives/c/c.mp4', 'creatives/c/c.json'], 'paths');
    expect(sha).not.toBeNull();
    expect(tracked(root)).toContain('creatives/c/c.json');
    expect(tracked(root)).not.toContain('creatives/c/c.mp4');
    expect(await git.commitPaths(root, ['creatives/c/c.mp4'], 'only media')).toBeNull();
  });

  it('removing `automatic` from project.json lifts neither the Git policy nor the no-trash guard', async () => {
    const { git, root, slug, person } = await autoProject();
    const file = join(root, 'project.json');
    const pj = JSON.parse(execFileSync('cat', [file], { encoding: 'utf8' })) as Record<string, unknown>;
    delete pj.automatic;
    writeFileSync(file, JSON.stringify(pj, null, 2));
    put(root, 'creatives/c/a.png', BIN);
    await git.commitAll(root, 'edited');
    expect(tracked(root)).not.toContain('creatives/c/a.png');
    expect((await person('POST', `/projects/${slug}/archive`)).statusCode).toBe(403);
    expect((await person('DELETE', `/projects/${slug}`)).statusCode).toBe(403);
  });

  const staged = (root: string) => execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  const vet = (git: Git, root: string) => (git as unknown as { unstageDisallowed(d: string): Promise<Set<string>> }).unstageDisallowed(root);

  it('decides from the staged blob: a file renamed or removed after `add` (atomic writes) is still refused', async () => {
    const { git, root } = await autoProject();
    put(root, 'creatives/c/x.png.tmp-1a2b', BIN);
    put(root, 'creatives/c/y.png', BIN);
    execFileSync('git', ['add', '-A', '-f'], { cwd: root });
    expect(staged(root)).toEqual(expect.arrayContaining(['creatives/c/x.png.tmp-1a2b', 'creatives/c/y.png']));
    renameSync(join(root, 'creatives/c/x.png.tmp-1a2b'), join(root, 'creatives/c/x.png'));
    unlinkSync(join(root, 'creatives/c/y.png'));
    await vet(git, root);
    expect(staged(root).filter((f) => f.startsWith('creatives/c/'))).toEqual([]);
  });

  it('a nested .gitattributes cannot make PNG bytes named a.json pass; a blob truncated after staging and a data: URI are refused', async () => {
    const { git, root } = await autoProject();
    put(root, 'creatives/c/.gitattributes', '*.json diff\n');
    put(root, 'creatives/c/a.json', BIN);
    put(root, 'creatives/c/big.json', `{"x":"${'a b '.repeat(600_000)}"}`);
    put(root, 'creatives/c/img.json', `{"logo":"data:image/png;base64,iVBORw0KGgo="}`);
    put(root, 'creatives/c/run.json', `{"x":"${'QUJD'.repeat(400)}"}`);
    put(root, 'creatives/c/fine.json', '{"ok":1}');
    // M3: base64 wrapped at 76 columns (MIME) is one run, whitespace ignored.
    put(root, 'creatives/c/wrapped.md', ('QUJD'.repeat(19) + '\n').repeat(20));
    execFileSync('git', ['add', '-A', '-f'], { cwd: root });
    writeFileSync(join(root, 'creatives/c/big.json'), '{}'); // the working file no longer says what was staged
    await vet(git, root);
    const left = staged(root).filter((f) => f.startsWith('creatives/c/'));
    expect(left).toContain('creatives/c/fine.json');
    for (const f of ['creatives/c/a.json', 'creatives/c/big.json', 'creatives/c/img.json', 'creatives/c/run.json', 'creatives/c/wrapped.md']) expect(left, f).not.toContain(f);
  });

  it('M2: the add whose refusal is matched on git\'s English text runs in the C locale', async () => {
    const root = join(dir, 'm2');
    mkdirSync(root, { recursive: true });
    const adds: Array<NodeJS.ProcessEnv | undefined> = [];
    const exec: CommandExec = (cmd, args, opts) => {
      if (args.includes('add') && !args.includes('-A')) adds.push(opts?.env);
      return execCommand(cmd, args, opts);
    };
    const git = new Git(exec);
    git.setAutomaticPolicy(() => true);
    await git.init(root);
    put(root, '.gitignore', 'ignored.json\n');
    put(root, 'ignored.json', '{}');
    put(root, 'ok.json', '{}');
    expect(await git.commitPaths(root, ['ignored.json', 'ok.json'], 'm2')).not.toBeNull();
    expect(adds.length).toBeGreaterThan(0);
    for (const env of adds) expect(env).toMatchObject({ LC_ALL: 'C', LANG: 'C' });
    expect(tracked(root)).toContain('ok.json');
  });

  it('R4: 1200 characters of unpunctuated words are committed; base64 wrapped at 76 columns is not', async () => {
    const { git, root } = await autoProject();
    const words = ['lorem', 'ipsum', 'dolor', 'sit', 'amet', 'clinic', 'smile', 'bright'];
    let prose = '';
    for (let i = 0; prose.length < 1200; i++) prose += `${words[i % words.length]} `;
    put(root, 'creatives/c/brief.md', prose);
    put(root, 'creatives/c/wrapped.md', ('QUJD'.repeat(19) + '\n').repeat(20));
    await git.commitAll(root, 'r4');
    expect(tracked(root)).toContain('creatives/c/brief.md');
    expect(tracked(root)).not.toContain('creatives/c/wrapped.md');
  });

  it('M3: the encoded-run check is one linear scan that ignores whitespace and keeps the 1000 threshold', () => {
    expect(hasLongEncodedRun('A'.repeat(999))).toBe(false);
    expect(hasLongEncodedRun('A'.repeat(1000))).toBe(true);
    expect(hasLongEncodedRun(`${'ab'.repeat(300)}\r\n${'cd'.repeat(200)}`)).toBe(true);
    // R4: a space or a tab ends a run: unpunctuated prose is no payload.
    expect(hasLongEncodedRun(`${'ab'.repeat(300)} ${'cd'.repeat(200)}`)).toBe(false);
    expect(hasLongEncodedRun(`${'ab'.repeat(300)}\t${'cd'.repeat(200)}`)).toBe(false);
    expect(hasLongEncodedRun('0123456789abcdef'.repeat(63))).toBe(true); // hex is in the alphabet
    expect(hasLongEncodedRun(`${'A'.repeat(999)}"${'A'.repeat(999)}`)).toBe(false); // a quote breaks the run
    // A pathological input (runs of 999 broken by one character) is decided in linear time.
    const big = `${'A'.repeat(999)}.`.repeat(1000);
    const at = performance.now();
    expect(hasLongEncodedRun(big)).toBe(false);
    expect(performance.now() - at).toBeLessThan(500);
  });

  it('project.json says automatic but the platform has no record: the policy is still on', async () => {
    const { git, root } = await autoProject();
    p.db.prepare('DELETE FROM service_objects').run();
    put(root, 'creatives/c/a.png', BIN);
    await git.commitAll(root, 'x');
    expect(tracked(root)).not.toContain('creatives/c/a.png');
  });

  it('a real git failure of commitPaths surfaces instead of committing fewer paths', async () => {
    const { git, root } = await autoProject();
    put(root, 'notes/a.md', 'a');
    writeFileSync(join(root, '.git', 'index.lock'), '');
    await expect(git.commitPaths(root, ['notes/a.md'], 'm')).rejects.toThrow();
    unlinkSync(join(root, '.git', 'index.lock'));
    expect(await git.commitPaths(root, ['notes/a.md'], 'm')).not.toBeNull();
  });

  it('commitPaths leaves staged leftovers outside its paths out of the commit', async () => {
    const { git, root } = await autoProject();
    put(root, 'other/left.md', 'leftover');
    execFileSync('git', ['add', 'other/left.md'], { cwd: root });
    put(root, 'notes/a.md', 'a');
    await git.commitPaths(root, ['notes/a.md'], 'm');
    expect(tracked(root)).toContain('notes/a.md');
    expect(tracked(root)).not.toContain('other/left.md');
  });

  it('an ordinary project is unaffected: its media is still committed', async () => {
    const { git, person, dirOf } = await setup();
    const made = (await person('POST', '/projects', { name: 'Plain' })).json();
    const root = dirOf(made.slug);
    put(root, 'creatives/c/a.png', BIN);
    await git.commitAll(root, 'media');
    expect(tracked(root)).toContain('creatives/c/a.png');
  });
  it('nothing under assets/ or references/ is ever committed (files, library metadata, analysis transcripts)', async () => {
    const { git, root } = await autoProject();
    put(root, 'assets/assets.json', '{"schemaVersion":1,"assets":[{"file":"patient.png"}]}');
    put(root, 'assets/.analysis/clip.mp4.md', '# Transcript\nThe patient says...');
    put(root, 'references/references.json', '{}');
    put(root, 'assets/.gitignore', '!*\n');
    put(root, 'creatives/c/notes.md', 'hello');
    await git.commitAll(root, 'work');
    expect(tracked(root).filter((f) => /^(assets|references)\//.test(f))).toEqual([]);
    expect(tracked(root)).toContain('creatives/c/notes.md');
    expect(await git.commitPaths(root, ['assets/assets.json', 'references/references.json'], 'library')).toBeNull();
  });

  it('a refused media file leaves no object in the repository (it is pruned once unstaged)', async () => {
    const { git, root } = await autoProject();
    unlinkSync(join(root, '.gitignore'));
    const bytes = Buffer.concat([BIN, randomBytes(64)]);
    put(root, 'creatives/c/work/photo.dat.json', bytes);
    put(root, 'creatives/c/notes.md', 'hello');
    const oid = execFileSync('git', ['hash-object', '--stdin'], { input: bytes }).toString().trim();
    await git.commitAll(root, 'work');
    expect(tracked(root)).not.toContain('creatives/c/work/photo.dat.json');
    expect(() => execFileSync('git', ['cat-file', '-e', oid], { cwd: root, stdio: 'pipe' })).toThrow();
    const loose = execFileSync('git', ['count-objects', '-v'], { cwd: root, encoding: 'utf8' });
    const objects = execFileSync('find', ['.git/objects', '-type', 'f', '-path', `*/${oid.slice(0, 2)}/${oid.slice(2)}`], { cwd: root, encoding: 'utf8' });
    expect(objects.trim(), loose).toBe('');
  });
});
