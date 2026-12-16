import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { ruleGlob } from '../src/codebases.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { jobRootTag, type ServerMessage } from '@motion-studio/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { AppConfigStore } from '../src/app-config.ts';
import { execCommand } from '../src/exec.ts';
import { Git } from '../src/git.ts';
import { runDoctor } from '../src/doctor.ts';
import { buildTestCore, type TestCoreDeps } from './helpers/core-app.ts';
import { chatReplyInstruction, setLocale, t } from '../src/i18n.ts';
import { testDownloads } from './helpers/downloads.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
let app: FastifyInstance;
let base: string;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'ms-srv-'));
  app = await buildTestCore({ requireSandbox: false, downloads: testDownloads(join(base, 'downloads')), sandbox: async () => ({ available: false, reason: 'test' }),
    appConfig: new AppConfigStore(join(base, 'config')),
    git: new Git(),
    runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }),
    doctor: async () => [{ id: 'git', label: 'Git', ok: true, required: true, message: 'ok' }],
  });
});
afterEach(async () => { await app.close(); delete process.env.FAKE_CLAUDE_SCENARIO; delete process.env.FAKE_CLAUDE_ARGS_FILE; });

const buildWith = (opts: Partial<TestCoreDeps> = {}) => buildTestCore({ requireSandbox: false, downloads: testDownloads(join(base, 'downloads')), sandbox: async () => ({ available: false, reason: 'test' }),
  appConfig: new AppConfigStore(join(base, 'config')),
  git: new Git(),
  runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }),
  doctor: async () => [],
  ...opts,
});

/** The core restarted on the workspace `path` (created): the platform sets a core's folder, there is no route for it. */
const setWorkspace = async (path = join(base, 'Spazio di lavoro')) => {
  await app.close();
  app = await buildWith({ workspace: path });
};

describe('workspace', () => {
  it('starts unconfigured and returns 409 for projects', async () => {
    expect((await app.inject('/api/workspace')).json()).toEqual({ path: null, settings: null, error: null });
    const res = await app.inject('/api/projects');
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('workspace');
  });
  it('opens the workspace it is given and returns its settings, never its path', async () => {
    await setWorkspace();
    expect((await app.inject('/api/workspace')).json()).toMatchObject({ path: null, error: null, settings: { maxConcurrentJobs: 2 } });
  });
  it('reports a configured workspace folder that no longer exists without recreating it', async () => {
    const gone = join(base, 'sparito');
    await new AppConfigStore(join(base, 'config')).setWorkspacePath(gone);
    await app.close();
    app = await buildWith();
    const body = (await app.inject('/api/workspace')).json();
    expect(body).toMatchObject({ path: null, settings: null, error: { code: 'not-found' } });
    expect(body.error.message).toContain(gone);
    expect(await stat(gone).catch(() => null)).toBeNull();
    expect((await app.inject('/api/projects')).statusCode).toBe(409);
  });
  it('reports corrupt workspace settings as invalid and leaves the file untouched', async () => {
    await setWorkspace();
    const settingsFile = join(base, 'Spazio di lavoro', '.studio', 'settings.json');
    await writeFile(settingsFile, '{corrupt');
    await app.close();
    app = await buildWith();
    const body = (await app.inject('/api/workspace')).json();
    expect(body).toMatchObject({ path: null, settings: null, error: { code: 'invalid' } });
    expect(body.error.message).toContain('settings.json');
    expect(await readFile(settingsFile, 'utf8')).toBe('{corrupt');
  });
  it('validates settings updates', async () => {
    await setWorkspace();
    expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: { maxConcurrentJobs: 4 } })).json()).toMatchObject({ maxConcurrentJobs: 4 });
    expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: { maxConcurrentJobs: 0 } })).statusCode).toBe(400);
  });
});

describe('projects', () => {
  it('creates, lists and reads projects', async () => {
    await setWorkspace();
    const created = await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Lumen Caffè' } });
    expect(created.statusCode).toBe(201);
    expect(created.json().slug).toBe('lumen-caffe');
    expect((await app.inject('/api/projects')).json()).toHaveLength(1);
    expect((await app.inject('/api/projects/lumen-caffe')).json().project.name).toBe('Lumen Caffè');
    expect((await app.inject('/api/projects/nope')).statusCode).toBe(404);
  });
  it('returns 400 for an empty name', async () => {
    await setWorkspace();
    expect((await app.inject({ method: 'POST', url: '/api/projects', payload: { name: '' } })).statusCode).toBe(400);
  });
});

