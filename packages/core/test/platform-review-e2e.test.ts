// @vitest-environment node
/**
 * Server phase 5, Task 7: the live check of the client review links, with a real `claude`, a real Claude account and a
 * real render (system Chrome and FFmpeg).
 * OPT-IN: it runs only with `MS_LIVE=1`, a token in `CLAUDE_TEST_OAUTH_TOKEN` (read from the repository's `.env` when
 * `MS_LIVE=1`, like `pnpm s3:smoke`; never printed) and a working render environment (the same guard as the render tests:
 * without Chrome or FFmpeg it is skipped with a warning). In the normal suite (`pnpm test`) it is skipped.
 *
 *   MS_LIVE=1 pnpm vitest run packages/core/test/platform-review-e2e.test.ts
 *
 * Through HTTP only, like the UI and the client page: the platform on a temp `dataDir` with `MemoryObjectStore`, a server
 * admin, one workspace, the account added through `POST /api/admin/claude-accounts` and assigned to it (accounts are never
 * configured from the environment: the token is this test's only). Then:
 *   1. a one-format creative whose v1 is a composition written here (black background, a white square), rendered;
 *   2. its review link (Italian) and round 1, published through the team route;
 *   3. the client, on the public API, writes two notes (one on a time and a point) and sends «Chiedi modifiche»;
 *   4. one `creative` turn asks the agent to read the notes, change the background, publish for the client and answer every
 *      note; the publish card is approved through the approvals route as the turn's starter. `share_with_client` with no
 *      version publishes when the turn ends (decision 2135), so the test waits for the turn, then for the `review-publish`
 *      job, before reading round 2.
 * No assertion prints the token or the link's token: occurrences are counted, never shown.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentEvent, ApprovalRequest, JobSummary, ManifestV2, ReviewLinkView, ReviewPublicState, ServerMessage } from '@motion-studio/shared';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readCompositionFolder } from '../src/compositions/composition-files.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { openPlatformDb } from '../src/platform/db.ts';
import { startPlatformServer } from '../src/platform/main.ts';
import { renderTools } from './helpers/render-env.ts';
import { MemoryObjectStore } from './helpers/memory-object-store.ts';

const LIVE = process.env.MS_LIVE === '1';
const ENV_FILE = fileURLToPath(new URL('../../../.env', import.meta.url));
if (LIVE && existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
const TOKEN = LIVE ? process.env.CLAUDE_TEST_OAUTH_TOKEN?.trim() || undefined : undefined;
// The token leaves this process's environment at once: nothing the server starts may find it under this name either.
delete process.env.CLAUDE_TEST_OAUTH_TOKEN;
// Like the phase 4 live check: an opt-in run without a token is a mistake, not a skip.
if (LIVE && !TOKEN) {
  throw new Error('MS_LIVE=1 but no CLAUDE_TEST_OAUTH_TOKEN (in .env or the environment): the live check cannot run. Put a token from `claude setup-token` in .env.');
}
// Ruling P5: the same render guard as the render tests (a warning names what is missing; MS_REQUIRE_CHROME=1 fails instead).
const tools = LIVE ? await renderTools('review links live check') : { ok: false };

const PW = 'correct horse battery';
const ADMIN = 'boss@example.test';
const FORMAT = 'instagram-post-1x1';
const SIZE = 1080;
const DURATION = 3;
const TURN_TIMEOUT_MS = 12 * 60_000;
const JOB_TIMEOUT_MS = 6 * 60_000;
const CLIENT_KEY = 'live-client-key-0123456789abcdef';
const CLIENT = 'Giulia Bianchi';
const PROMPT = 'Leggi le note del cliente, cambia il colore di sfondo come chiesto, pubblica per il cliente e rispondi a ogni nota.';
/** A few very common Italian words: the changelog must hold at least one (it is written in the link's language). */
const ITALIAN = /(^|[^\p{L}])(il|lo|la|le|gli|di|del|della|dello|è|ora|sfondo|colore|blu|cambiato|modificato|aggiornato|nuovo|nuova|versione|abbiamo|come|richiesto|per|con|che)(?=$|[^\p{L}])/iu;

