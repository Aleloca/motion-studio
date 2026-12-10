// @vitest-environment node
/**
 * Server phase 2, Task 5: the workspaces' git credentials and codebase store (spec §2.15, §16). Never touches the network:
 * git clones a local bare repository over `file://` (enabled by `allowFileUrlsForTests`), host checks use a fake
 * `resolveHost`, and https clones go to a fake git runner that only records what it was given.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Git } from '../src/git.ts';
import { t } from '../src/i18n.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { CodebaseStore, inspectZip, type GitRunner, type GitRunResult } from '../src/platform/codebases.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { StorageService } from '../src/platform/storage/storage-service.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { MemoryObjectStore } from './helpers/memory-object-store.ts';

const PW = 'correct horse battery';
const ADMIN = { userId: 'u-admin', label: 'boss@x.test' };
const TOKEN = 'ghp_SUPERSECRETtoken1234567890';

let dir: string;
let p: PlatformDb;
let key: Buffer;
let audit: AuditLog;
let ws: string;
let app: FastifyInstance | undefined;
const stores: CodebaseStore[] = [];
const clock = () => Date.UTC(2026, 11, 10, 12, 0, 0);

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x.test', '-c', 'init.defaultBranch=main', ...args], { cwd, stdio: 'pipe' }).toString();

/** A bare repository with one commit (`README.md`, `src/a.ts`), and a working copy to push more commits from. */
function makeRepo(): { url: string; work: string; commit: (file: string, text: string) => void } {
  const bare = join(dir, 'remote.git');
  const work = join(dir, 'work');
  mkdirSync(bare);
  mkdirSync(work);
  git(bare, 'init', '--bare', '-q');
  git(work, 'init', '-q');
  const commit = (file: string, text: string) => {
    mkdirSync(join(work, file, '..'), { recursive: true });
    writeFileSync(join(work, file), text);
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', `edit ${file}`);
    git(work, 'push', '-q', bare, 'HEAD:main');
  };
  commit('README.md', 'v1');
  commit('src/a.ts', 'export const a = 1;\n');
  return { url: pathToFileURL(bare).href, work, commit };
}

// ---- a minimal STORE-only zip writer (entries with any name, unix mode bits) ----
interface ZipEntry {
  name: string | Buffer; data?: string | Buffer; mode?: number; flags?: number; extra?: Buffer; cp437?: boolean;
  /** Deflate the data (method 8); or any other method number, written as is. */
  method?: number;
  /** Lies: another uncompressed size, CRC, or name in the local header. */
  declared?: number; crc?: number; localName?: string;
}
function makeZip(entries: ZipEntry[], o: { comment?: Buffer; zip64?: boolean; count?: number; prepend?: Buffer } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = typeof e.name === 'string' ? Buffer.from(e.name, 'utf8') : e.name;
    const localName = e.localName === undefined ? name : Buffer.from(e.localName, 'utf8');
    const plain = typeof e.data === 'string' || e.data === undefined ? Buffer.from(e.data ?? '', 'utf8') : e.data;
    const method = e.method ?? 0;
    const data = method === 8 ? deflateRawSync(plain) : plain;
    const crc = e.crc ?? crc32(plain);
    const usize = e.declared ?? plain.length;
    const mode = e.mode ?? (name.toString('latin1').endsWith('/') ? 0o040755 : 0o100644);
    const extra = e.extra ?? Buffer.alloc(0);
    const flags = (e.cp437 ? 0 : 0x800) | (e.flags ?? 0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(usize, 22);
    local.writeUInt16LE(localName.length, 26); local.writeUInt16LE(extra.length, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE((3 << 8) | 20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10); central.writeUInt32LE(0, 12); central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(usize, 24); central.writeUInt16LE(name.length, 28); central.writeUInt16LE(extra.length, 30); central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34); central.writeUInt16LE(0, 36); central.writeUInt32LE((mode << 16) >>> 0, 38); central.writeUInt32LE(offset, 42);
    locals.push(local, localName, extra, data);
    centrals.push(central, name, extra);
    offset += 30 + localName.length + extra.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const count = o.count ?? entries.length;
  const comment = o.comment ?? Buffer.alloc(0);
  const head = o.prepend ?? Buffer.alloc(0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(comment.length, 20);
  if (!o.zip64) {
    end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10);
    end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([head, ...locals, cd, end, comment]);
  }
  // Zip64: the counts, size and offset live in the zip64 end record, found through its locator.
  const rec = Buffer.alloc(56);
  rec.writeUInt32LE(0x06064b50, 0); rec.writeBigUInt64LE(44n, 4); rec.writeUInt16LE(45, 12); rec.writeUInt16LE(45, 14);
  rec.writeBigUInt64LE(BigInt(count), 24); rec.writeBigUInt64LE(BigInt(count), 32);
  rec.writeBigUInt64LE(BigInt(cd.length), 40); rec.writeBigUInt64LE(BigInt(offset), 48);
  const loc = Buffer.alloc(20);
  loc.writeUInt32LE(0x07064b50, 0); loc.writeBigUInt64LE(BigInt(offset + cd.length), 8); loc.writeUInt32LE(1, 16);
  end.writeUInt16LE(0xffff, 8); end.writeUInt16LE(0xffff, 10); end.writeUInt32LE(0xffffffff, 12); end.writeUInt32LE(0xffffffff, 16);
  return Buffer.concat([head, ...locals, cd, rec, loc, end, comment]);
}
/** A Unicode Path extra field (0x7075) naming `path`, with the CRC of the header name it stands for (unzip checks it). */
const unicodePath = (path: string, header: Buffer = Buffer.alloc(0)): Buffer => {
  const name = Buffer.from(path, 'utf8');
  const head = Buffer.alloc(9);
  head.writeUInt16LE(0x7075, 0); head.writeUInt16LE(5 + name.length, 2); head.writeUInt8(1, 4); head.writeUInt32LE(crc32(header), 5);
  return Buffer.concat([head, name]);
};
const zipBytesFile = (bytes: Buffer): string => {
  const f = join(dir, `up-${randomBytes(4).toString('hex')}.zip`);
  writeFileSync(f, bytes);
  return f;
};
const zipFile = (entries: ZipEntry[]): string => {
  const f = join(dir, `up-${randomBytes(4).toString('hex')}.zip`);
  writeFileSync(f, makeZip(entries));
  return f;
};

/** A fake git: answers `--version`, records every clone, writes one file into the target folder. */
function fakeGit(o: { version?: string; fail?: string } = {}) {
  const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
  const runner: GitRunner = async (args, opts): Promise<GitRunResult> => {
    calls.push({ args, env: opts.env });
    if (args[0] === '--version') return { code: 0, stdout: `git version ${o.version ?? '2.54.0'}\n`, stderr: '' };
    if (o.fail) return { code: 128, stdout: '', stderr: o.fail };
    const target = args[args.length - 1]!;
    mkdirSync(join(target, '.git'), { recursive: true });
    writeFileSync(join(target, 'index.ts'), 'x');
    return { code: 0, stdout: '', stderr: '' };
  };
  return { runner, calls, clones: () => calls.filter((c) => c.args.includes('clone')) };
}

const PUBLIC = async () => ['93.184.216.34'];

function newStore(opts: ConstructorParameters<typeof CodebaseStore>[4] = {}): CodebaseStore {
  const s = new CodebaseStore(p, key, dir, audit, { now: clock, ...opts });
  stores.push(s);
  return s;
}

function walk(root: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(root)) {
    const full = join(root, name);
    out.push(full);
    if (lstatSync(full).isDirectory()) out.push(...walk(full));
  }
  return out;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-platform-codebases-'));
  p = openPlatformDb(dir);
  key = randomBytes(32);
  audit = new AuditLog(p, clock);
  ws = new Workspaces(p, dir, clock).create('A', 'u-admin').id;
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  for (const s of stores.splice(0)) await s.close();
  p.close();
  // Read-only codebase folders: make them writable again so the temp folder can go.
  if (existsSync(dir)) for (const f of walk(dir)) if (lstatSync(f).isDirectory()) chmodSync(f, 0o755);
  rmSync(dir, { recursive: true, force: true });
});

