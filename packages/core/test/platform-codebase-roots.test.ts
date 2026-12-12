// @vitest-environment node
/**
 * Server phase 2, Task 6: behind the platform a creative, a project, a brief or a brand analysis links only codebases of
 * the workspace's own codebase store (`<dataDir>/workspaces/<id>/codebases/`). The core takes the allowed folders as
 * `codebaseRoots` (per instance, never module-global): a folder strictly inside a root, compared on real paths, passes;
 * anything else answers 400 `codebase-not-allowed`, and a stored one outside the roots is left out of the agent's context
 * with a note. Single-user (no roots) keeps accepting any local folder: the existing suites are the guard.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EMPTY_BRIEF_FORM, messages, type ConversationEntry } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { BrandStore } from '../src/brand/brand-store.ts';
import { BriefSessionStore } from '../src/brief/brief-session-store.ts';
import { Git } from '../src/git.ts';
import { setLocale, t } from '../src/i18n.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { CodebaseStore } from '../src/platform/codebases.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';
import { briefApp, briefHelpers, S, type BriefApp } from './helpers/brief-app.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const brief = { goal: 'Lancio app', message: '', formats: ['instagram-post-1x1'], durationSec: 10, assets: [], notes: '' };

type Res = { statusCode: number; body: string; json(): { code?: string; error?: string } };
const refused = (res: Res, what: string) => {
  expect(res.statusCode, `${what}: ${res.body}`).toBe(400);
  expect(res.json().code, `${what}: ${res.body}`).toBe('codebase-not-allowed');
  expect(res.json().error, what).toBe(t().errors.codebaseNotAllowed);
};
const accepted = (res: Res, what: string) => expect(res.statusCode, `${what}: ${res.body}`).toBeLessThan(300);

describe('behind the platform: codebases come from the workspace store', { timeout: 60_000 }, () => {
  let dir: string;
  let key: Buffer;
  let p: PlatformDb;
  let app: FastifyInstance | undefined;
  let codebases: CodebaseStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ms-platform-roots-'));
    key = randomBytes(32);
    p = openPlatformDb(dir);
  });
  afterEach(async () => {
    await app?.close();
    app = undefined;
    p.close();
    // Read-only codebase folders: writable again so the temp folder can go.
    const open = (d: string): void => {
      if (!existsSync(d) || !lstatSync(d).isDirectory()) return;
      chmodSync(d, 0o755);
      for (const e of readdirSync(d)) open(join(d, e));
    };
    open(dir);
    rmSync(dir, { recursive: true, force: true });
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x.test', '-c', 'init.defaultBranch=main', ...args], { cwd, stdio: 'pipe' });
  /** A bare repository with one commit, cloned over `file://` (the store's test mode). */
  function repo(): string {
    const bare = join(dir, `remote-${randomBytes(3).toString('hex')}.git`);
    const work = `${bare}-work`;
    mkdirSync(bare);
    mkdirSync(work);
    git(bare, 'init', '--bare', '-q');
    git(work, 'init', '-q');
    writeFileSync(join(work, 'theme.css'), ':root { --accent: #F28C28; }\n');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'init');
    git(work, 'push', '-q', bare, 'HEAD:main');
    return pathToFileURL(bare).href;
  }

  async function setup() {
    const acc = new Accounts(p, key);
    const wss = new Workspaces(p, dir);
    const mk = async (email: string, isAdmin = false) => {
      const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
      return (await acc.acceptInvite(token, { name: email, password: PW })).user;
    };
    const admin = await mk('sa@x.test', true);
    const member = await mk('m@x.test');
    const a = wss.create('A', admin.id);
    const b = wss.create('B', admin.id);
    wss.setMember(a.id, member.id, 'member', { isServerAdmin: true });
    // The ONE store of the platform, shared with the routes (a second instance would mark running syncs as failed).
    codebases = new CodebaseStore(p, key, dir, new AuditLog(p), { allowFileUrlsForTests: true });
    const host = new WorkspaceHost({
      dataDir: dir, store: p, secretKey: key,
      baseDeps: {
        git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }),
        doctor: async () => [], sandbox: async () => ({ available: false, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
      },
    });
    app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, codebases, logError: () => {} });
    const actor = { userId: admin.id, label: admin.email };
    const add = async (ws: string) => {
      const cb = await codebases.addGit(ws, { name: 'App', url: repo() }, actor);
      await codebases.whenIdle(cb.id);
      expect(codebases.list(ws).find((c) => c.id === cb.id)?.status).toBe('ready');
      return codebases.folderOf(ws, cb.id).replace(/\/$/, '');
    };
    const cookie = String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: member.email, password: PW }, remoteAddress: '10.9.0.1' })).headers['set-cookie']).split(';')[0]!;
    const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
      app!.inject({ method, url: `/api/w/${a.id}${url}`, payload: payload as object, headers: { cookie } });
    expect((await call('POST', '/projects', { name: 'Acme' })).statusCode).toBeLessThan(300);
    return { a, b, add, call };
  }

  /** Every way to link a folder, each answered by `check`. */
  async function everyLink(call: Awaited<ReturnType<typeof setup>>['call'], path: string, check: (res: Res, what: string) => void) {
    const folders = [{ path }];
    const created = await call('POST', '/projects/acme/creatives', { title: 'L', brief, generate: false, linkedCodebases: folders });
    check(created, `create ${path}`);
    const plain = await call('POST', '/projects/acme/creatives', { title: 'Plain', brief, generate: false });
    accepted(plain, 'create without folders');
    const slug = (plain.json() as { slug: string }).slug;
    check(await call('PUT', `/projects/acme/creatives/${slug}`, { linkedCodebases: folders }), `edit ${path}`);
    check(await call('PUT', '/projects/acme', { linkedCodebases: folders }), `project ${path}`);
    check(await call('POST', '/projects/acme/brand/sources', { kind: 'codebase', path }), `brand source ${path}`);
    check(await call('POST', '/projects/acme/brief-session', { form: { ...EMPTY_BRIEF_FORM, linkedCodebases: folders }, userEdited: [] }), `brief start ${path}`);
    const started = await call('POST', '/projects/acme/brief-session', { form: EMPTY_BRIEF_FORM, userEdited: [] });
    accepted(started, 'brief start without folders');
    const id = (started.json() as { id: string }).id;
    check(await call('PUT', `/projects/acme/brief-session/${id}/context`, { codebases: folders, assets: [] }), `brief context ${path}`);
    check(await call('PUT', `/projects/acme/brief-session/${id}/form`, { form: { ...EMPTY_BRIEF_FORM, linkedCodebases: folders }, userEdited: [], baseRevision: 0 }), `brief form ${path}`);
  }

  it('a codebase from the workspace store links to a creative, the project, a brand source and the brief', async () => {
    const { a, add, call } = await setup();
    const folder = await add(a.id);
    await everyLink(call, folder, accepted);
    const project = await call('GET', '/projects/acme');
    expect(JSON.stringify(project.json())).toContain(folder);
  });

  it("a folder of another workspace's store → 400 codebase-not-allowed", async () => {
    const { a, b, add, call } = await setup();
    await add(a.id);
    const other = await add(b.id);
    await everyLink(call, other, refused);
  });

  it('/, DATA_DIR, the store folder itself, a staging folder and a link inside the store pointing outside → refused', async () => {
    const { a, add, call } = await setup();
    const folder = await add(a.id);
    const root = join(folder, '..');
    const outside = mkdtempSync(join(tmpdir(), 'ms-outside-'));
    try {
      symlinkSync(outside, join(root, 'escape'));
      mkdirSync(join(root, '.stage-x'));
      for (const path of ['/', dir, root, join(root, 'escape'), join(root, '.stage-x'), join(folder, '..', '..', 'projects'), 'relative/path']) {
        await everyLink(call, path, refused);
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('a core with codebaseRoots (the per-instance rule)', { timeout: 60_000 }, () => {
  let tb: BriefApp;
  let store: string;
  let folder: string;
  afterEach(async () => {
    for (const r of tb.runner.runs) r.end();
    await tb.app.close();
    rmSync(tb.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  beforeEach(async () => {
    setLocale('en');
    tb = await briefApp({ codebaseRoots: (base) => [join(base, 'store')] });
    store = join(tb.base, 'store');
    folder = join(store, 'cb-1');
    await mkdir(join(folder, 'src'), { recursive: true });
    await writeFile(join(folder, 'src', 'theme.css'), ':root { --accent: #F28C28; }\n');
  });
  const outsideNote = (path: string) => messages('en').jobs.codebaseIgnored({ path, reason: messages('en').jobs.codebaseOutsideStore });

  it("a creative turn reads a store codebase read-only; a stored folder outside the roots is left out with a note", async () => {
    expect((await tb.app.inject({ method: 'PUT', url: '/api/projects/acme', payload: { linkedCodebases: [{ path: folder }] } })).statusCode).toBe(200);
    // Written behind the API's back (an older project.json): a folder outside the roots.
    const file = join(tb.projectDir, 'project.json');
    const project = JSON.parse(await readFile(file, 'utf8')) as { linkedCodebases: Array<{ path: string }> };
    project.linkedCodebases.push({ path: tb.code });
    await writeFile(file, JSON.stringify(project));
    const res = await tb.app.inject({ method: 'POST', url: '/api/projects/acme/creatives', payload: { title: 'Lancio', brief, generate: true } });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const slug = (res.json() as { slug: string }).slug;
    const run = await tb.runner.next(0);
    expect(run.req.addDirs).toEqual([folder]);
    expect(run.req.disallowedTools).toContain(`Edit(/${folder}/**)`);
    const conv = (await tb.app.inject(`/api/projects/acme/creatives/${slug}/conversation`)).json() as ConversationEntry[];
    expect(conv.filter((e) => e.type === 'system').map((e) => (e as { text: string }).text)).toContain(outsideNote(tb.code));
    // Nothing to render here: the turn is stopped (no fix attempts), and the test waits for it to settle.
    await tb.app.inject({ method: 'POST', url: `/api/jobs/${(res.json() as { job: { id: string } }).job.id}/cancel` });
    await briefHelpers(tb).waitIdle();
  });

  it('the brief agent reads a store codebase; a session folder outside the roots is left out with a note', async () => {
    const h = briefHelpers(tb);
    const s = await h.open();
    const sent = await h.send(s.id, 'Lancio', { codebases: [{ path: folder }] });
    expect(sent.statusCode, sent.body).toBe(202);
    const first = await tb.runner.next(0);
    expect(first.req.addDirs).toEqual([folder]);
    first.finish({ write: false });
    await h.waitIdle();
    // A folder outside the roots stored in the session (written behind the API's back, as a link made before the rule).
    await new BriefSessionStore(join(tb.base, 'config')).update(tb.projectDir, s.id, (cur) => ({ context: { ...cur.context, codebases: [...cur.context.codebases, { path: tb.code }] } }));
    // The client sends the session's context back as it is: a folder already in it passes unchanged (dropped at run time).
    const again = await h.send(s.id, 'Ancora', { codebases: [{ path: folder }, { path: tb.code }] });
    expect(again.statusCode, again.body).toBe(202);
    const second = await tb.runner.next(1);
    expect(second.req.addDirs).toEqual([folder]);
    second.finish({ write: false });
    await h.waitIdle();
    const lines = (await h.conversation(s.id)).filter((e) => e.type === 'system').map((e) => (e as { text: string }).text);
    expect(lines).toContain(outsideNote(tb.code));
  });

  it('brand analysis from a store codebase works; a stored source outside the roots is skipped with a note', async () => {
    const added = await tb.app.inject({ method: 'POST', url: '/api/projects/acme/brand/sources', payload: { kind: 'codebase', path: folder } });
    expect(added.statusCode, added.body).toBe(201);
    refused(await tb.app.inject({ method: 'POST', url: '/api/projects/acme/brand/sources', payload: { kind: 'codebase', path: tb.code } }), 'brand outside');
    // Stored behind the API's back.
    await new BrandStore(tb.projectDir).addSource({ kind: 'codebase', path: tb.code, real: tb.code });
    const res = await tb.app.inject({ method: 'POST', url: '/api/projects/acme/brand/analyze', payload: {} });
    expect(res.statusCode, res.body).toBe(202);
    const run = await tb.runner.next(0);
    expect(run.req.addDirs).toContain(folder);
    expect(run.req.addDirs).not.toContain(tb.code);
    const job = ((await tb.app.inject('/api/jobs')).json() as Array<{ kind: string; notes?: string[] }>).find((j) => j.kind === 'brand-analysis')!;
    expect(job.notes?.join('\n')).toContain(tb.code);
    expect(job.notes?.join('\n')).toContain(t().errors.codebaseNotAllowed);
    run.finish({ write: false });
    await briefHelpers(tb).waitIdle();
  });

  it('links refused outside the roots, accepted inside (creative, project, brief)', async () => {
    const created = await tb.app.inject({ method: 'POST', url: '/api/projects/acme/creatives', payload: { title: 'A', brief, generate: false, linkedCodebases: [{ path: folder }] } });
    expect(created.statusCode, created.body).toBeLessThan(300);
    refused(await tb.app.inject({ method: 'POST', url: '/api/projects/acme/creatives', payload: { title: 'B', brief, generate: false, linkedCodebases: [{ path: tb.code }] } }), 'creative outside');
    refused(await tb.app.inject({ method: 'PUT', url: '/api/projects/acme', payload: { linkedCodebases: [{ path: store }] } }), 'the root itself');
    refused(await tb.app.inject({ method: 'POST', url: S, payload: { form: { ...EMPTY_BRIEF_FORM, linkedCodebases: [{ path: tb.code }] }, userEdited: [] } }), 'brief outside');
  });

  it('the rule is per instance: a core without roots next to one with roots accepts any local folder', async () => {
    const free = await briefApp();
    try {
      const res = await free.app.inject({ method: 'PUT', url: '/api/projects/acme', payload: { linkedCodebases: [{ path: free.code }] } });
      expect(res.statusCode, res.body).toBe(200);
      // Even a folder of the other core's workspace store: no roots, no store rule.
      const other = await free.app.inject({ method: 'PUT', url: '/api/projects/acme', payload: { linkedCodebases: [{ path: folder }] } });
      expect(other.statusCode, other.body).toBe(200);
    } finally {
      await free.app.close();
      rmSync(free.base, { recursive: true, force: true });
    }
    refused(await tb.app.inject({ method: 'PUT', url: '/api/projects/acme', payload: { linkedCodebases: [{ path: tb.code }] } }), 'roots still apply');
  });
});