/** How many times `needle` occurs in `hay` (counted, never shown). */
const count = (hay: string, needle: string) => (needle ? hay.split(needle).length - 1 : 0);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** v1's composition: a black background and a white square (the client asks for another background). */
const composition = () => ({
  $schema: 'motion-studio/composition@1', width: SIZE, height: SIZE, fps: 30, duration: DURATION, background: '#000000', fonts: [],
  scenes: [{ id: 's', start: 0, duration: DURATION }],
  tracks: [{ id: 'fg', kind: 'visual', clips: [{ id: 'square', type: 'shape', start: 0, duration: DURATION, props: { x: 390, y: 390, width: 300, height: 300, fill: '#ffffff' } }] }],
});

const state = {
  dataDir: '',
  close: async () => {},
  logs: [] as string[],
  messages: [] as ServerMessage[],
  approvals: [] as ApprovalRequest[],
  answered: [] as Array<{ id: string; status: number }>,
  ws: '',
  slug: '',
  linkToken: '',
  turn: null as JobSummary | null,
  publish: null as JobSummary | null,
  link: null as ReviewLinkView | null,
  round1Notes: [] as string[],
  conversation: '',
  configDirBefore: undefined as string | undefined,
};

describe.skipIf(!TOKEN || !tools.ok)('live: client review links with the server agent', () => {
  beforeAll(async () => {
    // The real path (macOS's temp folder is behind the /var → /private/var link): the agent's rules name the project as
    // Claude Code sees it, as on the Linux server, whose data folder is a real path.
    state.dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'ms-review-live-')));
    const s = await startPlatformServer({
      dataDir: state.dataDir, secretKey: randomBytes(32).toString('hex'), port: 0, host: '127.0.0.1', insecureCookies: true, adminEmail: ADMIN,
      systemLocales: ['it'], log: (line) => state.logs.push(line), objectStore: new MemoryObjectStore(),
    });
    state.close = s.close;
    // The server moved this process's TMPDIR into `<dataDir>/tmp`; the test isolation's MOTION_STUDIO_CONFIG_DIR must stay
    // inside the temp folder (`defaultConfigDir()` throws under vitest otherwise, and every approval card the agent asks
    // for, which names it through the "Always" rule, would answer 500 instead of reaching the starter).
    state.configDirBefore = process.env.MOTION_STUDIO_CONFIG_DIR;
    process.env.MOTION_STUDIO_CONFIG_DIR = join(tmpdir(), 'test-config');
    const send = async <T = unknown>(path: string, method: string, cookie: string | null, body?: unknown, o: { okOnly?: boolean; headers?: Record<string, string> } = {}) => {
      const res = await fetch(`${s.url}${path}`, {
        method, body: body === undefined ? undefined : JSON.stringify(body),
        headers: { origin: s.url, ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...o.headers },
      });
      const text = await res.text();
      // An error never echoes the link token (a path segment of the public routes): it is masked anyway.
      const safe = state.linkToken ? text.split(state.linkToken).join('[link]') : text;
      if ((o.okOnly ?? true) && res.status >= 300) throw new Error(`${method} ${path.split(state.linkToken || '\0').join('[link]')}: ${res.status} ${safe}`);
      return { res, status: res.status, json: (text ? JSON.parse(text) : null) as T };
    };

    // The first server admin, through the invite printed at start.
    const invite = state.logs.map((l) => /First admin invite: \S+\/invite\/(\S+)/.exec(l)).find(Boolean);
    if (!invite) throw new Error(`no admin invite was printed: ${state.logs.join(' | ')}`);
    const accepted = await send(`/api/auth/invite/${invite[1]}`, 'POST', null, { name: 'Anna Rossi', password: PW });
    const cookie = String(accepted.res.headers.get('set-cookie')).split(';')[0]!;

    // The account, as the Amministrazione screen adds it (the server verifies the token with one real turn).
    const added = await send<{ id?: string; code?: string }>(
      '/api/admin/claude-accounts', 'POST', cookie, { label: 'Live check', kind: 'oauth-token', secret: TOKEN }, { okOnly: false },
    );
    if (added.status !== 200) {
      const said = JSON.stringify(added.json).split(TOKEN!).join('[token]');
      throw new Error(`live check stopped: POST /api/admin/claude-accounts answered ${added.status} ${added.json?.code ?? ''} (${said}). `
        + 'Make a new token with `claude setup-token`, put it in .env, run again.');
    }
    state.ws = (await send<{ id: string }>('/api/admin/workspaces', 'POST', cookie, { name: 'Live review' })).json.id;
    await send(`/api/admin/workspaces/${state.ws}/claude-accounts`, 'PUT', cookie, { accountIds: [added.json.id!] });
    const w = `/api/w/${state.ws}`;
    await send(`${w}/projects`, 'POST', cookie, { name: 'Acme' });

    // 1. A one-format creative; its v1 is a composition written here (as the render tests do), then rendered.
    const created = await send<{ slug: string }>(`${w}/projects/acme/creatives`, 'POST', cookie, {
      title: 'Promo primavera', generate: false,
      brief: { goal: 'Lancio della collezione di primavera', message: '', formats: [FORMAT], durationSec: DURATION, assets: [], notes: '' },
    });
    state.slug = created.json.slug;
    const store = new CreativeStore(join(state.dataDir, 'workspaces', state.ws, 'projects', 'acme'));
    const vdir = store.outputsDir(state.slug, 1);
    const cdir = join(vdir, 'compositions', FORMAT);
    mkdirSync(cdir, { recursive: true });
    writeFileSync(join(cdir, 'composition.json'), JSON.stringify(composition()));
    const hash = (await readCompositionFolder(cdir)).hash;
    const compositions = [{ format: FORMAT, dir: `compositions/${FORMAT}`, hash, problems: [] }];
    writeFileSync(join(vdir, 'manifest.json'), JSON.stringify({ schemaVersion: 2, compositions, renders: [] } satisfies ManifestV2));
    await store.appendVersion(state.slug, {
      n: 1, commit: null, sessionId: null, status: 'complete', createdAt: new Date().toISOString(), request: 'v1',
      outputs: [], problems: [], tools: [], renderCommand: null, basedOn: null, compositions,
    });
    const c = `${w}/projects/acme/creatives/${state.slug}`;

    const jobs = async () => (await send<JobSummary[]>(`${w}/jobs`, 'GET', cookie)).json;
    const settled = (j: JobSummary | undefined) => !!j && ['succeeded', 'failed', 'cancelled'].includes(j.state);
    const waitJob = async (id: string, ms: number): Promise<JobSummary> => {
      const deadline = Date.now() + ms;
      for (;;) {
        const j = (await jobs()).find((x) => x.id === id);
        if (settled(j)) return j!;
        if (Date.now() > deadline) throw new Error(`job ${id} did not end in ${ms / 60_000} minutes`);
        await sleep(2000);
      }
    };
    const rendered = await waitJob((await send<JobSummary>(`${c}/versions/1/render`, 'POST', cookie, { formats: [FORMAT] })).json.id, JOB_TIMEOUT_MS);
    if (rendered.state !== 'succeeded') throw new Error(`v1 render: ${rendered.state} ${rendered.error ?? ''}`);

    // 2. The review link (Italian) and round 1, published through the team route.
    const review = `${w}/review/acme/${state.slug}`;
    const link = (await send<ReviewLinkView>(`${review}/link`, 'POST', cookie, { locale: 'it' })).json;
    state.linkToken = /\/r\/([A-Za-z0-9_-]{43})$/.exec(link.url)![1]!;
    const pub = await send<JobSummary>(`${c}/review/publish`, 'POST', cookie, { version: 1, formats: [FORMAT], changelog: 'Prima versione.' });
    const pubDone = await waitJob(pub.json.id, JOB_TIMEOUT_MS);
    if (pubDone.state !== 'succeeded') throw new Error(`round 1 publish: ${pubDone.state} ${pubDone.error ?? ''}`);

    // 3. The client, on the public API (the page's client key, no session): two notes, then «Chiedi modifiche».
    const pubApi = `/api/review/${state.linkToken}`;
    const client = { headers: { 'x-review-client': CLIENT_KEY } };
    const seen = (await send<ReviewPublicState>(pubApi, 'GET', null, undefined, client)).json;
    const round1 = seen.round;
    if (!round1 || round1.number !== 1 || round1.files.length !== 1) throw new Error(`the client sees no round 1: ${JSON.stringify(round1?.files)}`);
    // The signed media answers (a positive control of what the client watches).
    const media = await fetch(`${s.url}${round1.files[0]!.url}`, { headers: { range: 'bytes=0-15' } });
    if (media.status !== 206) throw new Error(`round 1 media: ${media.status}`);
    await media.arrayBuffer();
    const file = round1.files[0]!.key;
    for (const note of [
      { t: 1.5, x: 0.5, y: 0.25, text: 'Qui lo sfondo nero è troppo scuro: lo vorremmo blu.' },
      { t: null, x: null, y: null, text: 'Per il resto il video ci piace.' },
    ]) {
      const n = await send<{ id: string }>(`${pubApi}/notes`, 'POST', null, { round: round1.id, file, ...note, author: CLIENT }, client);
      state.round1Notes.push(n.json.id);
    }
    await send(`${pubApi}/send`, 'POST', null, { round: round1.id, decision: 'changes', message: 'Cambiate lo sfondo in blu, grazie.', author: CLIENT }, client);

    // 4. One creative turn. Every approval is answered by the starter (the publish card: yes, once; a question: no).
    const sock = new WebSocket(`${s.url.replace('http', 'ws')}/api/w/${state.ws}/events`, { headers: { cookie, origin: s.url } });
    sock.on('message', (d) => {
      const m = JSON.parse(String(d)) as ServerMessage;
      state.messages.push(m);
      if (m.type === 'approval') {
        state.approvals.push(m.approval);
        const decision = m.approval.kind === 'question' ? 'deny' : 'once';
        void send(`${w}/approvals/${m.approval.id}`, 'POST', cookie, { decision }, { okOnly: false })
          .then((r) => state.answered.push({ id: m.approval.id, status: r.status }));
      }
    });
    await new Promise<void>((resolve, reject) => { sock.once('open', () => resolve()); sock.once('error', reject); });
    try {
      const turn = await send<JobSummary>(`${c}/turns`, 'POST', cookie, { text: PROMPT });
      state.turn = await waitJob(turn.json.id, TURN_TIMEOUT_MS);
      // share_with_client with no version publishes when the turn settles: wait for that review-publish job.
      if (state.turn.state === 'succeeded') {
        const deadline = Date.now() + JOB_TIMEOUT_MS;
        const noJobBy = Date.now() + 60_000;
        for (;;) {
          const list = (await jobs()).filter((j) => j.kind === 'review-publish' && j.id !== pub.json.id);
          state.publish = list.at(-1) ?? null;
          if (state.publish && settled(state.publish)) break;
          // No job a minute after the turn: the agent did not share (the assertions below say so).
          if (!state.publish && Date.now() > noJobBy) break;
          if (Date.now() > deadline) throw new Error(`the review-publish job did not end in ${JOB_TIMEOUT_MS / 60_000} minutes`);
          await sleep(2000);
        }
      }
      await sleep(1500);
    } finally {
      sock.close();
    }
    state.link = (await send<ReviewLinkView>(review, 'GET', cookie)).json;
    state.conversation = JSON.stringify((await send(`${c}/conversation`, 'GET', cookie, undefined, { okOnly: false })).json);
  }, TURN_TIMEOUT_MS + 3 * JOB_TIMEOUT_MS + 5 * 60_000);

  afterAll(async () => {
    await state.close().catch(() => {});
    if (state.configDirBefore !== undefined) process.env.MOTION_STUDIO_CONFIG_DIR = state.configDirBefore;
    if (state.dataDir) rmSync(state.dataDir, { recursive: true, force: true });
  });

  /** The platform database, read beside the running server (only after the turn ended). */
  const db = <T>(sql: string, ...args: string[]): T[] => {
    const store = openPlatformDb(state.dataDir);
    try { return store.db.prepare(sql).all(...args) as T[]; } finally { store.close(); }
  };
  const mask = (s: string) => s.split(state.linkToken || '\0').join('[link]').split(TOKEN!).join('[token]');
  const tail = (s: string) => mask(s.slice(-1500));
  /** What the agent did in the turn (tool names, failed results, its last text), for the assertion messages. */
  const trace = () => {
    const ev = state.messages.flatMap((m): AgentEvent[] => (m.type === 'agent' && m.jobId === state.turn?.id ? [m.event] : []));
    const names = new Map<string, string>();
    const lines: string[] = [];
    for (const e of ev) {
      if (e.kind === 'tool_use') { names.set(e.id, e.name); lines.push(`use ${e.name}`); }
      if (e.kind === 'tool_result' && e.isError) lines.push(`error ${names.get(e.toolUseId) ?? '?'}: ${e.content.slice(0, 300)}`);
    }
    const text = ev.filter((e): e is Extract<AgentEvent, { kind: 'text' }> => e.kind === 'text').map((e) => e.text).join(' ').slice(-800);
    return mask(`tools: ${lines.join(' | ')}; text: ${text}`);
  };

  it('the turn succeeded, the publish card was approved by the starter, and the deferred publication ran', () => {
    console.log(`live check: ${state.approvals.length} approval requests; ${trace()}`);
    expect(state.turn?.state, `turn: ${state.turn?.state} ${state.turn?.error ?? ''}`).toBe('succeeded');
    const card = state.approvals.filter((a) => a.toolName === 'review:share');
    expect(card.length, `no publish card; approvals: ${state.approvals.map((a) => a.toolName).join(', ')}; ${trace()}; chat: ${tail(state.conversation)}`).toBeGreaterThan(0);
    for (const a of card) expect(state.answered.find((x) => x.id === a.id)?.status, 'the starter\'s answer to the card').toBe(200);
    expect(state.publish?.state, `review-publish: ${state.publish?.state ?? 'none'} ${state.publish?.error ?? ''}; chat: ${tail(state.conversation)}`).toBe('succeeded');
  });

  it('round 2 exists with a non-empty changelog in Italian', () => {
    const rounds = state.link?.rounds ?? [];
    expect(rounds.map((r) => r.number)).toEqual([2, 1]);
    const changelog = rounds[0]!.changelog.trim();
    expect(changelog.length).toBeGreaterThan(0);
    expect(changelog, 'the changelog reads as Italian').toMatch(ITALIAN);
    expect(rounds[0]!.files.map((f) => f.format)).toEqual([FORMAT]);
    expect(rounds[0]!.version).toBeGreaterThan(1);
    console.log(`live check: round 2 = v${rounds[0]!.version}, changelog: ${JSON.stringify(changelog.slice(0, 300))}`);
  });

  it('every note of round 1 has a reply, and round 1 is imported', () => {
    const r1 = state.link!.rounds.find((r) => r.number === 1)!;
    expect(r1.notes.map((n) => n.id).sort()).toEqual([...state.round1Notes].sort());
    for (const n of r1.notes) expect(n.replies.length, `note ${n.id} has no reply`).toBeGreaterThan(0);
    expect(r1.status).toBe('imported');
    expect(r1.decision).toBe('changes');
    for (const n of r1.notes) console.log(`live check: reply (${n.status}) ${JSON.stringify(n.replies[0]!.text.slice(0, 200))} — ${n.replies[0]!.author}`);
  });

  it('the audit holds review.sent, review.published and review.replied; no token value is in it or in the logs', () => {
    const rows = db<{ action: string; actor_type: string }>('SELECT action, actor_type FROM audit_log WHERE workspace_id = ?', state.ws);
    const actions = rows.map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['review.link.created', 'review.sent', 'review.published', 'review.replied']));
    expect(actions.filter((a) => a === 'review.published').length).toBe(2);
    expect(rows.find((r) => r.action === 'review.sent')?.actor_type).toBe('client');
    const audit = JSON.stringify(db('SELECT * FROM audit_log'));
    const logs = state.logs.join('\n');
    expect({ auditClaude: count(audit, TOKEN!), auditLink: count(audit, state.linkToken), logsClaude: count(logs, TOKEN!), logsLink: count(logs, state.linkToken) })
      .toEqual({ auditClaude: 0, auditLink: 0, logsClaude: 0, logsLink: 0 });
    // The link's token was known to the test (a positive control: the count above looked for a real value).
    expect(state.linkToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
