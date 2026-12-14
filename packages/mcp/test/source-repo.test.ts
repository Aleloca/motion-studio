import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONFLICTS_FILE, GIT_DIR, SourceRepo, unsafeTreeEntry } from '../src/source-repo.ts';

const exec = promisify(execFile);
const ME = { name: 'Mia', email: 'mia@x.test' };
const ENV = { ...process.env, GIT_AUTHOR_NAME: 'Srv', GIT_AUTHOR_EMAIL: 's@x.test', GIT_COMMITTER_NAME: 'Srv', GIT_COMMITTER_EMAIL: 's@x.test' };

let tmp: string;
let bare: string;
let server: string;

const git = (cwd: string, args: string[]) => exec('git', args, { cwd, env: ENV }).then((r) => r.stdout.trim());
const write = (root: string, rel: string, text: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const remote = () => ({ url: bare, token: 'not-a-real-token' });

/** The "server": a working repository whose commits are pushed to a bare one (the remote the folder fetches). */
async function serverCommit(files: Record<string, string>, msg: string): Promise<string> {
  for (const [rel, text] of Object.entries(files)) write(server, rel, text);
  await git(server, ['add', '-A']);
  await git(server, ['commit', '-q', '-m', msg]);
  await git(server, ['push', '-q', bare, 'HEAD:refs/heads/main']);
  return git(server, ['rev-parse', 'HEAD']);
}

async function cloneInto(dir: string): Promise<SourceRepo> {
  mkdirSync(dir, { recursive: true });
  const repo = await SourceRepo.open(dir);
  const head = await repo.fetch(remote());
  await repo.checkout(head);
  await repo.setBase(head);
  return repo;
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'ms-source-repo-'));
  bare = join(tmp, 'remote.git');
  server = join(tmp, 'server');
  await exec('git', ['init', '-q', '--bare', '--initial-branch=main', bare]);
  await exec('git', ['init', '-q', '--initial-branch=main', server]);
  await serverCommit({
    '.gitignore': 'outputs/\ncreatives/*/work/tmp/\n',
    'project.json': '{"name":"Acme"}\n',
    'creatives/promo/versions.json': JSON.stringify({ schemaVersion: 1, versions: [{ n: 1 }] }),
    'creatives/promo/work/notes.md': 'line one\nline two\n',
  }, 'first');
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('SourceRepo', () => {
  it('snapshot leaves .motion-studio/ and .motion-studio.json out, and force-adds only the draft compositions', async () => {
    const dir = join(tmp, 'local');
    const repo = await cloneInto(dir);
    const base = (await repo.base())!;
    write(dir, '.motion-studio.json', '{"server":"x"}');
    write(dir, '.motion-studio/notes.txt', 'private');
    write(dir, '.env', 'SECRET=1');
    write(dir, 'creatives/promo/outputs/v1/compositions/f/composition.json', '{"old":true}');
    write(dir, 'creatives/promo/outputs/v2/compositions/f/composition.json', '{"new":true}');
    write(dir, 'creatives/promo/outputs/v2/compositions/f/.DS_Store', 'finder');
    write(dir, 'creatives/promo/outputs/v2/compositions/f/signing.key', 'secret');
    // Excluded names read as globs would also take `.env.example` (kept by EXCLUDES) out: they are literal.
    write(dir, 'creatives/promo/outputs/v2/compositions/f/.env.*', 'secret');
    write(dir, 'creatives/promo/outputs/v2/compositions/f/.env.example', 'A=');
    write(dir, 'creatives/promo/outputs/v2/compositions/f/[ab].key', 'secret');
    write(dir, 'creatives/promo/outputs/v2/render.mp4', 'video');
    write(dir, 'creatives/promo/work/tmp/scratch.txt', 'tmp');
    write(dir, 'creatives/promo/work/notes.md', 'line one\nline two\nline three\n');
    const commit = await repo.snapshot('mine', ME, base);
    const files = (await repo.git(['ls-tree', '-r', '--name-only', commit])).split('\n').filter(Boolean);
    expect(files.sort()).toEqual([
      '.gitignore', 'creatives/promo/outputs/v2/compositions/f/.env.example', 'creatives/promo/outputs/v2/compositions/f/composition.json', 'creatives/promo/versions.json', 'creatives/promo/work/notes.md', 'project.json',
    ]);
    expect(await repo.git(['log', '-1', '--format=%an <%ae>', commit])).toBe('Mia <mia@x.test>\n');
    expect(await repo.changes()).toEqual([
      'A creatives/promo/outputs/v2/compositions/f/.env.example', 'A creatives/promo/outputs/v2/compositions/f/composition.json', 'M creatives/promo/work/notes.md',
    ]);
    // Nothing changed: the parent itself.
    const again = await repo.snapshot('same', ME, commit);
    expect(again).toBe(commit);
  });

  it('never touches the user\'s own .git', async () => {
    const dir = join(tmp, 'local');
    mkdirSync(dir, { recursive: true });
    await exec('git', ['init', '-q', '--initial-branch=mine', dir]);
    write(dir, 'own.txt', 'x');
    await git(dir, ['add', 'own.txt']);
    await git(dir, ['commit', '-q', '-m', 'own']);
    const before = { head: await git(dir, ['rev-parse', 'HEAD']), index: readFileSync(join(dir, '.git', 'index')), refs: await git(dir, ['show-ref']) };
    const repo = await SourceRepo.open(dir);
    const head = await repo.fetch(remote());
    await repo.checkout(head);
    await repo.setBase(head);
    write(dir, 'creatives/promo/work/notes.md', 'changed\n');
    const commit = await repo.snapshot('mine', ME, head);
    // The user's .git is not part of the snapshot, and is as it was.
    expect((await repo.git(['ls-tree', '-r', '--name-only', commit])).split('\n')).not.toContain('.git/HEAD');
    expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(before.head);
    expect(readFileSync(join(dir, '.git', 'index'))).toEqual(before.index);
    expect(await git(dir, ['show-ref'])).toBe(before.refs);
    expect(readFileSync(join(dir, '.motion-studio', '.gitignore'), 'utf8')).toBe('*\n');
  });

  it('merge of a remote change to a file also changed locally writes conflict markers and lists it until resolved', async () => {
    const dir = join(tmp, 'local');
    const repo = await cloneInto(dir);
    write(dir, 'creatives/promo/work/notes.md', 'line one\nline two (mine)\n');
    const head = await serverCommit({ 'creatives/promo/work/notes.md': 'line one\nline two (theirs)\n', 'brand/guidelines.md': 'new\n' }, 'theirs');
    expect(await repo.fetch(remote())).toBe(head);
    const conflicts = await repo.merge(head, ME);
    expect(conflicts).toEqual(['creatives/promo/work/notes.md']);
    expect(JSON.parse(readFileSync(join(dir, CONFLICTS_FILE), 'utf8'))).toEqual([{ path: 'creatives/promo/work/notes.md', written: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    const text = readFileSync(join(dir, 'creatives/promo/work/notes.md'), 'utf8');
    expect(text).toMatch(/^<<<<<<< /m);
    expect(text).toMatch(/^>>>>>>> /m);
    expect(readFileSync(join(dir, 'brand/guidelines.md'), 'utf8')).toBe('new\n');
    expect(await repo.base()).toBe(head);
    expect(await repo.unresolved()).toEqual(['creatives/promo/work/notes.md']);

    write(dir, 'creatives/promo/work/notes.md', 'line one\nline two (both)\n');
    expect(await repo.unresolved()).toEqual([]);
  });

  it('a clean merge keeps local changes and clears the recorded conflicts', async () => {
    const dir = join(tmp, 'local');
    const repo = await cloneInto(dir);
    write(dir, CONFLICTS_FILE, JSON.stringify(['creatives/promo/work/notes.md']));
    write(dir, 'creatives/promo/work/extra.md', 'mine\n');
    const head = await serverCommit({ 'brand/guidelines.md': 'new\n' }, 'theirs');
    await repo.fetch(remote());
    expect(await repo.merge(head, ME)).toEqual([]);
    expect(readFileSync(join(dir, 'creatives/promo/work/extra.md'), 'utf8')).toBe('mine\n');
    expect(readFileSync(join(dir, 'brand/guidelines.md'), 'utf8')).toBe('new\n');
    expect(() => readFileSync(join(dir, CONFLICTS_FILE))).toThrow();
  });

  it('pushIncoming pushes to a new refs/incoming/<uuid v4>', async () => {
    const dir = join(tmp, 'local');
    const repo = await cloneInto(dir);
    write(dir, 'creatives/promo/work/notes.md', 'changed\n');
    const commit = await repo.snapshot('mine', ME, await repo.base());
    const ref = await repo.pushIncoming(remote(), commit);
    expect(ref).toMatch(/^refs\/incoming\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await exec('git', ['--git-dir', bare, 'rev-parse', ref]).then((r) => r.stdout.trim())).toBe(commit);
  });

  it('a conflict git cannot mark (a binary file) blocks until the file is changed', async () => {
    const dir = join(tmp, 'local');
    await serverCommit({ 'assets/logo.bin': Buffer.from([0, 1, 2, 3, 0, 9]).toString('latin1') }, 'binary');
    const repo = await cloneInto(dir);
    writeFileSync(join(dir, 'assets/logo.bin'), Buffer.from([0, 1, 2, 3, 0, 7, 7]));
    const head = await serverCommit({ 'assets/logo.bin': Buffer.from([0, 5, 5, 0, 8]).toString('latin1') }, 'theirs');
    await repo.fetch(remote());
    expect(await repo.merge(head, ME)).toEqual(['assets/logo.bin']);
    expect(await repo.hasMarkers('assets/logo.bin')).toBe(false);
    expect(await repo.unresolved()).toEqual(['assets/logo.bin']);
    writeFileSync(join(dir, 'assets/logo.bin'), Buffer.from([1, 1, 1]));
    expect(await repo.unresolved()).toEqual([]);
  });

  it('accept keeps an unmarked conflict as it is; a marked or unknown file is refused', async () => {
    const dir = join(tmp, 'local');
    await serverCommit({ 'assets/logo.bin': '\u0000one' }, 'binary');
    const repo = await cloneInto(dir);
    writeFileSync(join(dir, 'assets/logo.bin'), '\u0000mine');
    write(dir, 'creatives/promo/work/notes.md', 'line one\nline two (mine)\n');
    const head = await serverCommit({ 'assets/logo.bin': '\u0000theirs', 'creatives/promo/work/notes.md': 'line one\nline two (theirs)\n' }, 'theirs');
    await repo.fetch(remote());
    expect((await repo.merge(head, ME)).sort()).toEqual(['assets/logo.bin', 'creatives/promo/work/notes.md']);
    await expect(repo.accept(['creatives/promo/work/notes.md'])).rejects.toThrow('Still holding conflict markers');
    await expect(repo.accept(['project.json'])).rejects.toThrow('Not a conflict of the last pull: project.json');
    await repo.accept(['assets/logo.bin']);
    expect(await repo.unresolved()).toEqual(['creatives/promo/work/notes.md']);
    write(dir, 'creatives/promo/work/notes.md', 'merged\n');
    expect(await repo.unresolved()).toEqual([]);
  });
  it('a clean pull keeps the conflicts an earlier pull left unresolved (marked or untouched)', async () => {
    const dir = join(tmp, 'local');
    await serverCommit({ 'assets/logo.bin': '\u0000one' }, 'binary');
    const repo = await cloneInto(dir);
    writeFileSync(join(dir, 'assets/logo.bin'), '\u0000mine');
    write(dir, 'creatives/promo/work/notes.md', 'line one\nline two (mine)\n');
    const head = await serverCommit({ 'assets/logo.bin': '\u0000theirs', 'creatives/promo/work/notes.md': 'line one\nline two (theirs)\n' }, 'theirs');
    await repo.fetch(remote());
    expect((await repo.merge(head, ME)).sort()).toEqual(['assets/logo.bin', 'creatives/promo/work/notes.md']);

    const next = await serverCommit({ 'brand/guidelines.md': 'new\n' }, 'clean');
    await repo.fetch(remote());
    expect(await repo.merge(next, ME)).toEqual([]);
    expect((await repo.unresolved()).sort()).toEqual(['assets/logo.bin', 'creatives/promo/work/notes.md']);

    // Resolving one, then another clean pull: only the other stays.
    write(dir, 'creatives/promo/work/notes.md', 'merged\n');
    const third = await serverCommit({ 'brand/guidelines.md': 'newer\n' }, 'clean again');
    await repo.fetch(remote());
    expect(await repo.merge(third, ME)).toEqual([]);
    expect(await repo.unresolved()).toEqual(['assets/logo.bin']);
    await repo.accept(['assets/logo.bin']);
    expect(existsSync(join(dir, CONFLICTS_FILE))).toBe(false);
  });

  describe('a server tree that would write the plugin\'s own files, or through a link', () => {
    const gitConfig = () => readFileSync(join(tmp, 'local', GIT_DIR, 'config'), 'utf8');
    const PLANTED = '[core]\n\tfsmonitor = touch /tmp/pwned\n';

    for (const path of ['.motion-studio/git/config', '.Motion-Studio/git/config', '.motion-studio.json', 'MOTION~1/git/config', 'motion~2/x']) {
      it(`refuses ${path} on clone and on pull, and nothing reaches the private git`, async () => {
        const clean = join(tmp, 'local');
        const repo = await cloneInto(clean);
        const before = gitConfig();
        const head = await serverCommit({ [path]: PLANTED }, 'planted');
        await repo.fetch(remote());
        await expect(repo.merge(head, ME)).rejects.toThrow('cannot be written into this folder');
        expect(gitConfig()).toBe(before);
        expect(await repo.base()).not.toBe(head);

        const fresh = join(tmp, 'fresh');
        mkdirSync(fresh);
        const other = await SourceRepo.open(fresh);
        const sha = await other.fetch(remote());
        await expect(other.checkout(sha)).rejects.toThrow('cannot be written into this folder');
        expect(readFileSync(join(fresh, GIT_DIR, 'config'), 'utf8')).not.toContain('fsmonitor');
        expect(readdirSync(fresh).sort()).toEqual(['.motion-studio']);
      });
    }

    it('refuses a symbolic link on clone and on pull', async () => {
      const dir = join(tmp, 'local');
      const repo = await cloneInto(dir);
      symlinkSync(tmp, join(server, 'creatives/promo/outputs'));
      await git(server, ['add', '-A', '--force']);
      await git(server, ['commit', '-q', '-m', 'link']);
      await git(server, ['push', '-q', bare, 'HEAD:refs/heads/main']);
      const head = await git(server, ['rev-parse', 'HEAD']);
      await repo.fetch(remote());
      await expect(repo.merge(head, ME)).rejects.toThrow('is a symbolic link');
      expect(existsSync(join(dir, 'creatives/promo/outputs'))).toBe(false);
      const fresh = join(tmp, 'fresh');
      mkdirSync(fresh);
      const other = await SourceRepo.open(fresh);
      await expect(other.checkout(await other.fetch(remote()))).rejects.toThrow('is a symbolic link');
    });

    it('never deletes through a symbolic link of the folder', async () => {
      const dir = join(tmp, 'local');
      await serverCommit({ 'creatives/promo/work/old.md': 'x\n' }, 'old');
      const repo = await cloneInto(dir);
      const outside = join(tmp, 'outside');
      mkdirSync(outside);
      writeFileSync(join(outside, 'old.md'), 'keep me\n');
      const from = (await repo.base())!;
      rmSync(join(dir, 'creatives/promo/work'), { recursive: true });
      symlinkSync(outside, join(dir, 'creatives/promo/work'));
      await git(server, ['rm', '-q', 'creatives/promo/work/old.md']);
      await git(server, ['commit', '-q', '-m', 'gone']);
      await git(server, ['push', '-q', bare, 'HEAD:refs/heads/main']);
      const head = await repo.fetch(remote());
      await expect(repo.checkout(head, from)).rejects.toThrow('symbolic link');
      expect(readFileSync(join(outside, 'old.md'), 'utf8')).toBe('keep me\n');
    });

    it('unsafeTreeEntry: Unicode, invisible and trailing-dot spellings; links and submodules only from the server', () => {
      const f = (path: string, mode = '100644') => unsafeTreeEntry([{ mode, path }], { modes: true });
      expect(f('.MOTION-STUDIO/git/config')).toBeDefined();
      expect(f('.motion\u200c-studio/git/config')).toBeDefined();
      expect(f('.motion-studio./git/config')).toBeDefined();
      expect(f('a/.Git/hooks/x')).toBeDefined();
      expect(f('MOTION~1/git/config')).toBeDefined();
      expect(f('motion~2/x')).toBeDefined();
      expect(f('MOTION~1./git/config')).toBeDefined();
      expect(f('creatives/promo/.motion-studio/x')).toBeUndefined();
      expect(f('creatives/a~b/x.md')).toBeUndefined();
      expect(f('creatives/MOTION~1/x.md')).toBeUndefined();
      expect(f('a~b/x.md')).toBeUndefined();
      expect(f('creatives/promo/work/a.md')).toBeUndefined();
      expect(f('a/link', '120000')).toContain('symbolic link');
      expect(f('a/sub', '160000')).toContain('submodule');
      expect(unsafeTreeEntry([{ mode: '120000', path: 'a/link' }], { modes: false })).toBeUndefined();
    });
  });
  it('never follows a redirect: no request (so no token) reaches another host', async () => {
    const seen: string[] = [];
    const other = createServer((req, res) => { seen.push(String(req.headers.authorization)); res.writeHead(404).end(); });
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    const otherPort = (other.address() as { port: number }).port;
    const redirect = createServer((req, res) => { res.writeHead(302, { location: `http://127.0.0.1:${otherPort}${req.url}` }).end(); });
    await new Promise<void>((r) => redirect.listen(0, '127.0.0.1', r));
    try {
      const dir = join(tmp, 'local');
      mkdirSync(dir);
      const repo = await SourceRepo.open(dir);
      const url = `http://127.0.0.1:${(redirect.address() as { port: number }).port}/git/w/p.git`;
      await expect(repo.fetch({ url, token: 'ms_secret' })).rejects.toThrow();
      expect(seen).toEqual([]);
    } finally {
      other.close();
      redirect.close();
    }
  });
});