describe('git credentials', () => {
  it('sealed at rest, listed without the token, audited by host only', () => {
    const s = newStore();
    s.setCredential(ws, 'GitHub.com', 'ann', TOKEN, ADMIN);
    expect(s.credentials(ws)).toEqual([{ host: 'github.com', username: 'ann', setBy: ADMIN.userId, setAt: clock() }]);
    const raw = JSON.stringify(p.db.prepare('SELECT * FROM workspace_git_credentials').all());
    expect(raw).not.toContain(TOKEN);
    s.setCredential(ws, 'github.com', 'bob', 'other-token', ADMIN); // replaces
    expect(s.credentials(ws)).toHaveLength(1);
    expect(s.removeCredential(ws, 'github.com', ADMIN)).toBe(true);
    expect(s.removeCredential(ws, 'github.com', ADMIN)).toBe(false);
    const entries = audit.query({ workspaceId: ws }).entries;
    expect(entries.map((e) => e.action).sort()).toEqual(['git_credential.removed', 'git_credential.set', 'git_credential.set']);
    expect(entries.every((e) => e.target === 'github.com')).toBe(true);
    expect(JSON.stringify(entries)).not.toMatch(/SUPERSECRET|other-token|ann|bob/);
  });

  it('refuses invalid hosts, usernames and tokens', () => {
    const s = newStore();
    for (const [h, u, tk] of [['', 'a', 't'], ['a b', 'a', 't'], ['x.com/p', 'a', 't'], ['x.com', '', 't'], ['x.com', 'a:b', 't'], ['x.com', 'a', ''], ['x.com', 'a', 't\r\nX: y']]) {
      expect(() => s.setCredential(ws, h!, u!, tk!, ADMIN)).toThrow();
    }
    expect(s.credentials(ws)).toEqual([]);
  });
});

