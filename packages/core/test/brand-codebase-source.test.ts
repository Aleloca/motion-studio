import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { SECRET_PATTERNS } from '@motion-studio/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildClaudeArgs } from '../src/agent/claude-code-runner.ts';
import { buildAgentPolicy, type PolicyInput } from '../src/agent/policy.ts';
import type { AgentRunner, AgentTurnRequest } from '../src/agent/runner.ts';
import { AppConfigStore } from '../src/app-config.ts';
import { caseFoldGlob, dirDenyRules, fileDenyRules, findCodebaseSecrets, resolveBrandCodebase, secretReadRules, secretSandboxGlobs } from '../src/codebases.ts';
import { sensitiveHomeEntries } from '../src/agent/sandbox.ts';
import { Git } from '../src/git.ts';
import { buildTestCore } from './helpers/core-app.ts';
import { fixtureCodebase } from './helpers/brand-codebase.ts';
import { testLauncher } from './helpers/launcher.ts';
import { legacyPolicy } from './helpers/legacy-policy.ts';
import { testDownloads } from './helpers/downloads.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const cleanup: string[] = [];
afterEach(async () => { for (const d of cleanup.splice(0)) await rm(d, { recursive: true, force: true }); });
const temp = async (prefix: string) => { const d = await realpath(await mkdtemp(join(tmpdir(), prefix))); cleanup.push(d); return d; };
const codebase = async (git = true) => { const d = await fixtureCodebase({ git }); cleanup.push(dirname(d)); return d; };

/** A runner that never starts anything: it records the request and ends the turn at once. */
function recordingRunner() {
  const requests: AgentTurnRequest[] = [];
  const runner: AgentRunner = { start: (req) => { requests.push(req); return { done: Promise.resolve({ status: 'succeeded' as const }), cancel: () => {} }; } };
  return { runner, requests };
}

describe('secretReadRules', () => {
  it('denies every secret pattern under the folder, in the exact case and case-folded', () => {
    const rules = secretReadRules('/Users/me/dev/app');
    expect(rules).toContain('Read(//Users/me/dev/app/**/.env*)');
    expect(rules).toContain('Read(//Users/me/dev/app/**/*.pem)');
    expect(rules).toContain('Read(//Users/me/dev/app/**/GoogleService-Info.plist)');
    expect(rules).toContain(`Read(/${caseFoldGlob('/Users/me/dev/app')}/**/.[eE][nN][vV]*)`);
    expect(rules).toContain('Read(//[uU][sS][eE][rR][sS]/[mM][eE]/[dD][eE][vV]/[aA][pP][pP]/**/.[eE][nN][vV]*)');
    for (const p of SECRET_PATTERNS) expect(rules).toContain(`Read(//Users/me/dev/app/**/${p})`);
  });
  it('also denies the contents of patterns that name folders', () => {
    const rules = secretReadRules('/a/app');
    for (const r of ['Read(//a/app/**/credentials*/**)', 'Read(//a/app/**/secrets*/**)', 'Read(//a/app/**/.git/**)', 'Read(//a/app/**/.env*/**)']) expect(rules).toContain(r);
    // Fix round 1 (M5): every pattern can name a folder.
    expect(rules).toContain('Read(//a/app/**/*.key/**)');
  });
  it('escapes the folder\'s glob characters and refuses control characters', () => {
    const rules = secretReadRules('/a/My App [x] {y} (z)*?');
    expect(rules[0]).toBe('Read(//a/My App \\[x\\] \\{y\\} \\(z\\)\\*\\?/**/.env*)');
    // Folded: the escapes stay, only letters become classes.
    expect(rules.find((r) => r.endsWith('/**/.[eE][nN][vV]*)'))).toBe('Read(//[aA]/[mM][yY] [aA][pP][pP] \\[[xX]\\] \\{[yY]\\} \\([zZ]\\)\\*\\?/**/.[eE][nN][vV]*)');
    expect(secretReadRules('/a/b\nc')).toEqual([]);
    expect(secretReadRules('/a/b\u0007c')).toEqual([]);
  });
});

