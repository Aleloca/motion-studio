/**
 * `pnpm claude:probe`: runs the installed `claude` CLI against the `CLAUDE_TEST_OAUTH_TOKEN` of the repository's `.env`
 * and prints six answers the server's Claude Code integration depends on (auth status, where a session file lives, moving
 * a session to another config folder, token scrubbing, setting sources, rate-limit events). The token goes only into the
 * child's environment as CLAUDE_CODE_OAUTH_TOKEN; every printed line is redacted. Uses temp folders, deleted at the end.
 * Exit 0: done; 2: no token.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync, copyFileSync, rmSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENV_FILE = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
const TOKEN = process.env.CLAUDE_TEST_OAUTH_TOKEN;
if (!TOKEN) {
  console.error('claude:probe: no CLAUDE_TEST_OAUTH_TOKEN in .env: nothing to check');
  process.exit(2);
}
const BAD_TOKEN = 'sk-ant-oat01-' + 'x'.repeat(40);

const redact = (s: string): string => s.split(TOKEN).join('<token>');
const say = (s: string) => console.log(redact(s));

const ENV_ALLOW = new Set(['PATH', 'HOME', 'LANG', 'TMPDIR', 'TERM', 'USER', 'SHELL']);

function childEnv(configDir: string, token: string | null, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (ENV_ALLOW.has(k) || k.startsWith('LC_')) env[k] = v;
  }
  env.CLAUDE_CONFIG_DIR = configDir;
  if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token;
  return { ...env, ...extra };
}

function run(args: string[], opts: { env: NodeJS.ProcessEnv; cwd: string; timeout?: number }) {
  const r = spawnSync('claude', args, { env: opts.env, cwd: opts.cwd, encoding: 'utf8', timeout: opts.timeout ?? 180_000 });
  return { code: r.status, stdout: redact(r.stdout ?? ''), stderr: redact(r.stderr ?? '') };
}

type Ev = Record<string, any>;
function events(stdout: string): Ev[] {
  const out: Ev[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* ignore non-JSON */ }
  }
  return out;
}
const resultOf = (evs: Ev[]) => evs.find((e) => e.type === 'result');
const rateEvents = (evs: Ev[]) => evs.filter((e) => e.type === 'rate_limit_event').map((e) => e.rate_limit_info);

function turn(prompt: string, o: { env: NodeJS.ProcessEnv; cwd: string; extra?: string[] }) {
  const r = run(['-p', prompt, '--output-format', 'stream-json', '--verbose', '--model', 'haiku', '--max-turns', '4', ...(o.extra ?? [])], o);
  const evs = events(r.stdout);
  return { ...r, evs, result: resultOf(evs), rate: rateEvents(evs) };
}
function toolResults(evs: Ev[]): string[] {
  const out: string[] = [];
  for (const e of evs) {
    if (e.type !== 'user' || !Array.isArray(e.message?.content)) continue;
    for (const c of e.message.content) {
      if (c.type === 'tool_result') out.push(typeof c.content === 'string' ? c.content : JSON.stringify(c.content));
    }
  }
  return out;
}
const brief = (r: { code: number | null; stdout: string; stderr: string }) =>
  `exit=${r.code} stdout=${JSON.stringify(r.stdout.trim().slice(0, 400))} stderr=${JSON.stringify(r.stderr.trim().slice(0, 400))}`;

function findJsonl(root: string): string[] {
  const found: string[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const n of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, n.name);
      if (n.isDirectory()) walk(p);
      else if (n.name.endsWith('.jsonl')) found.push(p);
    }
  };
  walk(root);
  return found;
}