describe('CodebaseStore: git', () => {
  it('add git codebase → ready, files read-only, no .git', async () => {
    const repo = makeRepo();
    const s = newStore({ allowFileUrlsForTests: true });
    const cb = await s.addGit(ws, { name: 'Site', url: repo.url }, ADMIN);
    expect(cb).toMatchObject({ name: 'Site', kind: 'git', url: repo.url, ref: null, status: 'syncing' });
    await s.whenIdle(cb.id);
    const done = s.list(ws).find((c) => c.id === cb.id)!;
    expect(done).toMatchObject({ status: 'ready', error: null, syncedAt: clock() });
    expect(done.sizeBytes).toBeGreaterThan(0);
    const folder = s.folderOf(ws, cb.id);
    expect(folder).toBe(join(dir, 'workspaces', ws, 'codebases', cb.id));
    expect(readFileSync(join(folder, 'README.md'), 'utf8')).toBe('v1');
    expect(readFileSync(join(folder, 'src/a.ts'), 'utf8')).toContain('a = 1');
    expect(existsSync(join(folder, '.git'))).toBe(false);
    expect(statSync(join(folder, 'README.md')).mode & 0o777).toBe(0o444);
    expect(statSync(join(folder, 'src')).mode & 0o777).toBe(0o555);
    expect(statSync(folder).mode & 0o777).toBe(0o555);
    expect(audit.query({ workspaceId: ws, action: 'codebase.added' }).entries[0]).toMatchObject({ target: cb.id, details: { name: 'Site', kind: 'git', url: repo.url } });
  });

  it('a ref that does not exist → error status, no folder', async () => {
    const repo = makeRepo();
    const s = newStore({ allowFileUrlsForTests: true });
    const cb = await s.addGit(ws, { name: 'Site', url: repo.url, ref: 'nope' }, ADMIN);
    await s.whenIdle(cb.id);
    const row = s.list(ws)[0]!;
    expect(row.status).toBe('error');
    expect(row.error).toBeTruthy();
    expect(existsSync(s.folderOf(ws, cb.id))).toBe(false);
  });

  it('file:// URLs are refused without the test switch; http, userinfo, query and bad refs too', async () => {
    const { runner, clones } = fakeGit();
    const s = newStore({ git: runner, resolveHost: PUBLIC });
    for (const url of ['file:///tmp/x.git', 'http://github.com/a/b.git', 'https://u:p@github.com/a/b.git', 'https://github.com/a/b.git?token=x', 'ssh://github.com/a/b', 'not a url']) {
      await expect(s.addGit(ws, { name: 'X', url }, ADMIN)).rejects.toMatchObject({ apiCode: 'codebase-url-invalid' });
    }
    for (const ref of ['-x', 'a..b', 'a b', '']) {
      await expect(s.addGit(ws, { name: 'X', url: 'https://github.com/a/b.git', ref }, ADMIN)).rejects.toMatchObject({ apiCode: 'codebase-ref-invalid' });
    }
    expect(clones()).toHaveLength(0);
    expect(s.list(ws)).toEqual([]);
  });

  it('private/loopback host refused before git runs (RF 2)', async () => {
    const { runner, clones } = fakeGit();
    const cases: Array<[string, string[]]> = [
      ['https://git.internal/a.git', ['10.0.0.5']],
      ['https://mixed.example/a.git', ['93.184.216.34', '127.0.0.1']],
      ['https://ll.example/a.git', ['169.254.169.254']],
      ['https://v6.example/a.git', ['::1']],
      ['https://127.0.0.1/a.git', []],
      ['https://[::1]/a.git', []],
      ['https://localhost/a.git', ['127.0.0.1']],
    ];
    for (const [url, addrs] of cases) {
      const s = newStore({ git: runner, resolveHost: async () => addrs });
      await expect(s.addGit(ws, { name: 'X', url }, ADMIN)).rejects.toMatchObject({ apiCode: 'codebase-host-blocked' });
    }
    expect(clones()).toHaveLength(0);
    const unresolved = newStore({ git: runner, resolveHost: async () => { throw new Error('ENOTFOUND'); } });
    await expect(unresolved.addGit(ws, { name: 'X', url: 'https://nope.example/a.git' }, ADMIN)).rejects.toMatchObject({ apiCode: 'codebase-host-blocked' });
    expect(clones()).toHaveLength(0);
    expect(audit.query({ workspaceId: ws, action: 'codebase.added' }).entries).toEqual([]);
  });

  it('credential header used only for its host and never logged/audited; git pinned to the vetted address, no redirects', async () => {
    const { runner, clones } = fakeGit();
    const logs: unknown[] = [];
    const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
    console.log = console.error = console.warn = console.info = (...a: unknown[]) => { logs.push(a); };
    try {
      const s = newStore({ git: runner, resolveHost: PUBLIC });
      s.setCredential(ws, 'git.example.com', 'ann', TOKEN, ADMIN);
      s.setCredential(ws, 'other.example.com', 'bob', 'bob-token-xyz', ADMIN);
      const a = await s.addGit(ws, { name: 'A', url: 'https://git.example.com/team/site.git', ref: 'main' }, ADMIN);
      await s.whenIdle(a.id);
      const b = await s.addGit(ws, { name: 'B', url: 'https://third.example.com/x.git' }, ADMIN);
      await s.whenIdle(b.id);

      const [first, second] = clones();
      const header = `Authorization: Basic ${Buffer.from(`ann:${TOKEN}`).toString('base64')}`;
      expect(first!.env.GIT_CONFIG_COUNT).toBe('1');
      expect(first!.env.GIT_CONFIG_KEY_0).toBe('http.https://git.example.com/.extraHeader');
      expect(first!.env.GIT_CONFIG_VALUE_0).toBe(header);
      expect(first!.env.GIT_TERMINAL_PROMPT).toBe('0');
      expect(first!.env.GIT_CONFIG_NOSYSTEM).toBe('1');
      expect(first!.env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
      expect(first!.env.HOME).toBe(join(dir, 'tmp', 'git-home'));
      expect(JSON.stringify(first!.args)).not.toContain(TOKEN);
      expect(JSON.stringify(first!.args)).not.toContain(Buffer.from(`ann:${TOKEN}`).toString('base64'));
      expect(first!.args).toEqual(expect.arrayContaining([
        'protocol.allow=never', 'protocol.https.allow=always', 'http.followRedirects=false',
        'http.curloptResolve=git.example.com:443:93.184.216.34', 'clone', '--depth', '1', '--single-branch', '--no-tags', '--branch', 'main',
      ]));
      expect(JSON.stringify(second!.env)).not.toContain('bob-token-xyz');
      expect(JSON.stringify(second!.env)).not.toContain(TOKEN);
      expect(second!.env.GIT_CONFIG_COUNT ?? '0').toBe('0');

      expect(s.list(ws).every((c) => c.status === 'ready')).toBe(true);
      expect(existsSync(join(s.folderOf(ws, a.id), '.git'))).toBe(false);
      const all = JSON.stringify(audit.query({ workspaceId: ws, limit: 500 }).entries);
      expect(all).not.toContain(TOKEN);
      expect(all).not.toContain('bob-token-xyz');
      expect(JSON.stringify(logs)).not.toContain(TOKEN);
    } finally {
      Object.assign(console, orig);
    }
  });

  it('git gets an allow-listed environment: no proxy (any case), no server secrets', async () => {
    const saved = { ...process.env };
    Object.assign(process.env, {
      HTTPS_PROXY: 'http://proxy.internal:3128', https_proxy: 'http://p', ALL_PROXY: 'socks5://p', all_proxy: 'x', HTTP_PROXY: 'x', NO_PROXY: '*', no_proxy: '*',
      SECRET_KEY: 'a'.repeat(64), OPENAI_API_KEY: 'sk-test-secret', SSL_CERT_FILE: '/etc/ssl/cert.pem', LANG: 'en_US.UTF-8',
    });
    try {
      const { runner, clones } = fakeGit();
      const s = newStore({ git: runner, resolveHost: PUBLIC });
      const a = await s.addGit(ws, { name: 'A', url: 'https://git.example.com/x.git' }, ADMIN);
      await s.whenIdle(a.id);
      const env = clones()[0]!.env;
      for (const k of Object.keys(env)) expect(k.toLowerCase()).not.toMatch(/proxy/);
      expect(env.SECRET_KEY).toBeUndefined();
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(JSON.stringify(env)).not.toContain('sk-test-secret');
      expect(env.SSL_CERT_FILE).toBe('/etc/ssl/cert.pem');
      expect(env.LANG).toBe('en_US.UTF-8');
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });

  it('a git failure that echoes the token keeps it out of the stored error', async () => {
    const { runner } = fakeGit({ fail: `fatal: Authorization: Basic ${Buffer.from(`ann:${TOKEN}`).toString('base64')} ${TOKEN} refused` });
    const s = newStore({ git: runner, resolveHost: PUBLIC });
    s.setCredential(ws, 'git.example.com', 'ann', TOKEN, ADMIN);
    const a = await s.addGit(ws, { name: 'A', url: 'https://git.example.com/x.git' }, ADMIN);
    await s.whenIdle(a.id);
    const row = s.list(ws)[0]!;
    expect(row.status).toBe('error');
    expect(JSON.stringify(row)).not.toContain(TOKEN);
    expect(JSON.stringify(row)).not.toContain(Buffer.from(`ann:${TOKEN}`).toString('base64'));
  });

  it('git older than 2.37 (no http.curloptResolve) → refused, never cloned unpinned', async () => {
    const { runner, clones } = fakeGit({ version: '2.30.1' });
    const s = newStore({ git: runner, resolveHost: PUBLIC });
    await expect(s.addGit(ws, { name: 'A', url: 'https://git.example.com/x.git' }, ADMIN)).rejects.toMatchObject({ apiCode: 'codebase-git-too-old' });
    expect(clones()).toHaveLength(0);
  });

  it('a clone that runs past the timeout (5 min, here lowered) is stopped → error, nothing left', async () => {
    let killed = false;
    const hanging: GitRunner = async (args, opts) => {
      if (args[0] === '--version') return { code: 0, stdout: 'git version 2.54.0', stderr: '' };
      mkdirSync(args[args.length - 1]!, { recursive: true });
      await new Promise<void>((ok) => { if (opts.signal.aborted) { killed = true; ok(); } opts.signal.addEventListener('abort', () => { killed = true; ok(); }); });
      return { code: -1, stdout: '', stderr: '', aborted: true };
    };
    const s = newStore({ git: hanging, resolveHost: PUBLIC, limits: { timeoutMs: 50 } });
    const cb = await s.addGit(ws, { name: 'Slow', url: 'https://git.example.com/x.git' }, ADMIN);
    await s.whenIdle(cb.id);
    expect(killed).toBe(true);
    expect(s.list(ws)[0]).toMatchObject({ status: 'error', error: t().platform.codebaseTimeout });
    expect(readdirSync(join(dir, 'workspaces', ws, 'codebases'))).toEqual([]);
  });

  it('a codebase left syncing by a stopped server reads as error on the next start', async () => {
    const hanging: GitRunner = async (args, opts) => {
      if (args[0] === '--version') return { code: 0, stdout: 'git version 2.54.0', stderr: '' };
      await new Promise<void>((ok) => { if (opts.signal.aborted) ok(); opts.signal.addEventListener('abort', () => ok()); });
      return { code: -1, stdout: '', stderr: '', aborted: true };
    };
    const s = newStore({ git: hanging, resolveHost: PUBLIC });
    await s.addGit(ws, { name: 'A', url: 'https://git.example.com/x.git' }, ADMIN);
    p.db.prepare(`UPDATE workspace_codebases SET status = 'syncing'`).run();
    const next = newStore();
    expect(next.list(ws)[0]).toMatchObject({ status: 'error' });
    await s.close();
  });

  it('leftovers of a stopped server (.stage-*, .old-*, .upload-*) are removed at start, in every workspace; nothing else', async () => {
    const other = new Workspaces(p, dir, clock).create('B', 'u-admin').id;
    const make = (w: string) => {
      const root = join(dir, 'workspaces', w, 'codebases');
      // A read-only staging folder (as a sync leaves it) and an old copy, an upload, a real codebase and a stranger.
      mkdirSync(join(root, '.stage-abc-1234', 'src'), { recursive: true });
      writeFileSync(join(root, '.stage-abc-1234', 'src', 'a.ts'), 'x');
      chmodSync(join(root, '.stage-abc-1234', 'src', 'a.ts'), 0o444);
      chmodSync(join(root, '.stage-abc-1234', 'src'), 0o555);
      chmodSync(join(root, '.stage-abc-1234'), 0o555);
      mkdirSync(join(root, '.old-abc-5678'));
      chmodSync(join(root, '.old-abc-5678'), 0o555);
      writeFileSync(join(root, '.upload-0011.zip'), 'zip');
      mkdirSync(join(root, 'cb-kept'));
      writeFileSync(join(root, '.keep-me'), 'x');
      return root;
    };
    const roots = [make(ws), make(other)];
    newStore();
    for (const root of roots) expect(readdirSync(root).sort()).toEqual(['.keep-me', 'cb-kept']);
  });

  it('oversize clone refused (2 GB cap, here lowered)', async () => {
    const repo = makeRepo();
    const s = newStore({ allowFileUrlsForTests: true, limits: { maxBytes: 3 } });
    const cb = await s.addGit(ws, { name: 'Big', url: repo.url }, ADMIN);
    await s.whenIdle(cb.id);
    expect(s.list(ws)[0]).toMatchObject({ status: 'error' });
    expect(existsSync(s.folderOf(ws, cb.id))).toBe(false);
  });

  it('refresh replaces atomically (old content readable until swap); one sync at a time', async () => {
    const repo = makeRepo();
    let gate: (() => void) | null = null;
    let reached: (() => void) | null = null;
    const real = CodebaseStore.defaultGit;
    const paused: GitRunner = async (args, opts) => {
      const r = await real(args, opts);
      if (gate === null && args.includes('clone') && reached) {
        await new Promise<void>((ok) => { gate = ok; reached!(); });
      }
      return r;
    };
    const s = newStore({ allowFileUrlsForTests: true, git: paused });
    const cb = await s.addGit(ws, { name: 'Site', url: repo.url }, ADMIN);
    await s.whenIdle(cb.id);
    const folder = s.folderOf(ws, cb.id);
    repo.commit('README.md', 'v2');

    const atGate = new Promise<void>((ok) => { reached = ok; });
    await s.refresh(ws, cb.id, ADMIN);
    await atGate;
    expect(s.list(ws)[0]!.status).toBe('syncing');
    expect(readFileSync(join(folder, 'README.md'), 'utf8')).toBe('v1');
    await expect(s.refresh(ws, cb.id, ADMIN)).rejects.toMatchObject({ apiCode: 'codebase-syncing' });
    gate!();
    await s.whenIdle(cb.id);
    expect(readFileSync(join(folder, 'README.md'), 'utf8')).toBe('v2');
    expect(s.list(ws)[0]!.status).toBe('ready');
    // No staging folder left behind next to it.
    expect(readdirSync(join(dir, 'workspaces', ws, 'codebases'))).toEqual([cb.id]);
    expect(audit.query({ workspaceId: ws, action: 'codebase.refreshed' }).entries).toHaveLength(1);
  });

  it('a failed refresh keeps the previous content', async () => {
    const repo = makeRepo();
    const s = newStore({ allowFileUrlsForTests: true });
    const cb = await s.addGit(ws, { name: 'Site', url: repo.url }, ADMIN);
    await s.whenIdle(cb.id);
    rmSync(join(dir, 'remote.git'), { recursive: true, force: true });
    await s.refresh(ws, cb.id, ADMIN);
    await s.whenIdle(cb.id);
    expect(s.list(ws)[0]!.status).toBe('error');
    expect(readFileSync(join(s.folderOf(ws, cb.id), 'README.md'), 'utf8')).toBe('v1');
  });

  it('remove during a refresh: the sync is stopped, no orphan folder, nothing written after the removal', async () => {
    const repo = makeRepo();
    let gate: (() => void) | null = null;
    let reached: (() => void) | null = null;
    const real = CodebaseStore.defaultGit;
    const paused: GitRunner = async (args, opts) => {
      const r = await real(args, opts);
      if (args.includes('clone') && reached) await new Promise<void>((ok) => { gate = ok; reached!(); reached = null; });
      return r;
    };
    const s = newStore({ allowFileUrlsForTests: true, git: paused });
    const cb = await s.addGit(ws, { name: 'Site', url: repo.url }, ADMIN);
    await s.whenIdle(cb.id);
    repo.commit('README.md', 'v2');
    const atGate = new Promise<void>((ok) => { reached = ok; });
    await s.refresh(ws, cb.id, ADMIN);
    await atGate; // the new clone is complete in its staging folder, not swapped in yet
    const removing = s.remove(ws, cb.id, ADMIN);
    gate!();
    await removing;
    await s.whenIdle(cb.id);
    expect(existsSync(s.folderOf(ws, cb.id))).toBe(false);
    expect(readdirSync(join(dir, 'workspaces', ws, 'codebases'))).toEqual([]);
    expect(s.list(ws)).toEqual([]);
    expect(audit.query({ workspaceId: ws, limit: 1 }).entries[0]!.action).toBe('codebase.removed');
  });

  it('remove while a refresh is still checking the host: the refresh gives up (404), git never runs', async () => {
    const { runner, clones } = fakeGit();
    let release: (() => void) | null = null;
    let slow = false;
    const s = newStore({ git: runner, resolveHost: async () => { if (slow) await new Promise<void>((ok) => { release = ok; }); return ['93.184.216.34']; } });
    const cb = await s.addGit(ws, { name: 'A', url: 'https://git.example.com/x.git' }, ADMIN);
    await s.whenIdle(cb.id);
    slow = true;
    const refreshing = s.refresh(ws, cb.id, ADMIN);
    await expect(s.refresh(ws, cb.id, ADMIN)).rejects.toMatchObject({ apiCode: 'codebase-syncing' });
    await new Promise((r) => setTimeout(r, 10));
    await s.remove(ws, cb.id, ADMIN);
    release!();
    await expect(refreshing).rejects.toMatchObject({ status: 404 });
    expect(clones()).toHaveLength(1);
    expect(s.list(ws)).toEqual([]);
    expect(audit.query({ workspaceId: ws, action: 'codebase.refreshed' }).entries).toEqual([]);
  });

  it('a closed store starts no sync', async () => {
    const { runner, clones } = fakeGit();
    const s = newStore({ git: runner, resolveHost: PUBLIC });
    await s.close();
    const cb = await s.addGit(ws, { name: 'A', url: 'https://git.example.com/x.git' }, ADMIN);
    await s.whenIdle(cb.id);
    expect(clones()).toHaveLength(0);
    expect(s.list(ws)[0]).toMatchObject({ status: 'error' });
  });

  it('remove deletes the folder and the row', async () => {
    const repo = makeRepo();
    const s = newStore({ allowFileUrlsForTests: true });
    const cb = await s.addGit(ws, { name: 'Site', url: repo.url }, ADMIN);
    await s.whenIdle(cb.id);
    await s.remove(ws, cb.id, ADMIN);
    expect(existsSync(s.folderOf(ws, cb.id))).toBe(false);
    expect(s.list(ws)).toEqual([]);
    expect(audit.query({ workspaceId: ws, action: 'codebase.removed' }).entries).toHaveLength(1);
    await expect(s.remove(ws, cb.id, ADMIN)).rejects.toMatchObject({ status: 404 });
    // Another workspace never reaches it.
    const other = new Workspaces(p, dir, clock).create('B', 'u-admin').id;
    const cb2 = await s.addGit(ws, { name: 'Site', url: repo.url }, ADMIN);
    await s.whenIdle(cb2.id);
    await expect(s.remove(other, cb2.id, ADMIN)).rejects.toMatchObject({ status: 404 });
    await expect(s.refresh(other, cb2.id, ADMIN)).rejects.toMatchObject({ status: 404 });
  });
});

describe('CodebaseStore: zip', () => {
  it('a clean zip → ready, read-only, the upload consumed', async () => {
    const s = newStore();
    const f = zipFile([{ name: 'app/' }, { name: 'app/main.ts', data: 'main' }, { name: 'README', data: 'hi' }]);
    const cb = await s.addZip(ws, { name: 'Upload', filePath: f }, ADMIN);
    expect(cb).toMatchObject({ kind: 'zip', url: null, status: 'syncing' });
    await s.whenIdle(cb.id);
    const row = s.list(ws)[0]!;
    expect(row).toMatchObject({ status: 'ready', sizeBytes: 6 });
    const folder = s.folderOf(ws, cb.id);
    expect(readFileSync(join(folder, 'app/main.ts'), 'utf8')).toBe('main');
    expect(statSync(join(folder, 'app/main.ts')).mode & 0o777).toBe(0o444);
    expect(statSync(join(folder, 'app')).mode & 0o777).toBe(0o555);
    expect(existsSync(f)).toBe(false);
    await expect(s.refresh(ws, cb.id, ADMIN)).rejects.toMatchObject({ apiCode: 'codebase-not-refreshable' });
  });

  it('zip with ../, absolute path, symlink → refused, nothing written (RF 3)', async () => {
    const s = newStore();
    const bad: ZipEntry[][] = [
      [{ name: 'ok.txt', data: 'x' }, { name: '../evil.txt', data: 'x' }],
      [{ name: 'a/../../evil.txt', data: 'x' }],
      [{ name: '/etc/evil', data: 'x' }],
      [{ name: 'ok/', }, { name: 'ok/link', data: '/etc/passwd', mode: 0o120777 }],
      [{ name: 'C:\\evil.txt', data: 'x' }],
      [{ name: 'a\\..\\..\\evil.txt', data: 'x' }],
      [{ name: 'dir\\file.txt', data: 'x' }],
      [{ name: '.\x01./esc.txt', data: 'x' }],
      [{ name: Buffer.from([0x61, 0x0a, 0x62]), data: 'x' }],
      [{ name: 'ok/dev', data: '', mode: 0o020644 }],
      [{ name: 'safe.txt', data: 'x', extra: unicodePath('../evil.txt') }],
    ];
    for (const entries of bad) {
      const f = zipFile(entries);
      await expect(s.addZip(ws, { name: 'Bad', filePath: f }, ADMIN)).rejects.toMatchObject({ apiCode: 'codebase-zip-unsafe' });
      expect(existsSync(f)).toBe(false);
    }
    expect(s.list(ws)).toEqual([]);
    expect(existsSync(join(dir, 'evil.txt'))).toBe(false);
    const cbDir = join(dir, 'workspaces', ws, 'codebases');
    expect(existsSync(cbDir) ? readdirSync(cbDir) : []).toEqual([]);
  });

  it('entries with no file-type bits are plain files; a matching Unicode Path is fine', async () => {
    const s = newStore();
    const f = zipFile([{ name: 'plain.txt', data: 'p', mode: 0o644 }, { name: 'u.txt', data: 'u', extra: unicodePath('u.txt') }]);
    const cb = await s.addZip(ws, { name: 'Plain', filePath: f }, ADMIN);
    await s.whenIdle(cb.id);
    expect(s.list(ws)[0]).toMatchObject({ status: 'ready' });
    expect(readFileSync(join(s.folderOf(ws, cb.id), 'plain.txt'), 'utf8')).toBe('p');
  });

  it('a CP437 header with a safe UTF-8 Unicode Path passes the check; an unsafe one is refused either way', async () => {
    // Whether unzip then uses the Unicode name depends on its build (Apple's has no Unicode support): the inspection is what
    // is tested here; what is actually written is checked again after extraction.
    const limits = { maxBytes: 1000, maxEntries: 10 };
    const header = Buffer.from([0x63, 0x61, 0x66, 0x82, 0x2e, 0x74, 0x78, 0x74]); // "café.txt" in CP437
    const ok = zipFile([{ name: header, cp437: true, data: 'c', extra: unicodePath('café.txt', header) }]);
    await expect(inspectZip(ok, limits)).resolves.toEqual({ entries: 1, bytes: 1 });
    const renamed = zipFile([{ name: 'safe.txt', data: 'x', extra: unicodePath('other.txt', Buffer.from('safe.txt')) }]);
    await expect(inspectZip(renamed, limits)).resolves.toMatchObject({ entries: 1 });
    const unsafe = zipFile([{ name: header, cp437: true, data: 'c', extra: unicodePath('a/../../x.txt', header) }]);
    await expect(inspectZip(unsafe, limits)).rejects.toMatchObject({ kind: 'unsafe', entry: 'a/../../x.txt' });
    const unsafeHeader = zipFile([{ name: '../x.txt', data: 'c', extra: unicodePath('fine.txt', Buffer.from('../x.txt')) }]);
    await expect(inspectZip(unsafeHeader, limits)).rejects.toMatchObject({ kind: 'unsafe' });
  });

  it('an encrypted entry → refused before anything is written', async () => {
    const s = newStore();
    const f = zipFile([{ name: 'a.txt', data: 'x' }, { name: 'secret.txt', data: 'x', flags: 0x1 }]);
    await expect(s.addZip(ws, { name: 'Enc', filePath: f }, ADMIN)).rejects.toMatchObject({ apiCode: 'codebase-zip-encrypted' });
    expect(s.list(ws)).toEqual([]);
  });

  it('an end record hidden in the comment (another directory for unzip) → refused (I-1)', async () => {
    const s = newStore();
    // The real archive is safe; its comment carries a second archive (a symlink) whose end record is followed by junk.
    const fake = makeZip([{ name: 'lnk', data: '/etc/passwd', mode: 0o120777 }, { name: Buffer.from('a\x01b'), data: 'x' }]);
    const f = zipBytesFile(makeZip([{ name: 'a.txt', data: 'a' }], { comment: Buffer.concat([fake, Buffer.from('junk')]) }));
    await expect(s.addZip(ws, { name: 'Hidden', filePath: f }, ADMIN)).rejects.toMatchObject({ apiCode: 'codebase-zip-invalid' });
    expect(s.list(ws)).toEqual([]);
  });

  it('parser robustness: truncated or garbled directory and a wrong count refused; a comment and zip64 accepted', async () => {
    const s = newStore({ limits: { maxBytes: 1000, maxEntries: 10 } });
    const two: ZipEntry[] = [{ name: 'a.txt', data: 'a' }, { name: 'b.txt', data: 'b' }];
    const base = makeZip(two);
    const eocd = base.length - 22;
    const cdOffset = base.readUInt32LE(eocd + 16);
    const variant = (edit: (b: Buffer) => void) => { const b = Buffer.from(base); edit(b); return zipBytesFile(b); };
    const bad = [
      variant((b) => b.writeUInt32LE(b.readUInt32LE(eocd + 12) - 10, eocd + 12)), // directory cut short
      variant((b) => b.fill(0xaa, cdOffset, cdOffset + 8)), // garbage in the directory
      variant((b) => { b.writeUInt16LE(3, eocd + 8); b.writeUInt16LE(3, eocd + 10); }), // more entries than present
      zipBytesFile(base.subarray(0, base.length - 30)), // truncated file
    ];
    for (const f of bad) await expect(s.addZip(ws, { name: 'Bad', filePath: f }, ADMIN)).rejects.toMatchObject({ apiCode: 'codebase-zip-invalid' });

    const commented = await s.addZip(ws, { name: 'Commented', filePath: zipBytesFile(makeZip(two, { comment: Buffer.from('built by hand') })) }, ADMIN);
    const z64 = await s.addZip(ws, { name: 'Zip64', filePath: zipBytesFile(makeZip(two, { zip64: true })) }, ADMIN);
    await s.whenIdle(commented.id);
    await s.whenIdle(z64.id);
    expect(s.list(ws).map((c) => c.status)).toEqual(['ready', 'ready']);
    expect(readFileSync(join(s.folderOf(ws, z64.id), 'b.txt'), 'utf8')).toBe('b');

    // A zip64 size field (0x0001) declaring more than the cap: refused before extraction.
    const big = Buffer.alloc(12);
    big.writeUInt16LE(0x0001, 0); big.writeUInt16LE(8, 2); big.writeBigUInt64LE(5000n, 4);
    const sized = Buffer.from(makeZip([{ name: 'big.bin', data: 'x', extra: big }]));
    const cd = sized.readUInt32LE(sized.length - 22 + 16);
    sized.writeUInt32LE(0xffffffff, cd + 24); // uncompressed size: see the zip64 field
    await expect(s.addZip(ws, { name: 'Big', filePath: zipBytesFile(sized) }, ADMIN)).rejects.toMatchObject({ apiCode: 'codebase-too-large' });
  });

  it('structure differentials refused (R3): hidden headers, prepended bytes, local/central mismatch, bad CRC, method', async () => {
    const s = newStore();
    const two: ZipEntry[] = [{ name: 'a.txt', data: 'a' }, { name: 'lnk', data: '/etc/passwd', mode: 0o100644 }];
    const cases: Buffer[] = [
      makeZip(two, { count: 1 }), // one entry declared, two headers inside the directory (unzip would read both)
      makeZip(two, { prepend: Buffer.from('PREPENDED') }), // offsets no longer match the file
      makeZip([{ name: 'a.txt', data: 'a', localName: 'b.txt' }]), // the local header names another file
      makeZip([{ name: 'a.txt', data: 'abc', crc: 1234 }]), // CRC-32 mismatch
      makeZip([{ name: 'a.txt', data: 'abc', method: 8, crc: 1 }]), // CRC-32 mismatch, deflated
      makeZip([{ name: 'a.txt', data: 'abc', method: 12 }]), // bzip2: not supported
      makeZip([{ name: 'a.txt', data: 'a' }, { name: 'a.txt', data: 'b' }]), // a name twice
    ];
    for (const bytes of cases) {
      const f = zipBytesFile(bytes);
      let refused = false;
      try {
        const cb = await s.addZip(ws, { name: 'X', filePath: f }, ADMIN);
        await s.whenIdle(cb.id); // CRC and size are checked while extracting
        expect(s.list(ws).find((c) => c.id === cb.id)).toMatchObject({ status: 'error' });
        expect(existsSync(s.folderOf(ws, cb.id))).toBe(false);
        refused = true;
      } catch (e) {
        expect(e).toMatchObject({ apiCode: 'codebase-zip-invalid' });
        refused = true;
      }
      expect(refused).toBe(true);
    }
    expect(readdirSync(join(dir, 'workspaces', ws, 'codebases')).filter((n) => n.startsWith('.'))).toEqual([]);
  });

  it('a deflate bomb (declared small, inflates past the cap) is stopped while inflating, nothing left', async () => {
    const s = newStore({ limits: { maxBytes: 1000, maxEntries: 10 } });
    const bomb = zipBytesFile(makeZip([{ name: 'bomb.bin', data: Buffer.alloc(5_000_000), method: 8, declared: 900 }]));
    const cb = await s.addZip(ws, { name: 'Bomb', filePath: bomb }, ADMIN);
    await s.whenIdle(cb.id);
    expect(s.list(ws)[0]).toMatchObject({ status: 'error' });
    expect(existsSync(s.folderOf(ws, cb.id))).toBe(false);
    expect(readdirSync(join(dir, 'workspaces', ws, 'codebases'))).toEqual([]);
  });

  it('deflated entries extract with the right content', async () => {
    const s = newStore();
    const text = 'export const x = 1;\n'.repeat(500);
    const f = zipBytesFile(makeZip([{ name: 'src/', }, { name: 'src/x.ts', data: text, method: 8 }, { name: 'empty.txt', data: '', method: 8 }]));
    const cb = await s.addZip(ws, { name: 'Deflate', filePath: f }, ADMIN);
    await s.whenIdle(cb.id);
    expect(s.list(ws)[0]).toMatchObject({ status: 'ready', sizeBytes: text.length });
    expect(readFileSync(join(s.folderOf(ws, cb.id), 'src/x.ts'), 'utf8')).toBe(text);
  });

  it('not a zip → refused', async () => {
    const s = newStore();
    const f = join(dir, 'x.zip');
    writeFileSync(f, 'not a zip at all');
    await expect(s.addZip(ws, { name: 'Bad', filePath: f }, ADMIN)).rejects.toMatchObject({ apiCode: 'codebase-zip-invalid' });
  });

  it('oversize zip refused (uncompressed total and entry count)', async () => {
    const s = newStore({ limits: { maxBytes: 10, maxEntries: 3 } });
    const big = zipFile([{ name: 'a', data: '0123456789ABC' }]);
    await expect(s.addZip(ws, { name: 'Big', filePath: big }, ADMIN)).rejects.toMatchObject({ apiCode: 'codebase-too-large' });
    const many = zipFile([{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }]);
    await expect(s.addZip(ws, { name: 'Many', filePath: many }, ADMIN)).rejects.toMatchObject({ apiCode: 'codebase-too-many-entries' });
    expect(s.list(ws)).toEqual([]);
  });

  it('the system zip command output is accepted too', async () => {
    const src = join(dir, 'src');
    mkdirSync(join(src, 'lib'), { recursive: true });
    writeFileSync(join(src, 'lib', 'x.js'), 'x');
    const f = join(dir, 'sys.zip');
    try { execFileSync('zip', ['-qr', f, '.'], { cwd: src }); } catch { return; } // no `zip` here: the writer above covers the rest
    const s = newStore();
    const cb = await s.addZip(ws, { name: 'Sys', filePath: f }, ADMIN);
    await s.whenIdle(cb.id);
    expect(readFileSync(join(s.folderOf(ws, cb.id), 'lib/x.js'), 'utf8')).toBe('x');
  });
});

describe('codebase routes', () => {
  async function setup() {
    const acc = new Accounts(p, key, clock);
    const wss = new Workspaces(p, dir, clock);
    const mk = async (email: string) => {
      const { token } = acc.createInvite({ email, isAdmin: false, createdBy: null });
      return (await acc.acceptInvite(token, { name: email, password: PW })).user;
    };
    const admin = await mk('wa@x.test');
    wss.setMember(ws, admin.id, 'admin', { isServerAdmin: true });
    const member = await mk('wm@x.test');
    wss.setMember(ws, member.id, 'member', { isServerAdmin: true });
    const viewer = await mk('wv@x.test');
    wss.setMember(ws, viewer.id, 'viewer', { isServerAdmin: true });
    await mk('stranger@x.test');
    app = await buildPlatformApp({
      dataDir: dir, secretKey: key, insecureCookies: true, now: clock, logError: () => {},
      codebases: { allowFileUrlsForTests: true, resolveHost: PUBLIC },
    });
    const login = async (email: string, ip: string) =>
      String((await app!.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: ip })).headers['set-cookie']).split(';')[0]!;
    return { admin, member, login };
  }

  const multipart = (name: string | null, file: Buffer | null) => {
    const b = `----ms${randomBytes(6).toString('hex')}`;
    const parts: Buffer[] = [];
    if (name !== null) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="name"\r\n\r\n${name}\r\n`));
    if (file) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="code.zip"\r\nContent-Type: application/zip\r\n\r\n`), file, Buffer.from('\r\n'));
    parts.push(Buffer.from(`--${b}--\r\n`));
    return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
  };

  it('credentials: member lists, member PUT → 403, admin PUT/DELETE ok; token never in any response', async () => {
    const { login } = await setup();
    const mc = await login('wm@x.test', '10.5.0.1');
    const ac = await login('wa@x.test', '10.5.0.2');
    const base = `/api/w/${ws}/git-credentials`;
    const body = { username: 'ann', token: TOKEN };
    const denied = await app!.inject({ method: 'PUT', url: `${base}/github.com`, payload: body, headers: { cookie: mc } });
    expect(denied.statusCode).toBe(403);
    const put = await app!.inject({ method: 'PUT', url: `${base}/github.com`, payload: body, headers: { cookie: ac } });
    expect(put.statusCode).toBe(200);
    expect(put.body).not.toContain(TOKEN);
    const list = await app!.inject({ method: 'GET', url: base, headers: { cookie: mc } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([expect.objectContaining({ host: 'github.com', username: 'ann' })]);
    expect(list.body).not.toContain(TOKEN);
    expect((await app!.inject({ method: 'PUT', url: `${base}/github.com`, payload: { username: 'ann' }, headers: { cookie: ac } })).statusCode).toBe(400);
    expect((await app!.inject({ method: 'DELETE', url: `${base}/github.com`, headers: { cookie: mc } })).statusCode).toBe(403);
    expect((await app!.inject({ method: 'DELETE', url: `${base}/github.com`, headers: { cookie: ac } })).statusCode).toBe(200);
    expect((await app!.inject({ method: 'DELETE', url: `${base}/github.com`, headers: { cookie: ac } })).statusCode).toBe(404);
    const sc = await login('stranger@x.test', '10.5.0.3');
    expect((await app!.inject({ method: 'GET', url: base, headers: { cookie: sc } })).statusCode).toBe(404);
  });

  it('codebases: member lists, member POST → 403, admin POST git and zip ok, refresh and delete', async () => {
    const { login } = await setup();
    const repo = makeRepo();
    const mc = await login('wm@x.test', '10.5.1.1');
    const ac = await login('wa@x.test', '10.5.1.2');
    const base = `/api/w/${ws}/codebases`;
    const gitBody = { name: 'Site', url: repo.url };
    expect((await app!.inject({ method: 'POST', url: base, payload: gitBody, headers: { cookie: mc } })).statusCode).toBe(403);
    const zipUp = multipart('Upload', makeZip([{ name: 'a.txt', data: 'a' }]));
    expect((await app!.inject({ method: 'POST', url: base, payload: zipUp.payload, headers: { ...zipUp.headers, cookie: mc } })).statusCode).toBe(403);

    const added = await app!.inject({ method: 'POST', url: base, payload: gitBody, headers: { cookie: ac } });
    expect(added.statusCode).toBe(202);
    const gitCb = added.json();
    expect(gitCb).toMatchObject({ name: 'Site', kind: 'git', status: 'syncing' });

    const zipped = await app!.inject({ method: 'POST', url: base, payload: zipUp.payload, headers: { ...zipUp.headers, cookie: ac } });
    expect(zipped.statusCode).toBe(202);
    const zipCb = zipped.json();
    expect(zipCb).toMatchObject({ name: 'Upload', kind: 'zip' });

    const unsafe = multipart('Bad', makeZip([{ name: '../x', data: 'x' }]));
    const refused = await app!.inject({ method: 'POST', url: base, payload: unsafe.payload, headers: { ...unsafe.headers, cookie: ac } });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().code).toBe('codebase-zip-unsafe');
    const noName = multipart(null, makeZip([{ name: 'a.txt', data: 'a' }]));
    expect((await app!.inject({ method: 'POST', url: base, payload: noName.payload, headers: { ...noName.headers, cookie: ac } })).statusCode).toBe(400);
    expect((await app!.inject({ method: 'POST', url: base, payload: { name: 'X', url: 'https://10.0.0.1/a.git' }, headers: { cookie: ac } })).json().code).toBe('codebase-host-blocked');

    // Wait for the background syncs.
    for (let i = 0; i < 100; i++) {
      const rows = (await app!.inject({ method: 'GET', url: base, headers: { cookie: mc } })).json() as Array<{ status: string }>;
      if (rows.every((r) => r.status !== 'syncing')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const list = await app!.inject({ method: 'GET', url: base, headers: { cookie: mc } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: gitCb.id, status: 'ready' }), expect.objectContaining({ id: zipCb.id, status: 'ready' }),
    ]));
    // Members get the folder each ready codebase is linked by (a path under the data dir), in the shape a linked path is
    // stored in (normalised: no trailing slash), so the picker recognises a codebase that is already linked.
    expect(list.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: gitCb.id, folder: join(dir, 'workspaces', ws, 'codebases', gitCb.id) })]));
    // A viewer can't link anything: the list without the server paths.
    const vc = await login('wv@x.test', '10.5.1.4');
    const viewed = await app!.inject({ method: 'GET', url: base, headers: { cookie: vc } });
    expect(viewed.statusCode).toBe(200);
    expect(viewed.json()).toHaveLength(2);
    expect(viewed.body).not.toContain(join(dir, 'workspaces'));
    for (const c of viewed.json() as Array<Record<string, unknown>>) expect(c.folder).toBeUndefined();

    expect((await app!.inject({ method: 'POST', url: `${base}/${gitCb.id}/refresh`, headers: { cookie: mc } })).statusCode).toBe(403);
    expect((await app!.inject({ method: 'POST', url: `${base}/${gitCb.id}/refresh`, headers: { cookie: ac } })).statusCode).toBe(202);
    for (let i = 0; i < 100; i++) {
      const rows = (await app!.inject({ method: 'GET', url: base, headers: { cookie: mc } })).json() as Array<{ status: string }>;
      if (rows.every((r) => r.status !== 'syncing')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((await app!.inject({ method: 'DELETE', url: `${base}/${zipCb.id}`, headers: { cookie: mc } })).statusCode).toBe(403);
    expect((await app!.inject({ method: 'DELETE', url: `${base}/${zipCb.id}`, headers: { cookie: ac } })).statusCode).toBe(200);
    expect((await app!.inject({ method: 'GET', url: base, headers: { cookie: ac } })).json()).toHaveLength(1);
    const sc = await login('stranger@x.test', '10.5.1.3');
    expect((await app!.inject({ method: 'GET', url: base, headers: { cookie: sc } })).statusCode).toBe(404);
  });
});