describe('buildAgentPolicy for a brand analysis of codebases', () => {
  const base: PolicyInput = {
    kind: 'brand-analysis', sandbox: true, home: '/Users/me', configDir: '/Users/me/Library/Application Support/Motion Studio',
    codebases: ['/Users/me/dev/app'], protectedFiles: [], protectedDirs: [], extraDomains: [], projectAllowRules: [], mcpTools: [],
    autoApproveSandboxed: false, codebaseSecrets: { files: ['/Users/me/dev/app/.ENV'], dirs: ['/Users/me/dev/app/.git'] },
  };
  type Sb = { sandbox: { filesystem: { denyRead: string[]; denyWrite: string[] } } };
  const bare = (list: string[]) => list.filter((r) => ['Read', 'Glob', 'Grep', 'Bash', 'WebFetch'].includes(r));
  // Exact case only (fix round 2, N1): a folded allow would open other folders on a case-sensitive disk.
  const scoped = ['Read(//Users/me/dev/app/**)', 'Glob(//Users/me/dev/app/**)'];
  it('read-only, secrets denied by pattern and by exact path, reads scoped to the codebase', () => {
    const p = buildAgentPolicy(base);
    for (const t of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) expect(p.disallowedTools).toContain(`${t}(//Users/me/dev/app/**)`);
    expect(p.disallowedTools).toEqual(expect.arrayContaining(secretReadRules('/Users/me/dev/app')));
    expect(p.disallowedTools).toEqual(expect.arrayContaining(['Read(//Users/me/dev/app/.ENV)', 'Read(//Users/me/dev/app/.git/**)', 'Read(//Users/me/dev/app/.git)']));
    // C1/I1/I2: only scoped reads; no bare Read/Glob/Grep, no Bash, no WebFetch without a website, Grep and Bash denied.
    expect(p.allowedTools).toEqual(scoped);
    expect(bare(p.disallowedTools)).toEqual(['Bash', 'Grep', 'WebFetch']);
    expect(p.addDirs).toEqual(['/Users/me/dev/app']);
    const fs = (p.settings as Sb).sandbox.filesystem;
    expect(fs.denyWrite).toContain('/Users/me/dev/app');
    expect(fs.denyRead).toEqual(expect.arrayContaining(['/Users/me/dev/app/.ENV', '/Users/me/dev/app/.git', ...secretSandboxGlobs('/Users/me/dev/app', (x) => x)]));
    expect(fs.denyRead).toContain('/Users/me/dev/app/**/.env*');
    expect(fs.denyRead).toContain('/Users/me/dev/app/**/.[eE][nN][vV]*');
  });
  it('N1: allows are exact-case, for the given and the real spelling; only deny rules are case-folded', () => {
    const p = buildAgentPolicy({ ...base, codebases: ['/Users/me/link-app', '/Users/me/dev/app'] });
    expect(p.allowedTools).toEqual(['Read(//Users/me/link-app/**)', 'Glob(//Users/me/link-app/**)', ...scoped]);
    expect(p.allowedTools.some((r) => r.includes('['))).toBe(false);
    expect(p.disallowedTools).toContain('Read(//[uU][sS][eE][rR][sS]/[mM][eE]/[dD][eE][vV]/[aA][pP][pP]/**/.[eE][nN][vV]*)');
    expect(buildAgentPolicy({ ...base, codebases: ['/a/App [x]'] }).allowedTools).toEqual(['Read(//a/App \\[x\\]/**)', 'Glob(//a/App \\[x\\]/**)']);
  });
  it('with a website source WebFetch stays allowed, Bash(mkdir/ffprobe) are still gone', () => {
    for (const sandbox of [true, false]) {
      const p = buildAgentPolicy({ ...base, sandbox, brandWebsite: true, mcpTools: ['mcp__studio__download_file'] });
      expect(p.allowedTools).toEqual(['WebFetch', ...scoped, 'mcp__studio__download_file']);
      expect(bare(p.disallowedTools)).toEqual(['Bash', 'Grep']);
    }
  });
  it('without the sandbox the tool rules are the same and no command is pre-allowed', () => {
    const p = buildAgentPolicy({ ...base, sandbox: false });
    expect(p.settings).toBeNull();
    expect(p.disallowedTools).toEqual(expect.arrayContaining(secretReadRules('/Users/me/dev/app')));
    expect(p.allowedTools).toEqual(scoped);
    expect(p.allowedTools.some((r) => r.startsWith('Bash'))).toBe(false);
    expect(bare(p.disallowedTools)).toEqual(['Bash', 'Grep', 'WebFetch']);
  });
  it('C1: jobs without brand codebases match the pre-Phase 14 policy exactly', () => {
    const cases: PolicyInput[] = [
      { ...base, codebases: [], codebaseSecrets: undefined },
      { ...base, codebases: [], codebaseSecrets: undefined, sandbox: false, brandWebsite: true, mcpTools: ['mcp__studio__download_file'] },
      { ...base, kind: 'creative', codebaseSecrets: undefined },
      { ...base, kind: 'creative', sandbox: false, codebaseSecrets: undefined, autoApproveSandboxed: true },
      { ...base, kind: 'describe', codebases: [], codebaseSecrets: undefined },
      { ...base, kind: 'localize', codebases: [], codebaseSecrets: undefined },
    ];
    // Review I1 (2026-12-15) added, on purpose, the editing tools' deny rules on the sensitive home entries and the config
    // folder (defence in depth for the project's Edit grant): the policy is the frozen one plus exactly those rules.
    const editTools = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
    for (const c of cases) {
      const { codebaseSecrets: _s, brandWebsite: _w, ...legacyInput } = c;
      const sensitive = sensitiveHomeEntries(c.home);
      const added = [...dirDenyRules(editTools, [...sensitive.dirs, c.configDir]), ...fileDenyRules(editTools, sensitive.files)];
      const legacy = legacyPolicy({ ...legacyInput });
      // Right after the Read rules on the sensitive files.
      const at = legacy.disallowedTools.indexOf(fileDenyRules(['Read'], sensitive.files).at(-1)!) + 1;
      expect(at).toBeGreaterThan(0);
      const expected = { ...legacy, disallowedTools: [...legacy.disallowedTools.slice(0, at), ...added, ...legacy.disallowedTools.slice(at)] };
      expect(buildAgentPolicy(c), `${c.kind} sandbox=${c.sandbox}`).toEqual(expected);
    }
  });
  it('a creative keeps its codebase rules unchanged (no secret rules, Edit only)', () => {
    const p = buildAgentPolicy({ ...base, kind: 'creative' });
    expect(p.disallowedTools.some((r) => r.startsWith('Read(//Users/me/dev/app'))).toBe(false);
    expect(p.disallowedTools).not.toContain('Write(//Users/me/dev/app/**)');
  });
});