describe('doctor', () => {
  it('returns the checks', async () => {
    expect((await app.inject('/api/doctor')).json()[0]).toMatchObject({ id: 'git', ok: true });
  });
  it('includes the sandbox check from the server sandbox detection', async () => {
    const exec = async () => ({ code: 0, stdout: '1.0.0', stderr: '', notFound: false });
    let calls = 0;
    const other = await buildWith({
      doctor: (extra) => runDoctor({ exec, claudeCommand: ['claude'], sandbox: extra?.sandbox }),
      sandbox: async () => { calls++; return { available: false, reason: 'Mancano bubblewrap e socat' }; },
    });
    const checks = (await other.inject('/api/doctor')).json() as Array<{ id: string; ok: boolean; message: string }>;
    expect(checks.find((c) => c.id === 'sandbox')).toMatchObject({ ok: false, message: 'Mancano bubblewrap e socat' });
    expect(calls).toBe(1);
    await other.close();
  });
});

describe('agent capabilities (Phase 13, decision 804: on from the verified 2.1.301)', () => {
  it('GET /api/agent/capabilities: both on for 2.1.301 by default, each switched off by its setting', async () => {
    let versionCalls = 0;
    const other = await buildWith({ workspace: join(base, 'ws-caps'), claudeVersion: async () => { versionCalls++; return '2.1.301'; } });
    const caps = async () => (await other.inject('/api/agent/capabilities')).json() as { cliVersion: string | null; liveInput: boolean; interrupt: boolean; checkedAt: string };
    expect(await caps()).toMatchObject({ cliVersion: '2.1.301', liveInput: true, interrupt: true });
    expect(Number.isNaN(Date.parse((await caps()).checkedAt))).toBe(false);
    expect(await caps()).toMatchObject({ liveInput: true, interrupt: true });
    await other.inject({ method: 'PUT', url: '/api/settings', payload: { agentInterrupt: false } });
    expect(await caps()).toMatchObject({ liveInput: true, interrupt: false });
    await other.inject({ method: 'PUT', url: '/api/settings', payload: { agentLiveInput: false, agentInterrupt: true } });
    expect(await caps()).toMatchObject({ liveInput: false, interrupt: false });
    expect(versionCalls).toBe(1); // cached
    await other.close();
  });
  it('an older version is both off, even with the settings on', async () => {
    const other = await buildWith({ workspace: join(base, 'ws-caps-old'), claudeVersion: async () => '2.1.299' });
    expect((await other.inject('/api/agent/capabilities')).json()).toMatchObject({ cliVersion: '2.1.299', liveInput: false, interrupt: false });
    await other.close();
  });
  it('an unknown version (no probe, or claude missing) is both off, even with the settings on', async () => {
    const other = await buildWith({ workspace: join(base, 'ws-caps2'), claudeVersion: async () => null });
    await other.inject({ method: 'PUT', url: '/api/settings', payload: { agentLiveInput: true, agentInterrupt: true } });
    expect((await other.inject('/api/agent/capabilities')).json()).toMatchObject({ cliVersion: null, liveInput: false, interrupt: false });
    await other.close();
    const none = await buildWith();
    expect((await none.inject('/api/agent/capabilities')).json()).toMatchObject({ cliVersion: null, liveInput: false, interrupt: false });
    await none.close();
  });
  it('the doctor gets the workspace settings and reports the active path', async () => {
    const exec = async (cmd: string, args: string[]) => ({ code: 0, stdout: args[0] === '--version' ? '2.1.301 (Claude Code)' : '{}', stderr: '', notFound: false });
    const other = await buildWith({ workspace: join(base, 'ws-caps3'), doctor: (extra) => runDoctor({ exec, claudeCommand: ['claude'], agentOptIn: extra.agentOptIn }) });
    const rows = async () => ((await other.inject('/api/doctor')).json() as Array<{ id: string; message: string }>).filter((c) => c.id === 'live-messages' || c.id === 'interrupt').map((c) => c.message);
    expect(await rows()).toEqual(['attivi (verificati per questa versione di Claude Code)', 'attiva (verificata per questa versione di Claude Code)']);
    await other.inject({ method: 'PUT', url: '/api/settings', payload: { agentInterrupt: false } });
    expect(await rows()).toEqual(['attivi (verificati per questa versione di Claude Code)', 'ferma e riprendi (disattivata nelle impostazioni dell’area di lavoro)']);
    await other.close();
  });

});

