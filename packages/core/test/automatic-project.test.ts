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
import { Git } from '../src/git.ts';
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
    const archive = await person('POST', `/projects/${auto.slug}/archive`);
    expect(archive.statusCode, archive.body).toBe(409);
    expect(archive.json().code).toBe('automatic-project');
    const del = await person('DELETE', `/projects/${auto.slug}`);
    expect(del.statusCode, del.body).toBe(409);
    expect(del.json().code).toBe('automatic-project');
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
    put(root, 'assets/.gitignore', '!*.png\n!*.jfif\n');
    put(root, 'assets/a.png', BIN);
    put(root, 'assets/photo.jfif', 'text that looks fine');
    put(root, 'assets/scan', BIN);
    put(root, 'assets/big.json', `{"x":"${'a'.repeat(2 * 1024 * 1024)}"}`);
    put(root, 'assets/bin.json', BIN);
    put(root, 'assets/ok.json', '{"ok":true}');
    put(root, 'assets/pic.svg', '<svg/>');
    expect(await git.commitAll(root, 'work')).not.toBeNull();
    const files = tracked(root);
    expect(files).toEqual(expect.arrayContaining(['project.json', 'assets/ok.json', 'assets/.gitignore']));
    for (const f of ['assets/a.png', 'assets/photo.jfif', 'assets/scan', 'assets/big.json', 'assets/bin.json', 'assets/pic.svg']) expect(files, f).not.toContain(f);
  });

  it('with the .gitignore deleted nothing media is committed; commitPaths skips a refused path without failing', async () => {
    const { git, root } = await autoProject();
    unlinkSync(join(root, '.gitignore'));
    put(root, 'creatives/c/work/b.JPG', BIN);
    put(root, 'creatives/c/notes.md', 'hello');
    await git.commitAll(root, 'work');
    expect(tracked(root).filter((f) => /jpg/i.test(f))).toEqual([]);
    put(root, 'assets/c.mp4', BIN);
    put(root, 'assets/c.json', '{}');
    const sha = await git.commitPaths(root, ['assets/c.mp4', 'assets/c.json'], 'paths');
    expect(sha).not.toBeNull();
    expect(tracked(root)).toContain('assets/c.json');
    expect(tracked(root)).not.toContain('assets/c.mp4');
    expect(await git.commitPaths(root, ['assets/c.mp4'], 'only media')).toBeNull();
  });

  it('removing `automatic` from project.json lifts neither the Git policy nor the no-trash guard', async () => {
    const { git, root, slug, person } = await autoProject();
    const file = join(root, 'project.json');
    const pj = JSON.parse(execFileSync('cat', [file], { encoding: 'utf8' })) as Record<string, unknown>;
    delete pj.automatic;
    writeFileSync(file, JSON.stringify(pj, null, 2));
    put(root, 'assets/a.png', BIN);
    await git.commitAll(root, 'edited');
    expect(tracked(root)).not.toContain('assets/a.png');
    expect((await person('POST', `/projects/${slug}/archive`)).statusCode).toBe(409);
    expect((await person('DELETE', `/projects/${slug}`)).statusCode).toBe(409);
  });

  const staged = (root: string) => execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  const vet = (git: Git, root: string) => (git as unknown as { unstageDisallowed(d: string): Promise<Set<string>> }).unstageDisallowed(root);

  it('decides from the staged blob: a file renamed or removed after `add` (atomic writes) is still refused', async () => {
    const { git, root } = await autoProject();
    put(root, 'assets/x.png.tmp-1a2b', BIN);
    put(root, 'assets/y.png', BIN);
    execFileSync('git', ['add', '-A', '-f'], { cwd: root });
    expect(staged(root)).toEqual(expect.arrayContaining(['assets/x.png.tmp-1a2b', 'assets/y.png']));
    renameSync(join(root, 'assets/x.png.tmp-1a2b'), join(root, 'assets/x.png'));
    unlinkSync(join(root, 'assets/y.png'));
    await vet(git, root);
    expect(staged(root).filter((f) => f.startsWith('assets/'))).toEqual([]);
  });

  it('a nested .gitattributes cannot make PNG bytes named a.json pass; a blob truncated after staging and a data: URI are refused', async () => {
    const { git, root } = await autoProject();
    put(root, 'assets/.gitattributes', '*.json diff\n');
    put(root, 'assets/a.json', BIN);
    put(root, 'assets/big.json', `{"x":"${'a b '.repeat(600_000)}"}`);
    put(root, 'assets/img.json', `{"logo":"data:image/png;base64,iVBORw0KGgo="}`);
    put(root, 'assets/run.json', `{"x":"${'QUJD'.repeat(400)}"}`);
    put(root, 'assets/fine.json', '{"ok":1}');
    execFileSync('git', ['add', '-A', '-f'], { cwd: root });
    writeFileSync(join(root, 'assets/big.json'), '{}'); // the working file no longer says what was staged
    await vet(git, root);
    const left = staged(root).filter((f) => f.startsWith('assets/'));
    expect(left).toContain('assets/fine.json');
    for (const f of ['assets/a.json', 'assets/big.json', 'assets/img.json', 'assets/run.json']) expect(left, f).not.toContain(f);
  });

  it('project.json says automatic but the platform has no record: the policy is still on', async () => {
    const { git, root } = await autoProject();
    p.db.prepare('DELETE FROM service_objects').run();
    put(root, 'assets/a.png', BIN);
    await git.commitAll(root, 'x');
    expect(tracked(root)).not.toContain('assets/a.png');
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
    put(root, 'assets/a.png', BIN);
    await git.commitAll(root, 'media');
    expect(tracked(root)).toContain('assets/a.png');
  });
});