describe('findCodebaseSecrets', () => {
  it('finds secret files and folders whatever the case, and links that leave the codebase', async () => {
    const cb = await codebase();
    const outside = await temp('ms-outside-');
    await writeFile(join(outside, 'notes.txt'), 'x');
    await writeFile(join(cb, 'public', 'Secrets.JSON'), '{}');
    await writeFile(join(cb, '.ENV.local'), 'x');
    await symlink(join(outside, 'notes.txt'), join(cb, 'public', 'away.svg'));
    await symlink(join(cb, '.env'), join(cb, 'public', 'inner.png'));
    await symlink(join(cb, 'src', 'theme.css'), join(cb, 'public', 'theme-link.css'));
    const found = await findCodebaseSecrets(cb);
    expect(found.truncated).toBe(false);
    expect(found.files.sort()).toEqual([join(cb, '.ENV.local'), join(cb, '.env'), join(cb, 'config', '.env.production'), join(cb, 'public', 'Secrets.JSON'), join(cb, 'public', 'away.svg'), join(cb, 'public', 'inner.png')].sort());
    expect(found.dirs).toEqual([join(cb, '.git')]);
  });
});

describe('the launcher with a brand analysis of a codebase', () => {
  it('passes --add-dir, the read-only and secret rules, and Read/Glob/Grep only with codebases', async () => {
    const cb = await codebase();
    const project = await temp('ms-proj-');
    const { runner, requests } = recordingRunner();
    const launcher = testLauncher(runner);
    const run = await launcher.start({ kind: 'brand-analysis', jobId: 'j1', projectSlug: 'acme', projectDir: project, codebases: [cb], request: { prompt: 'x' }, onEvent: () => {} });
    await run.done;
    const args = buildClaudeArgs(requests[0]!);
    expect(args.join('\n')).toContain(`--add-dir\n${cb}`);
    const disallowed = requests[0]!.disallowedTools!;
    expect(disallowed).toContain(`Edit(/${cb}/**)`);
    expect(disallowed).toContain(`Write(/${cb}/**)`);
    expect(disallowed).toContain(`Read(/${cb}/**/.env*)`);
    expect(disallowed).toContain(`Read(/${cb}/.env)`);
    expect(disallowed).toContain(`Read(/${cb}/config/.env.production)`);
    expect(disallowed).toContain(`Read(/${cb}/.git/**)`);
    const allowed = requests[0]!.allowedTools!;
    expect(allowed).toEqual(expect.arrayContaining([`Read(/${cb}/**)`, `Glob(/${cb}/**)`]));
    expect(allowed.filter((r) => ['Read', 'Glob', 'Grep', 'WebFetch'].includes(r) || r.startsWith('Grep') || r.startsWith('Bash'))).toEqual([]);
    expect(disallowed).toEqual(expect.arrayContaining(['Bash', 'Grep', 'WebFetch']));
    const args2 = buildClaudeArgs(requests[0]!);
    expect(args2.slice(args2.indexOf('--allowedTools') + 1).filter((a) => a === 'Read' || a === 'Glob' || a === 'Grep')).toEqual([]);
    const again = await launcher.start({ kind: 'brand-analysis', jobId: 'j2', projectSlug: 'acme', projectDir: project, codebases: [], request: { prompt: 'x' }, onEvent: () => {} });
    await again.done;
    expect(requests[1]!.allowedTools).not.toContain('Read');
    expect(buildClaudeArgs(requests[1]!)).not.toContain('--add-dir');
  });
  it('gives the sandbox denyWrite on the codebase and denyRead on its secrets', async () => {
    const cb = await codebase();
    const project = await temp('ms-proj-');
    const { runner, requests } = recordingRunner();
    const launcher = testLauncher(runner, { sandbox: async () => ({ available: true, reason: 'ok' }) });
    await (await launcher.start({ kind: 'brand-analysis', jobId: 'j1', projectSlug: 'acme', projectDir: project, codebases: [cb], request: { prompt: 'x' }, onEvent: () => {} })).done;
    const fs = (requests[0]!.settings as { sandbox: { filesystem: { denyRead: string[]; denyWrite: string[] } } }).sandbox.filesystem;
    expect(fs.denyWrite).toContain(cb);
    expect(fs.denyRead).toEqual(expect.arrayContaining([join(cb, '.env'), join(cb, 'config', '.env.production'), join(cb, '.git'), `${cb}/**/.env*`]));
  });
  it('refuses a codebase path with control characters', async () => {
    const project = await temp('ms-proj-');
    const { runner, requests } = recordingRunner();
    await expect(testLauncher(runner).start({ kind: 'brand-analysis', jobId: 'j1', projectSlug: 'acme', projectDir: project, codebases: ['/tmp/a\nb'], request: { prompt: 'x' }, onEvent: () => {} })).rejects.toThrow();
    expect(requests).toEqual([]);
  });
});