describe('turns over WebSocket', () => {
  async function connect(): Promise<{ messages: ServerMessage[]; ws: WebSocket }> {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const ws = new WebSocket(`${address.replace('http', 'ws')}/api/events`);
    const messages: ServerMessage[] = [];
    ws.on('message', (d) => messages.push(JSON.parse(String(d))));
    await new Promise((r) => ws.once('open', r));
    return { messages, ws };
  }
  const waitFor = async (cond: () => boolean, ms = 5000) => {
    const start = Date.now();
    while (!cond()) {
      if (Date.now() - start > ms) throw new Error('timeout');
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  it('runs a turn and streams job + agent events', async () => {
    await setWorkspace();
    await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
    const { messages, ws } = await connect();
    const res = await app.inject({ method: 'POST', url: '/api/projects/acme/turns', payload: { prompt: 'ciao' } });
    expect(res.statusCode).toBe(202);
    const jobId = res.json().id;
    await waitFor(() => messages.some((m) => m.type === 'job' && m.job.id === jobId && m.job.state === 'succeeded'));
    expect(messages[0]).toMatchObject({ type: 'snapshot' });
    const agentKinds = messages.filter((m) => m.type === 'agent' && m.jobId === jobId).map((m) => (m as any).event.kind);
    // The final usage is re-emitted by the launcher, with per-run values, once the run is over.
    expect(agentKinds).toEqual(['session', 'text', 'result', 'usage']);
    ws.close();
  });
  it('asks the console agent to reply in the language set when the turn was sent', async () => {
    const promptFile = join(base, 'prompts.jsonl');
    process.env.FAKE_CLAUDE_PROMPT_FILE = promptFile;
    await setWorkspace();
    await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
    const { messages, ws } = await connect();
    setLocale('en');
    try {
      const id = (await app.inject({ method: 'POST', url: '/api/projects/acme/turns', payload: { prompt: 'ciao' } })).json().id;
      setLocale('it');
      await waitFor(() => messages.some((m) => m.type === 'job' && m.job.id === id && m.job.state === 'succeeded'));
      const { prompt } = JSON.parse((await readFile(promptFile, 'utf8')).trim().split('\n')[0]!) as { prompt: string };
      expect(prompt).toBe(`ciao\n\n${chatReplyInstruction('en')}`);
    } finally { setLocale('it'); delete process.env.FAKE_CLAUDE_PROMPT_FILE; ws.close(); }
  });
  it('broadcasts a project message when the project is updated', async () => {
    await setWorkspace();
    await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
    const { messages, ws } = await connect();
    expect((await app.inject({ method: 'PUT', url: '/api/projects/acme', payload: { name: 'Acme 2' } })).statusCode).toBe(200);
    await waitFor(() => messages.some((m) => m.type === 'project' && m.project === 'acme'));
    ws.close();
  });
  it('archives and unarchives a project, commits, and treats a repeat as a no-op', async () => {
    await setWorkspace();
    await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
    const dir = join(base, 'Spazio di lavoro', 'acme');
    const last = async () => (await execCommand('git', ['log', '-1', '--format=%s'], { cwd: dir })).stdout.trim();
    const { messages, ws } = await connect();
    const res = await app.inject({ method: 'POST', url: '/api/projects/acme/archive' });
    expect(res.statusCode).toBe(200);
    expect(res.json().project.archivedAt).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(res.json().project.archivedAt))).toBe(false);
    expect((await app.inject('/api/projects/acme')).json().project.archivedAt).toBe(res.json().project.archivedAt);
    expect(await last()).toBe(t().jobs.projectArchivedCommit({ name: 'Acme' }));
    await waitFor(() => messages.some((m) => m.type === 'project' && m.project === 'acme'));
    expect((await app.inject('/api/projects')).json()[0].project.archivedAt).toBeDefined();
    const count = async () => (await execCommand('git', ['rev-list', '--count', 'HEAD'], { cwd: dir })).stdout.trim();
    const before = await count();
    const again = await app.inject({ method: 'POST', url: '/api/projects/acme/archive' });
    expect(again.statusCode).toBe(200);
    expect(again.json().project.archivedAt).toBe(res.json().project.archivedAt);
    expect(await count()).toBe(before);
    const un = await app.inject({ method: 'POST', url: '/api/projects/acme/unarchive' });
    expect(un.statusCode).toBe(200);
    expect(un.json().project.archivedAt).toBeUndefined();
    expect(await last()).toBe(t().jobs.projectUnarchivedCommit({ name: 'Acme' }));
    ws.close();
  });
  it('passes the existing linked codebases read-only to the console, ignoring missing and overlapping ones', async () => {
    process.env.FAKE_CLAUDE_ARGS_FILE = join(base, 'args.json');
    await setWorkspace();
    await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
    const codebase = await mkdtemp(join(tmpdir(), 'ms-cb-'));
    const projectJson = join(base, 'Spazio di lavoro', 'acme', 'project.json');
    const project = JSON.parse(await readFile(projectJson, 'utf8'));
    await writeFile(projectJson, JSON.stringify({ ...project, linkedCodebases: [{ path: base }, { path: codebase }, { path: join(base, 'manca') }] }));
    const { messages, ws } = await connect();
    const id = (await app.inject({ method: 'POST', url: '/api/projects/acme/turns', payload: { prompt: 'x' } })).json().id;
    await waitFor(() => messages.some((m) => m.type === 'job' && m.job.id === id && m.job.state === 'succeeded'));
    const args = JSON.parse(await readFile(join(base, 'args.json'), 'utf8')).args as string[];
    expect(args.filter((a, i) => args[i - 1] === '--add-dir')).toEqual([codebase]);
    expect(args).toContain(`Edit(/${codebase}/**)`);
    // The console has no default tools: its allow list is only the project's own Edit rule (granted by rule, env scrub).
    const at = args.indexOf('--allowedTools');
    expect(at).toBeGreaterThan(-1);
    const next = args.findIndex((a, k) => k > at && a.startsWith('--'));
    const allowed = args.slice(at + 1, next === -1 ? args.length : next);
    // Exactly the project's two spellings (tmpdir is a link on macOS: /var → /private/var).
    const projectDir = join(base, 'Spazio di lavoro', 'acme');
    expect(allowed).toEqual([...new Set([projectDir, await realpath(projectDir)])].map((d) => `Edit(/${ruleGlob(d)}/**)`));
    // Decision 792: the overlapping stored folder is left out with a progress line that names it.
    const skipped = messages.flatMap((m) => (m.type === 'agent' && m.jobId === id && m.event.kind === 'progress' ? [m.event.text] : []));
    expect(skipped).toContain(t().jobs.codebaseIgnored({ path: base, reason: t().errors.codebaseOverlap }));
    expect(args).toContain(`Edit(/${join(base, 'Spazio di lavoro', 'acme', '.studio')}/**)`);
    ws.close();
  });
  it('decision 781: leaves out a stored console codebase with glob characters, said as a progress line', async () => {
    process.env.FAKE_CLAUDE_ARGS_FILE = join(base, 'args.json');
    await setWorkspace();
    await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
    const holder = await mkdtemp(join(tmpdir(), 'ms-cb-'));
    const bad = join(holder, 'cb (x) [y]');
    await mkdir(bad);
    const plain = join(holder, 'plain');
    await mkdir(plain);
    const projectJson = join(base, 'Spazio di lavoro', 'acme', 'project.json');
    const project = JSON.parse(await readFile(projectJson, 'utf8'));
    await writeFile(projectJson, JSON.stringify({ ...project, linkedCodebases: [{ path: bad }, { path: plain }] }));
    const { messages, ws } = await connect();
    const id = (await app.inject({ method: 'POST', url: '/api/projects/acme/turns', payload: { prompt: 'x' } })).json().id;
    await waitFor(() => messages.some((m) => m.type === 'job' && m.job.id === id && m.job.state === 'succeeded'));
    const args = JSON.parse(await readFile(join(base, 'args.json'), 'utf8')).args as string[];
    expect(args.filter((a, i) => args[i - 1] === '--add-dir')).toEqual([plain]);
    expect(args.join('\n')).not.toContain('(x)');
    const lines = messages.flatMap((m) => (m.type === 'agent' && m.jobId === id && m.event.kind === 'progress' ? [m.event.text] : []));
    expect(lines).toEqual([expect.stringContaining(bad)]);
    ws.close();
    await rm(holder, { recursive: true, force: true });
  });
  it('rejects a second concurrent turn on the same project, and cancels a hanging one', async () => {
    process.env.FAKE_CLAUDE_SCENARIO = 'hang';
    await setWorkspace();
    await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
    const { messages, ws } = await connect();
    const first = await app.inject({ method: 'POST', url: '/api/projects/acme/turns', payload: { prompt: 'a' } });
    const second = await app.inject({ method: 'POST', url: '/api/projects/acme/turns', payload: { prompt: 'b' } });
    expect(second.statusCode).toBe(409);
    const id = first.json().id;
    await waitFor(() => messages.some((m) => m.type === 'agent' && m.jobId === id));
    expect((await app.inject({ method: 'POST', url: `/api/jobs/${id}/cancel` })).json()).toEqual({ cancelled: true });
    await waitFor(() => messages.some((m) => m.type === 'job' && m.job.id === id && m.job.state === 'cancelled'));
    ws.close();
  });
  it('cancels running jobs when the server closes', async () => {
    process.env.FAKE_CLAUDE_SCENARIO = 'hang';
    await setWorkspace();
    await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
    const { messages } = await connect();
    const id = (await app.inject({ method: 'POST', url: '/api/projects/acme/turns', payload: { prompt: 'a' } })).json().id;
    await waitFor(() => messages.some((m) => m.type === 'agent' && m.jobId === id));
    const start = Date.now();
    await app.close();
    expect(Date.now() - start).toBeLessThan(3000);
    await waitFor(() => messages.some((m) => m.type === 'job' && m.job.id === id && m.job.state === 'cancelled'));
  });
  it('marks the job failed with a readable error when claude crashes', async () => {
    process.env.FAKE_CLAUDE_SCENARIO = 'crash';
    await setWorkspace();
    await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
    const { messages, ws } = await connect();
    const id = (await app.inject({ method: 'POST', url: '/api/projects/acme/turns', payload: { prompt: 'a' } })).json().id;
    await waitFor(() => messages.some((m) => m.type === 'job' && m.job.id === id && m.job.state === 'failed'));
    const failed = messages.find((m) => m.type === 'job' && m.job.id === id && m.job.state === 'failed');
    expect(failed && failed.type === 'job' && failed.job.error).toContain('boom');
    ws.close();
  });
  it('exposes the job key on the project and the session id on the job', async () => {
    await setWorkspace();
    await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
    const { messages, ws } = await connect();
    const { jobKey } = (await app.inject('/api/projects/acme')).json();
    // Ruling R-T4a: the key names the workspace by a tag, never by its folder.
    expect(jobKey).toBe(`project:${jobRootTag(join(base, 'Spazio di lavoro'))}:acme`);
    expect(jobKey).not.toContain(base);
    const job = (await app.inject({ method: 'POST', url: '/api/projects/acme/turns', payload: { prompt: 'x' } })).json();
    expect(job.key).toBe(jobKey);
    await waitFor(() => messages.some((m) => m.type === 'job' && m.job.id === job.id && m.job.state === 'succeeded'));
    expect(messages.some((m) => m.type === 'job' && m.job.id === job.id && m.job.state === 'running' && m.job.sessionId === 'fake-session-1')).toBe(true);
    expect((await app.inject('/api/jobs')).json()[0]).toMatchObject({ id: job.id, sessionId: 'fake-session-1' });
    ws.close();
  });
  it('validates resumeSessionId', async () => {
    await setWorkspace();
    await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
    for (const resumeSessionId of ['--model', 'a b', 'x'.repeat(129), 42]) {
      const res = await app.inject({ method: 'POST', url: '/api/projects/acme/turns', payload: { prompt: 'x', resumeSessionId } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain('sessione');
    }
    const ok = await app.inject({ method: 'POST', url: '/api/projects/acme/turns', payload: { prompt: 'x', resumeSessionId: '0b9c-AF12' } });
    expect(ok.statusCode).toBe(202);
  });
  it('rejects an empty prompt with 400', async () => {
    await setWorkspace();
    await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
    expect((await app.inject({ method: 'POST', url: '/api/projects/acme/turns', payload: { prompt: '  ' } })).statusCode).toBe(400);
  });
});

describe('client errors', () => {
  it('replies 404 with an error body for unknown API routes and pages', async () => {
    const res = await app.inject('/api/nope');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'Non trovato' });
    expect((await app.inject('/qualcosa')).statusCode).toBe(404);
  });
  it('the health check answers ok, without the process id', async () => {
    expect((await app.inject('/api/health')).json()).toEqual({ ok: true });
  });
  it('returns 400 for a malformed JSON body', async () => {
    await setWorkspace();
    const res = await app.inject({ method: 'PUT', url: '/api/settings', headers: { 'content-type': 'application/json' }, payload: '{bad' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBeTruthy();
  });
});
