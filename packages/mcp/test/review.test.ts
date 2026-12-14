// @vitest-environment node
/** Server phase 7, Task 11: the client review loop (feedback, publishing a round, replies), against a fake API. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RegisterTool } from '../src/index.ts';
import { registerReviewTools } from '../src/tools/review.ts';
import { jobWait } from '../src/tools/services.ts';
import { fakeApi, json, type Route } from './fake-api.ts';

type Handler = (args: Record<string, unknown>) => Promise<string>;
const tools = new Map<string, Handler>();
const register: RegisterTool = (name, _schema, handler) => void tools.set(name, handler as unknown as Handler);
registerReviewTools(register);
const run = (name: string, args: Record<string, unknown>) => tools.get(name)!({ project_dir: root, ...args });

const WS = 'ws1';
const R = `/api/w/${WS}/review/acme/promo`;
let root: string;
let api: Awaited<ReturnType<typeof fakeApi>>;

async function start(routes: Record<string, Route>) {
  api = await fakeApi(routes);
  api.use();
  writeFileSync(join(root, '.motion-studio.json'), JSON.stringify({ server: api.url, workspaceId: WS, project: 'acme', name: 'Acme' }));
}

const note = (id: string, status: string) => ({ id, status });
const round = (notes: unknown[]) => ({ id: 'r1', number: 2, creative: 'promo', version: 3, files: [{ key: 'instagram-post-1x1' }], changelog: 'Bigger logo', notes });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ms-review-'));
  jobWait.pollMs = 5;
  mkdirSync(join(root, 'creatives/promo/outputs/v3/compositions/instagram-post-1x1'), { recursive: true });
});
afterEach(async () => {
  await api?.close();
  rmSync(root, { recursive: true, force: true });
});

describe('check_feedback', () => {
  it('returns the server\'s text unchanged, on the creative\'s group', async () => {
    const text = '  Round 2\n\n- note n1: "logo   too small"\n';
    await start({ [`GET ${R}/feedback`]: json(200, { text }) });
    expect(await run('check_feedback', { creative: 'promo' })).toBe(text);
  });

  it('asks the host creative\'s scope for a variant', async () => {
    await start({ [`GET ${R}/feedback`]: json(200, { text: 'ok' }) });
    expect(await run('check_feedback', { creative: 'promo~alt' })).toBe('ok');
  });
});

describe('share_with_client', () => {
  const publish = `/api/w/${WS}/projects/acme/creatives/promo/review/publish`;

  it('without confirm answers what would be published and makes no publish call', async () => {
    await start({ [`POST ${publish}`]: json(202, { id: 'j1' }) });
    const text = await run('share_with_client', { creative: 'promo', version: 3, changelog: 'Bigger logo' });
    expect(api.seen).toHaveLength(0);
    expect(text).toContain('promo v3');
    expect(text).toContain('instagram-post-1x1');
    expect(text).toContain('Bigger logo');
    expect(text).toContain('confirm: true');
  });

  it('with confirm publishes, waits for the job and answers the round', async () => {
    await start({
      [`POST ${publish}`]: json(202, { id: 'j1', state: 'queued' }),
      [`GET /api/w/${WS}/jobs`]: json(200, [{ id: 'j1', state: 'succeeded' }]),
      [`GET ${R}`]: json(200, { url: 'https://x.test/r/abc', rounds: [round([])] }),
    });
    const text = await run('share_with_client', { creative: 'promo', version: 3, changelog: 'Bigger logo', confirm: true });
    expect(api.seen[0]).toMatchObject({ method: 'POST', body: { version: 3, formats: ['instagram-post-1x1'], changelog: 'Bigger logo' } });
    expect(text).toContain('round 2');
    expect(text).toContain('https://x.test/r/abc');
  });

  it('says how to get a link when the group has none', async () => {
    await start({ [`POST ${publish}`]: json(409, { error: 'No review link', code: 'review-no-link' }) });
    await expect(run('share_with_client', { creative: 'promo', version: 3, changelog: 'x', confirm: true })).rejects.toThrow('Create the review link in the app');
  });
});

describe('reply', () => {
  it('posts one request per note and says how many are still open', async () => {
    let n = 0;
    await start({
      [`POST ${R}/notes/n1/replies`]: json(200, round([note('n1', 'resolved'), note('n2', 'open'), note('n3', 'open')])),
      [`POST ${R}/notes/n2/replies`]: (req, res) => { n++; json(200, round([note('n1', 'resolved'), note('n2', 'answered'), note('n3', 'open')]))(req, res); },
    });
    const text = await run('reply', { creative: 'promo', replies: [
      { note: 'n1', status: 'resolved', text: 'Done in v3' },
      { note: 'n2', status: 'answered', text: 'Kept on purpose' },
    ] });
    expect(api.seen.map((r) => [r.path, r.body])).toEqual([
      [`${R}/notes/n1/replies`, { status: 'resolved', text: 'Done in v3' }],
      [`${R}/notes/n2/replies`, { status: 'answered', text: 'Kept on purpose' }],
    ]);
    expect(n).toBe(1);
    expect(text).toContain('Answered 2 note(s). 1 note(s) are still open');
  });

  it('names the notes answered before one failed', async () => {
    await start({ [`POST ${R}/notes/n1/replies`]: json(200, round([])) });
    await expect(run('reply', { creative: 'promo', replies: [
      { note: 'n1', status: 'resolved', text: 'ok' }, { note: 'n9', status: 'answered', text: 'x' },
    ] })).rejects.toThrow('Answered 1 note(s) (n1), then note n9 failed');
  });
});