describe('decision 781: the launcher refuses codebases with glob characters (defence in depth)', () => {
  it('throws before anything starts, for the path and for a plain link whose real path has them', async () => {
    const project = await temp('ms-proj-');
    const holder = await temp('ms-glob-');
    await mkdir(join(holder, 'cb (x) [y]'));
    await symlink(join(holder, 'cb (x) [y]'), join(holder, 'alias'));
    for (const kind of ['brand-analysis', 'creative', 'console'] as const) {
      for (const cb of [join(holder, 'cb (x) [y]'), join(holder, 'alias'), '/tmp/a*b', '/tmp/a\\b']) {
        const { runner, requests } = recordingRunner();
        await expect(testLauncher(runner).start({ kind, jobId: 'j1', projectSlug: 'acme', projectDir: project, codebases: [cb], request: { prompt: 'x' }, onEvent: () => {} }), `${kind} ${cb}`).rejects.toThrow(/\( \) \[ \] \{ \}/);
        expect(requests).toEqual([]);
      }
    }
  });
});

describe('resolveBrandCodebase', () => {
  it('normalises the spelling and resolves the real path', async () => {
    const cb = await codebase(false);
    const project = await temp('ms-proj-');
    for (const spelling of [`${cb}/`, `${cb}/./`, `/${cb}`, `${dirname(cb)}/./${'acme-app'}//`]) {
      expect(await resolveBrandCodebase(spelling, [project])).toEqual({ path: cb, real: cb });
    }
    const links = await temp('ms-links-');
    await symlink(cb, join(links, 'alias'));
    expect(await resolveBrandCodebase(join(links, 'alias'), [project])).toEqual({ path: join(links, 'alias'), real: cb });
  });
  it('refuses unsafe, relative, root, home, missing and overlapping folders', async () => {
    const project = await temp('ms-proj-');
    const links = await temp('ms-links-');
    // The test home (test-support/isolate-user-data.ts): a throwaway folder, never the user's.
    await mkdir(homedir(), { recursive: true });
    await symlink(homedir(), join(links, 'home'));
    await symlink('/', join(links, 'root'));
    await mkdir(join(project, 'inner'));
    const cases: Array<[string, string]> = [
      ['/tmp/a\u0000b', 'unsafe-path'], ['/tmp/a\nb', 'unsafe-path'], ['dev/app', 'not-absolute'], ['/', 'disk-root'], ['//', 'disk-root'],
      ['~', 'home'], [`${homedir()}/`, 'home'], [join(links, 'home'), 'home'], [join(links, 'root'), 'disk-root'],
      [join(project, 'missing'), 'missing'], [join(project, 'inner'), 'overlap'], [dirname(project), 'overlap'],
    ];
    for (const [raw, problem] of cases) expect(await resolveBrandCodebase(raw, [project]), raw).toEqual({ problem });
  });
});