describe('CodebaseStore: storage (server phase 3)', () => {
  it('a codebase upload or removal marks the workspace root dirty, so the root manifest follows it', async () => {
    const bucket = new MemoryObjectStore();
    const storage = new StorageService({ store: bucket, dataDir: dir, git: new Git(), log: () => {}, debounceMs: 20, scanIntervalMs: 3_600_000 });
    const changed: string[] = [];
    const s = newStore({ onChanged: (w) => { changed.push(w); storage.markDirty(join(dir, 'workspaces', w)); } });
    try {
      const f = zipFile([{ name: 'app/main.ts', data: 'main' }]);
      const cb = await s.addZip(ws, { name: 'Upload', filePath: f }, ADMIN);
      await s.whenIdle(cb.id);
      expect(changed).toEqual([ws]);
      const files = async () => (JSON.parse((await bucket.get(`workspaces/${ws}/root/manifest.json`))?.toString('utf8') ?? '{"files":[]}') as { files: { path: string }[] }).files.map((x) => x.path);
      await vi.waitFor(async () => expect(await files()).toContain(`codebases/${cb.id}/app/main.ts`), { timeout: 5_000, interval: 20 });
      await s.remove(ws, cb.id, ADMIN);
      expect(changed).toEqual([ws, ws]);
      // The last file gone: nothing left to mirror, so the manifest stays (absence is never deletion), and nothing fails.
      await new Promise((r) => setTimeout(r, 100));
      await storage.idle();
      expect(storage.status()).toMatchObject({ failing: 0 });
    } finally { storage.close(); }
  });

  it('a failed sync marks nothing', async () => {
    const changed: string[] = [];
    const s = newStore({ onChanged: (w) => { changed.push(w); } });
    const f = zipFile([{ name: '../evil', data: 'x' }]);
    await s.addZip(ws, { name: 'Bad', filePath: f }, ADMIN).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    expect(changed).toEqual([]);
  });
});