const base = mkdtempSync(join(tmpdir(), 'ms-claude-probe-'));
const allRate: unknown[] = [];
try {
  const proj = join(base, 'proj.with_odd name');
  mkdirSync(proj, { recursive: true });
  const cfgA = join(base, 'cfgA');
  const cfgB = join(base, 'cfgB');
  const cfgBadAuth = join(base, 'cfgBadAuth');
  mkdirSync(cfgA); mkdirSync(cfgB); mkdirSync(cfgBadAuth);
  say(`claude version: ${run(['--version'], { env: childEnv(cfgA, null), cwd: proj }).stdout.trim()}`);

  say('\n== Q1 authentication ==');
  say(`good token: ${brief(run(['auth', 'status'], { env: childEnv(cfgA, TOKEN), cwd: proj }))}`);
  say(`bad token: ${brief(run(['auth', 'status'], { env: childEnv(cfgBadAuth, BAD_TOKEN), cwd: proj }))}`);
  say(`no token: ${brief(run(['auth', 'status'], { env: childEnv(join(base, 'cfgNone'), null), cwd: proj }))}`);
  const badTurn = turn('reply ok', { env: childEnv(join(base, 'cfgBad'), BAD_TOKEN), cwd: proj });
  allRate.push(...badTurn.rate);
  say(`bad token turn: exit=${badTurn.code} result=${JSON.stringify(badTurn.result ?? null).slice(0, 500)} stderr=${JSON.stringify(badTurn.stderr.slice(0, 300))}`);

  say('\n== Q2 session file ==');
  const t1 = turn('Remember the word PINEAPPLE. Reply ok.', { env: childEnv(cfgA, TOKEN), cwd: proj });
  const sid = t1.result?.session_id as string | undefined;
  say(`turn: exit=${t1.code} is_error=${t1.result?.is_error} result=${JSON.stringify(t1.result?.result)} session=${sid}`);
  allRate.push(...t1.rate);
  const files = findJsonl(cfgA).map((f) => f.slice(cfgA.length));
  say(`session files under config dir: ${JSON.stringify(files)}`);
  say(`project path used: ${JSON.stringify(proj.slice(base.length))} (base is ${tmpdir()}/ms-claude-probe-*)`);

  say('\n== Q3 move session ==');
  const src = findJsonl(cfgA).find((f) => sid && f.endsWith(`${sid}.jsonl`));
  if (src && sid) {
    const rel = src.slice(cfgA.length + 1);
    mkdirSync(join(cfgB, rel, '..'), { recursive: true });
    copyFileSync(src, join(cfgB, rel));
    const t2 = turn('what word did I ask you to remember before? One word.', { env: childEnv(cfgB, TOKEN), cwd: proj, extra: ['--resume', sid] });
    allRate.push(...t2.rate);
    say(`resume: exit=${t2.code} is_error=${t2.result?.is_error} session=${t2.result?.session_id} same=${t2.result?.session_id === sid} result=${JSON.stringify(t2.result?.result)} stderr=${JSON.stringify(t2.stderr.slice(0, 300))}`);
    const t3 = turn('what word did I ask you to remember? One word.', { env: childEnv(join(base, 'cfgC'), TOKEN), cwd: proj, extra: ['--resume', sid] });
    allRate.push(...t3.rate);
    say(`resume without the copied file: exit=${t3.code} is_error=${t3.result?.is_error} result=${JSON.stringify(t3.result?.result)} stderr=${JSON.stringify(t3.stderr.slice(0, 300))}`);
  } else say('no session file found: skipped');

  say('\n== Q4 scrub ==');
  const prompt = 'Use the Bash tool to run exactly: env | grep -c CLAUDE_CODE_OAUTH_TOKEN   Then reply with only the number it printed.';
  const sandbox = ['--settings', '{"sandbox":{"enabled":true,"failIfUnavailable":true}}'];
  for (const [label, scrub, extra] of [
    ['scrub=1, no sandbox', '1', []], ['scrub unset, no sandbox', null, []],
    ['scrub=1, sandbox', '1', sandbox], ['scrub unset, sandbox', null, sandbox],
  ] as const) {
    const env = childEnv(join(base, 'cfgS'), TOKEN, scrub ? { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: scrub } : {});
    const t = turn(prompt, { env, cwd: proj, extra: ['--allowedTools', 'Bash(env:*)', ...extra] });
    allRate.push(...t.rate);
    const outs = toolResults(t.evs).map((s) => s.trim().slice(0, 80));
    say(`${label}: exit=${t.code} is_error=${t.result?.is_error} bash_outputs=${JSON.stringify(outs)} final=${JSON.stringify(t.result?.result)} stderr=${JSON.stringify(t.stderr.slice(0, 200))}`);
  }

  say('\n== Q5 setting sources ==');
  const sub = join(proj, 'sub');
  mkdirSync(join(sub, '.claude'), { recursive: true });
  const marker = join(base, 'hook-ran.txt');
  writeFileSync(join(sub, '.claude', 'settings.json'), JSON.stringify({
    hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `echo ran >> '${marker}'` }] }] },
  }));
  for (const [label, extra] of [['default sources', []], ['--setting-sources user', ['--setting-sources', 'user']]] as const) {
    rmSync(marker, { force: true });
    const t = turn('reply ok', { env: childEnv(join(base, 'cfgH'), TOKEN), cwd: sub, extra: [...extra] });
    allRate.push(...t.rate);
    say(`${label}: exit=${t.code} is_error=${t.result?.is_error} hook_ran=${existsSync(marker)}`);
  }

  say('\n== Q6 rate-limit events ==');
  const uniq = [...new Set(allRate.map((r) => JSON.stringify(r)))];
  say(`observed ${allRate.length} event(s); distinct shapes: ${uniq.join(' | ') || 'none'}`);
} finally {
  rmSync(base, { recursive: true, force: true });
  say(`\ncleanup: temp folder removed = ${!existsSync(base)}`);
}