describe('resolveBrandCodebase: glob characters (decision 781)', () => {
  it('refuses a path or a real path with ( ) [ ] { } * ? or a backslash; a clean link to such a folder too', async () => {
    const project = await temp('ms-proj-');
    const holder = await temp('ms-glob-');
    const names = ['cb (x) [y]', 'cb (x)', 'cb [y]', 'cb {z}', 'star*', 'q?', 'back\\slash'];
    for (const n of names) {
      await mkdir(join(holder, n));
      expect(await resolveBrandCodebase(join(holder, n), [project]), n).toEqual({ problem: 'glob-chars' });
    }
    await symlink(join(holder, 'cb (x) [y]'), join(holder, 'alias'));
    expect(await resolveBrandCodebase(join(holder, 'alias'), [project])).toEqual({ problem: 'glob-chars' });
    // Missing or not: the spelling alone is refused.
    expect(await resolveBrandCodebase(join(holder, 'gone (old)'), [project])).toEqual({ problem: 'glob-chars' });
    // A link with a glob character to a clean folder: the spelling the rules carry has it, refused too.
    await mkdir(join(holder, 'clean'));
    await symlink(join(holder, 'clean'), join(holder, 'link [v2]'));
    expect(await resolveBrandCodebase(join(holder, 'link [v2]'), [project])).toEqual({ problem: 'glob-chars' });
    expect(await resolveBrandCodebase(join(holder, 'clean'), [project])).toEqual({ path: join(holder, 'clean'), real: join(holder, 'clean') });
  });
});

describe('resolveBrandCodebase: M2 (fix round 1)', () => {
  it('refuses folders nested in or around another codebase, the config folder, and private home folders', async () => {
    const project = await temp('ms-proj-');
    const cb = await codebase(false);
    await mkdir(join(cb, 'packages', 'web'), { recursive: true });
    expect(await resolveBrandCodebase(join(cb, 'packages', 'web'), [project], { others: [cb] })).toEqual({ problem: 'nested' });
    expect(await resolveBrandCodebase(dirname(cb), [project], { others: [cb] })).toEqual({ problem: 'nested' });
    const config = join(await temp('ms-holder-'), 'cfg');
    await mkdir(join(config, 'inner'), { recursive: true });
    expect(await resolveBrandCodebase(join(config, 'inner'), [project], { configDir: config })).toEqual({ problem: 'config' });
    expect(await resolveBrandCodebase(dirname(config), [project], { configDir: config })).toEqual({ problem: 'config' });
    // The test home (isolate-user-data.ts), never the user's.
    for (const d of ['.ssh', 'Library/Keychains', 'Library/Mail', '.config/gh', 'dev/app']) await mkdir(join(homedir(), d), { recursive: true });
    for (const d of ['.ssh', 'Library', 'Library/Mail', '.config', '.config/gh']) expect(await resolveBrandCodebase(join(homedir(), d), [project]), d).toEqual({ problem: 'sensitive' });
    expect(await resolveBrandCodebase(join(homedir(), 'dev', 'app'), [project])).toEqual({ path: join(homedir(), 'dev', 'app'), real: await realpath(join(homedir(), 'dev', 'app')) });
  });
});

