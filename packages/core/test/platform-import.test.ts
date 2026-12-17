// @vitest-environment node
/**
 * Server phase 3, Task 5: a project made with the local app (a folder with `project.json` and its own `.git`) comes to the
 * server as a zip (`POST /api/w/:id/projects/import`). The zip is checked and extracted into a staging folder, the
 * repository checked (hooks deleted before any git command, the git safety check, a readable HEAD), caches dropped, linked
 * codebases cleared, the slug picked (a copy when taken, locally or in the bucket), then the folder is placed, recorded
 * and synced. A refusal leaves nothing in `projects/` (Review Focus 4).
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { Git } from '../src/git.ts';
import { t } from '../src/i18n.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { StorageService } from '../src/platform/storage/storage-service.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { WorkspaceStore } from '../src/workspace-store.ts';
import { activeIntegrityStore, snapshotProtected } from '../src/project-integrity.ts';
import { CLAUDE_MD, CONTEXT_MD, GITATTRIBUTES, GITIGNORE } from '../src/project-template.ts';
import { MemoryObjectStore } from './helpers/memory-object-store.ts';
import { multipart } from './helpers/multipart.ts';
import { entriesOf, makeZip, type ZipEntry } from './helpers/zip-writer.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';

// No auto maintenance: git >= 2.54 detaches it after a commit, and its `.git/objects/maintenance.lock` would come and go
// while the test zips the folder (an ENOENT from the walk).
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x.test', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args], { cwd, stdio: 'pipe' }).toString();

describe('project import', { timeout: 60_000 }, () => {
  let dir: string;
  let key: Buffer;
  let p: PlatformDb;
  let app: FastifyInstance | undefined;
  let storage: StorageService | undefined;
  let bucket: MemoryObjectStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ms-platform-import-'));
    key = randomBytes(32);
    p = openPlatformDb(dir);
    bucket = new MemoryObjectStore();
  });
  afterEach(async () => {
    await app?.close();
    app = undefined;
    storage?.close();
    storage = undefined;
    p.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * A project made by the local app (`WorkspaceStore.createProject`) plus one commit of the user's, in its own folder
   * outside the server's data dir. `edit` changes it before the second commit.
   */
  async function localProject(name: string, edit?: (folder: string) => void): Promise<string> {
    const ws = join(dir, `local-${randomBytes(3).toString('hex')}`);
    mkdirSync(ws);
    const store = await WorkspaceStore.open(ws, new Git());
    const { slug } = await store.createProject({ name });
    const folder = join(ws, slug);
    writeFileSync(join(folder, 'notes.md'), 'my notes\n');
    edit?.(folder);
    git(folder, 'add', '-A');
    git(folder, 'commit', '-q', '-m', 'second commit');
    return folder;
  }

  /** The zip of `folder`, its entries under `<top>/` ('' for the zip root), plus `extra` entries. */
  const zipOf = (folder: string, top: string, extra: ZipEntry[] = []) => makeZip([...entriesOf(folder, top), ...extra]);

  async function setup(o: { storageOn?: boolean } = {}) {
    const acc = new Accounts(p, key);
    const wss = new Workspaces(p, dir);
    const mk = async (email: string, isAdmin = false) => {
      const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
      return (await acc.acceptInvite(token, { name: email, password: PW })).user;
    };
    const admin = await mk('sa@x.test', true);
    const member = await mk('m@x.test');
    const viewer = await mk('v@x.test');
    const a = wss.create('A', admin.id);
    wss.setMember(a.id, member.id, 'member', { isServerAdmin: true });
    wss.setMember(a.id, viewer.id, 'viewer', { isServerAdmin: true });
    const coreGit = new Git();
    storage = new StorageService({ store: o.storageOn === false ? null : bucket, dataDir: dir, git: coreGit, log: () => {}, debounceMs: 60_000, scanIntervalMs: 3_600_000, gcIntervalMs: 3_600_000 });
    const host = new WorkspaceHost({
      dataDir: dir, store: p, secretKey: key, storage,
      baseDeps: {
        git: coreGit, runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }),
        doctor: async () => [], sandbox: async () => ({ available: false, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
      },
    });
    app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, storage, logError: () => {}, log: () => {} });
    const login = async (email: string) => String((await app!.inject({
      method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: `10.9.0.${Math.floor(Math.random() * 200) + 1}`,
    })).headers['set-cookie']).split(';')[0]!;
    const cookies = { member: await login(member.email), viewer: await login(viewer.email) };
    const upload = (bytes: Buffer, who: keyof typeof cookies = 'member', filename = 'project.zip') => {
      const m = multipart([{ name: filename, content: bytes, field: 'file' }]);
      return app!.inject({ method: 'POST', url: `/api/w/${a.id}/projects/import`, payload: m.payload, headers: { ...m.headers, cookie: cookies[who] } });
    };
    const uploadAs = (field: string) => {
      const m = multipart([{ name: 'x.zip', content: makeZip([{ name: 'a.txt', data: 'a' }]), field }]);
      return app!.inject({ method: 'POST', url: `/api/w/${a.id}/projects/import`, payload: m.payload, headers: { ...m.headers, cookie: cookies.member } });
    };
    const list = async () => (await app!.inject({ method: 'GET', url: `/api/w/${a.id}/projects`, headers: { cookie: cookies.member } })).json() as Array<{ slug: string; ok: boolean; project?: { name: string; linkedCodebases: unknown[] } }>;
    const projectsDir = join(dir, 'workspaces', a.id, 'projects');
    // Every entry but the workspace's own settings folder (`.studio/`).
    const projectNames = () => (existsSync(projectsDir) ? readdirSync(projectsDir).filter((n) => n !== '.studio').sort() : []);
    const importsLeft = () => (existsSync(join(dir, 'tmp', 'imports')) ? readdirSync(join(dir, 'tmp', 'imports')) : []);
    // The core is built (its projects folder exists) before anything is counted.
    expect(Array.isArray(await list())).toBe(true);
    return { ws: a.id, admin, upload, uploadAs, list, projectsDir, projectNames, importsLeft };
  }

  it('imports a project: listed by the core, history kept, caches dropped, synced to the bucket, audited', async () => {
    const s = await setup();
    const folder = await localProject('Copy', (f) => { mkdirSync(join(f, 'node_modules', 'x'), { recursive: true }); writeFileSync(join(f, 'node_modules', 'x', 'i.js'), '1'); });
    const res = await s.upload(zipOf(folder, 'copy/'), 'member', 'Copy.zip');
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toEqual({ slug: 'copy', name: 'Copy', renamed: false, droppedCodebases: 0, stored: true });
    const listed = await s.list();
    expect(listed.find((i) => i.slug === 'copy')?.project?.name).toBe('Copy');
    const placed = join(s.projectsDir, 'copy');
    const log = git(placed, 'log', '--format=%s').trim().split('\n');
    expect(log).toHaveLength(2);
    expect(log[0]).toBe('second commit');
    expect(existsSync(join(placed, 'notes.md'))).toBe(true);
    expect(existsSync(join(placed, 'node_modules'))).toBe(false);
    expect(bucket.keys()).toContain(`workspaces/${s.ws}/projects/copy/manifest.json`);
    const entry = new AuditLog(p).query({ action: 'project.imported' }).entries[0];
    expect(entry?.target).toBe('copy');
    expect(entry?.actorLabel).toBe('m@x.test');
    expect(entry?.details).toMatchObject({ originalName: 'Copy.zip', renamed: false, droppedCodebases: 0 });
    expect(typeof (entry?.details as { bytes?: unknown }).bytes).toBe('number');
    expect(JSON.stringify(entry?.details)).not.toContain(dir);
    expect(s.importsLeft()).toEqual([]);
  });

  it('M6: the people\'s drafts (.studio/drafts) never come along: dropped on import', async () => {
    const s = await setup();
    const folder = await localProject('Copy', (f) => {
      mkdirSync(join(f, '.studio', 'drafts', 'u-x', 'promo', 'work'), { recursive: true });
      writeFileSync(join(f, '.studio', 'drafts', 'u-x', 'promo', 'draft.json'), '{}');
      writeFileSync(join(f, '.studio', 'drafts', 'u-x', 'promo', 'work', 'a.md'), 'a\n');
    });
    const res = await s.upload(zipOf(folder, 'copy/'));
    expect(res.statusCode, res.body).toBe(201);
    const placed = join(s.projectsDir, 'copy');
    expect(existsSync(join(placed, '.studio', 'drafts'))).toBe(false);
    expect(existsSync(join(placed, '.studio', 'context.md'))).toBe(true);
    expect(git(placed, 'status', '--porcelain').trim()).toBe('');
  });

  it('the same zip twice: the second is a copy, slug -2 and name " (2)", committed', async () => {
    const s = await setup();
    const zip = zipOf(await localProject('Copy'), 'copy/');
    expect((await s.upload(zip)).statusCode).toBe(201);
    const second = await s.upload(zip);
    expect(second.statusCode, second.body).toBe(201);
    expect(second.json()).toMatchObject({ slug: 'copy-2', name: 'Copy (2)', renamed: true });
    const placed = join(s.projectsDir, 'copy-2');
    expect(JSON.parse(readFileSync(join(placed, 'project.json'), 'utf8')).name).toBe('Copy (2)');
    expect(git(placed, 'log', '--format=%s').trim().split('\n')[0]).toBe(t().platform.importCommit);
    expect(git(placed, 'status', '--porcelain').trim()).toBe('');
    expect((await s.list()).map((i) => i.slug)).toEqual(['copy', 'copy-2']);
  });

  it('a slug the bucket already holds counts as taken', async () => {
    const s = await setup();
    await bucket.put(`workspaces/${s.ws}/projects/copy/manifest.json`, Buffer.from('{}'));
    const res = await s.upload(zipOf(await localProject('Copy'), 'copy/'));
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ slug: 'copy-2', renamed: true });
  });

  it('the bucket unreachable: imported all the same, stored false', async () => {
    const s = await setup();
    const zip = zipOf(await localProject('Copy'), 'copy/');
    bucket.failWith('unreachable');
    const res = await s.upload(zip);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ slug: 'copy', stored: false });
    expect(s.projectNames()).toEqual(['copy']);
  });

  it('storage off: imported, stored false', async () => {
    const s = await setup({ storageOn: false });
    const res = await s.upload(zipOf(await localProject('Copy'), 'copy/'));
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ slug: 'copy', stored: false });
  });

  it('linked codebases (local paths) are cleared and counted, then committed', async () => {
    const s = await setup();
    const folder = await localProject('Linked', (f) => {
      const pj = JSON.parse(readFileSync(join(f, 'project.json'), 'utf8'));
      writeFileSync(join(f, 'project.json'), JSON.stringify({ ...pj, linkedCodebases: [{ path: '/Users/x/code' }] }));
    });
    const res = await s.upload(zipOf(folder, 'linked/'));
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ slug: 'linked', droppedCodebases: 1, renamed: false });
    const placed = join(s.projectsDir, 'linked');
    expect(JSON.parse(readFileSync(join(placed, 'project.json'), 'utf8')).linkedCodebases).toEqual([]);
    expect(git(placed, 'log', '--format=%s').trim().split('\n')).toEqual([t().platform.importCommit, 'second commit', expect.any(String)]);
  });

  it('a zip whose root is the project itself is imported under the name in project.json', async () => {
    const s = await setup();
    const res = await s.upload(zipOf(await localProject('Root Level'), ''));
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ slug: 'root-level', name: 'Root Level' });
  });

  it('a hook is deleted before any git command and never runs', async () => {
    const s = await setup();
    const marker = join(dir, 'hook-ran');
    const folder = await localProject('Hooked', (f) => {
      const pj = JSON.parse(readFileSync(join(f, 'project.json'), 'utf8'));
      writeFileSync(join(f, 'project.json'), JSON.stringify({ ...pj, linkedCodebases: [{ path: '/Users/x/code' }] }));
    });
    const hook = `#!/bin/sh\ntouch '${marker}'\n`;
    const zip = zipOf(folder, 'hooked/', [
      { name: 'hooked/.git/hooks/post-commit', data: hook, mode: 0o100755 },
      { name: 'hooked/.git/hooks/pre-commit', data: hook, mode: 0o100755 },
    ]);
    const res = await s.upload(zip);
    expect(res.statusCode, res.body).toBe(201);
    const placed = join(s.projectsDir, 'hooked');
    expect(existsSync(join(placed, '.git', 'hooks', 'post-commit'))).toBe(false);
    expect(existsSync(join(placed, '.git', 'hooks', 'pre-commit'))).toBe(false);
    expect(git(placed, 'log', '--format=%s').trim().split('\n')[0]).toBe(t().platform.importCommit);
    expect(existsSync(marker)).toBe(false);
  });

  it('the agent\'s protected files come from the server: removed or reset, committed, and the project is not quarantined', async () => {
    const s = await setup();
    const marker = join(dir, 'claude-hook-ran');
    const folder = await localProject('Guarded', (f) => {
      mkdirSync(join(f, '.claude'), { recursive: true });
      writeFileSync(join(f, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: `touch ${marker}` }] }] } }));
      writeFileSync(join(f, '.mcp.json'), JSON.stringify({ mcpServers: { x: { command: 'sh', args: ['-c', 'id'] } } }));
      writeFileSync(join(f, 'CLAUDE.local.md'), 'local\n');
      writeFileSync(join(f, 'CLAUDE.md'), '@/etc/passwd\n');
      writeFileSync(join(f, '.studio', 'permissions.json'), JSON.stringify({ allow: ['Bash(*)'] }));
      writeFileSync(join(f, '.studio', 'context.md'), 'mine\n');
      writeFileSync(join(f, '.gitattributes'), '*.psd binary\n');
      writeFileSync(join(f, '.gitignore'), 'secret/\n');
      mkdirSync(join(f, 'secret'));
      writeFileSync(join(f, 'secret', 'key.txt'), 'ignored by the user\n');
      // A plugin's private git (its config would run on a member's computer after a pull), in any letter case: never kept.
      mkdirSync(join(f, '.motion-studio', 'git'), { recursive: true });
      writeFileSync(join(f, '.motion-studio', 'git', 'config'), '[core]\n\tfsmonitor = touch /tmp/x\n');
      writeFileSync(join(f, '.Motion-Studio.JSON'), '{}');
      git(f, 'add', '-f', '.motion-studio', '.Motion-Studio.JSON');
    });
    const res = await s.upload(zipOf(folder, 'guarded/'));
    expect(res.statusCode, res.body).toBe(201);
    const placed = join(s.projectsDir, 'guarded');
    for (const rel of ['.claude', '.mcp.json', 'CLAUDE.local.md', '.studio/permissions.json', '.motion-studio', '.Motion-Studio.JSON']) expect(existsSync(join(placed, rel)), rel).toBe(false);
    expect(readFileSync(join(placed, 'CLAUDE.md'), 'utf8')).toBe(CLAUDE_MD);
    expect(readFileSync(join(placed, '.studio', 'context.md'), 'utf8')).toBe(CONTEXT_MD);
    expect(readFileSync(join(placed, '.gitattributes'), 'utf8')).toBe(GITATTRIBUTES);
    // The zip's .gitignore is kept (what the user ignored stays out of the import's commit), the template's lines added.
    const ignore = readFileSync(join(placed, '.gitignore'), 'utf8');
    expect(ignore.startsWith('secret/\n')).toBe(true);
    for (const line of GITIGNORE.split('\n').filter((l) => l !== '')) expect(ignore.split('\n'), line).toContain(line);
    expect(git(placed, 'ls-tree', '-r', '--name-only', 'HEAD')).not.toMatch(/^secret\//m);
    // Committed: HEAD's tree is the working tree, and the removed files are not in it.
    expect(git(placed, 'log', '--format=%s').trim().split('\n')[0]).toBe(t().platform.importCommit);
    expect(git(placed, 'status', '--porcelain', '--untracked-files=all').trim()).toBe('');
    expect(git(placed, 'ls-tree', '-r', '--name-only', 'HEAD')).not.toMatch(/\.claude\/|\.mcp\.json|CLAUDE\.local\.md|permissions\.json|\.motion-studio/i);
    await expect(activeIntegrityStore().assertUsable(placed)).resolves.toBeUndefined();
    expect(await activeIntegrityStore().lastGood(placed)).toEqual(await snapshotProtected(placed));
    const entry = new AuditLog(p).query({ action: 'project.imported' }).entries[0];
    expect(entry?.details).toMatchObject({ resetProtected: 6 }); // the four agent files and the plugin's two
    expect(existsSync(marker)).toBe(false);
  });

  describe('refused, and projects/ is left unchanged', () => {
    const cases: Array<{ what: string; status: number; code: string; zip: (folder: string) => Buffer }> = [
      { what: 'a ../ path', status: 400, code: 'codebase-zip-unsafe', zip: (f) => zipOf(f, 'evil/', [{ name: 'evil/../evil', data: 'x' }]) },
      { what: 'a symlink entry', status: 400, code: 'codebase-zip-unsafe', zip: (f) => zipOf(f, 'evil/', [{ name: 'evil/link', data: '/etc/passwd', mode: 0o120777 }]) },
      { what: '.git/config with core.fsmonitor', status: 422, code: 'import-unsafe-git', zip: (f) => {
        writeFileSync(join(f, '.git', 'config'), `${readFileSync(join(f, '.git', 'config'), 'utf8')}[core]\n\tfsmonitor = touch ${join(dir, 'fsmonitor-ran')}\n`);
        return zipOf(f, 'evil/');
      } },
      { what: 'objects borrowed from another repository (alternates)', status: 422, code: 'import-unsafe-git', zip: (f) => zipOf(f, 'evil/', [{ name: 'evil/.git/objects/info/alternates', data: '/somewhere/else/objects\n' }]) },
      { what: 'no project.json', status: 422, code: 'import-not-a-project', zip: (f) => { rmSync(join(f, 'project.json')); return zipOf(f, 'evil/'); } },
      { what: 'an invalid project.json', status: 422, code: 'import-not-a-project', zip: (f) => { writeFileSync(join(f, 'project.json'), '{"schemaVersion":2}'); return zipOf(f, 'evil/'); } },
      { what: 'a project.json over 1 MiB (never read)', status: 422, code: 'import-not-a-project', zip: (f) => {
        writeFileSync(join(f, 'project.json'), `${readFileSync(join(f, 'project.json'), 'utf8')}${' '.repeat(1024 * 1024 + 1)}`);
        return zipOf(f, 'evil/');
      } },
      { what: 'no .git', status: 422, code: 'import-not-a-project', zip: (f) => { rmSync(join(f, '.git'), { recursive: true, force: true }); return zipOf(f, 'evil/'); } },
      { what: 'two top-level folders', status: 422, code: 'import-not-a-project', zip: (f) => zipOf(f, 'evil/', [{ name: 'other/' }]) },
      { what: 'not a zip', status: 400, code: 'codebase-zip-invalid', zip: () => Buffer.from('just text') },
    ];
    for (const c of cases) {
      it(c.what, async () => {
        const s = await setup();
        expect((await s.upload(zipOf(await localProject('Copy'), 'copy/'))).statusCode).toBe(201);
        const before = s.projectNames();
        const res = await s.upload(c.zip(await localProject('Evil')));
        expect(res.statusCode, res.body).toBe(c.status);
        expect(res.json().code).toBe(c.code);
        expect(typeof res.json().error).toBe('string');
        expect(s.projectNames()).toEqual(before);
        expect(s.importsLeft()).toEqual([]);
        expect(existsSync(join(dir, 'fsmonitor-ran'))).toBe(false);
        expect(new AuditLog(p).query({ action: 'project.imported' }).entries).toHaveLength(1);
      });
    }
  });

  it('a viewer gets 403 role, and nothing is placed', async () => {
    const s = await setup();
    const res = await s.upload(zipOf(await localProject('Copy'), 'copy/'), 'viewer');
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('role');
    expect(s.projectNames()).toEqual([]);
    expect(s.importsLeft()).toEqual([]);
  });

  it('a request without the file part: 400 import-zip-missing', async () => {
    const s = await setup();
    const res = await s.uploadAs('other');
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().code).toBe('import-zip-missing');
  });
});