describe('POST /brand/sources with a codebase', () => {
  let app: FastifyInstance;
  let base: string;
  const P = '/api/projects/acme';
  beforeEach(async () => {
    base = await temp('ms-brs-');
    vi.stubEnv('MOTION_STUDIO_CONFIG_DIR', join(base, 'config'));
    const { runner } = recordingRunner();
    app = await buildTestCore({ requireSandbox: false, workspace: join(base, 'ws'), downloads: testDownloads(join(base, 'downloads')), sandbox: async () => ({ available: false, reason: 'test' }), appConfig: new AppConfigStore(join(base, 'config')), configDir: join(base, 'config'), git: new Git(), doctor: async () => [], runner });
    await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
  });
  afterEach(async () => { await app.close(); vi.unstubAllEnvs(); });
  const add = (payload: unknown) => app.inject({ method: 'POST', url: `${P}/brand/sources`, payload: payload as Record<string, unknown> });

  it('adds a normalised folder with its note, and refuses duplicates (also by another spelling or a link)', async () => {
    const cb = await codebase(false);
    const ok = await add({ kind: 'codebase', path: `${cb}/./`, note: ' the iOS app ' });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ kind: 'codebase', path: cb, note: 'the iOS app', url: null, file: null });
    const links = await temp('ms-links-');
    await symlink(cb, join(links, 'alias'));
    for (const again of [cb, `${cb}/`, `/${cb}`, join(links, 'alias')]) {
      const r = await add({ kind: 'codebase', path: again });
      expect(r.statusCode, again).toBe(409);
      expect(r.json().code).toBe('codebase-duplicate');
    }
  });
  it('refuses a folder nested in or around another codebase source, and the config folder', async () => {
    const cb = await codebase(false);
    await mkdir(join(cb, 'src', 'inner'), { recursive: true });
    expect((await add({ kind: 'codebase', path: cb })).statusCode).toBe(201);
    for (const path of [join(cb, 'src', 'inner'), dirname(cb)]) {
      const r = await add({ kind: 'codebase', path });
      expect(r.statusCode, path).toBe(400);
      expect(r.json().code, path).toBe('codebase-nested');
    }
    await mkdir(join(base, 'config', 'x'), { recursive: true });
    const r = await add({ kind: 'codebase', path: join(base, 'config', 'x') });
    expect(r.json().code).toBe('codebase-config');
    await mkdir(join(homedir(), '.ssh'), { recursive: true });
    expect((await add({ kind: 'codebase', path: join(homedir(), '.ssh') })).json().code).toBe('codebase-sensitive');
  });
  it('decision 781: refuses a folder with glob characters and a plain-named link to one (codebase-glob-chars)', async () => {
    const holder = await temp('ms-glob-');
    await mkdir(join(holder, 'cb (x) [y]'));
    await symlink(join(holder, 'cb (x) [y]'), join(holder, 'alias'));
    for (const path of [join(holder, 'cb (x) [y]'), join(holder, 'alias')]) {
      const r = await add({ kind: 'codebase', path });
      expect(r.statusCode, path).toBe(400);
      expect(r.json().code, path).toBe('codebase-glob-chars');
      expect(r.json().error, path).toContain(path);
    }
    expect((await app.inject(`${P}/brand`)).json().sources).toEqual([]);
  });
  it('refuses a sixth codebase', async () => {
    const parent = await temp('ms-many-');
    for (let n = 1; n <= 6; n++) await mkdir(join(parent, `app${n}`));
    for (let n = 1; n <= 5; n++) expect((await add({ kind: 'codebase', path: join(parent, `app${n}`) })).statusCode).toBe(201);
    const r = await add({ kind: 'codebase', path: join(parent, 'app6') });
    expect(r.statusCode).toBe(400);
    expect(r.json().code).toBe('codebase-limit');
  });
  it('refuses invalid folders with a stable code', async () => {
    const cases: Array<[string, string]> = [
      ['dev/app', 'codebase-not-absolute'], ['/', 'codebase-disk-root'], ['~', 'codebase-home'], [join(base, 'nope'), 'codebase-missing'],
      [join(base, 'ws'), 'codebase-overlap'], [join(base, 'ws', 'acme'), 'codebase-overlap'], ['/tmp/a\u0007b', 'codebase-unsafe-path'],
    ];
    for (const [path, code] of cases) {
      const r = await add({ kind: 'codebase', path });
      expect(r.statusCode, path).toBe(400);
      expect(r.json().code, path).toBe(code);
    }
    expect((await add({ kind: 'codebase', path: '' })).statusCode).toBe(400);
  });
});
