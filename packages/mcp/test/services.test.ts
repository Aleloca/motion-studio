// @vitest-environment node
/**
 * Server phase 7, Task 11: the paid generations confirmed in the conversation, free stock/fonts/voices, subtitles. Against a
 * fake API; the pull (git over HTTP) is stubbed and recorded in the same order as the requests.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RegisterTool } from '../src/index.ts';
import { jobWait, registerServiceTools } from '../src/tools/services.ts';
import { fakeApi, json, type Route } from './fake-api.ts';

const order: string[] = [];
const pullFolder = vi.hoisted(() => vi.fn());
vi.mock('../src/tools/projects.ts', async (orig) => ({ ...(await orig<typeof import('../src/tools/projects.ts')>()), pullFolder }));

type Handler = (args: Record<string, unknown>) => Promise<string>;
const tools = new Map<string, Handler>();
const register: RegisterTool = (name, _schema, handler) => void tools.set(name, handler as unknown as Handler);
registerServiceTools(register);
const run = (name: string, args: Record<string, unknown>) => tools.get(name)!({ project_dir: root, ...args });

const WS = 'ws1';
const P = `/api/w/${WS}/projects/acme`;
let root: string;
let api: Awaited<ReturnType<typeof fakeApi>>;

async function start(routes: Record<string, Route>) {
  api = await fakeApi(routes);
  api.use();
  writeFileSync(join(root, '.motion-studio.json'), JSON.stringify({ server: api.url, workspaceId: WS, project: 'acme', name: 'Acme' }));
}

const estimate = { estimatedUsd: 0.04, provider: 'openai', title: 'Generate an image', detail: '1024x1024: a red fox' };
/** The generate route: an estimate answers 200, a confirmed request 202. */
const generateRoute: Route = (req, res) => {
  const b = req.body as { estimate?: boolean };
  order.push(b.estimate ? 'estimate' : 'confirmed');
  json(b.estimate ? 200 : 202, b.estimate ? estimate : { jobId: 'j1' })(req, res);
};
const jobs = (...states: Array<Record<string, unknown>>): Route => {
  let i = 0;
  return (req, res) => {
    order.push('jobs');
    json(200, [{ id: 'j1', state: 'running', ...states[Math.min(i++, states.length - 1)] }])(req, res);
  };
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ms-services-'));
  order.length = 0;
  jobWait.pollMs = 5;
  jobWait.maxMs = 2000;
  pullFolder.mockReset().mockImplementation(async () => {
    order.push('pull');
    return { text: 'PULLED', changed: ['assets/generated/fox.png', 'creatives/promo/versions.json'] };
  });
});
afterEach(async () => {
  await api?.close();
  rmSync(root, { recursive: true, force: true });
});

describe('generate_image', () => {
  it('without confirm makes exactly one call, with estimate: true, and asks for confirm: true', async () => {
    await start({ [`POST ${P}/generate`]: generateRoute });
    const text = await run('generate_image', { prompt: 'a red fox', width: 1024, height: 1024 });
    expect(api.seen).toHaveLength(1);
    expect(api.seen[0]!.body).toMatchObject({ kind: 'image', provider: 'openai', prompt: 'a red fox', estimate: true, options: { width: 1024, height: 1024 } });
    expect(text).toContain("This costs about $0.04 on the workspace's OpenAI key. Ask the user; if they agree, call again with confirm: true and max_usd: 0.04.");
    expect(text).not.toContain('Budget:');
    expect(pullFolder).not.toHaveBeenCalled();
  });

  it('with confirm sends the fresh estimate as confirmedUsd, waits for the job, then pulls and lists the new assets', async () => {
    await start({ [`POST ${P}/generate`]: generateRoute, [`GET /api/w/${WS}/jobs`]: jobs({}, { state: 'succeeded' }) });
    const text = await run('generate_image', { prompt: 'a red fox', width: 1024, height: 1024, confirm: true, max_usd: 0.04 });
    const posts = api.seen.filter((r) => r.method === 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[0]!.body).toMatchObject({ estimate: true });
    expect(posts[1]!.body).toMatchObject({ confirmedUsd: 0.04 });
    expect(posts[1]!.body).not.toHaveProperty('estimate');
    expect(order).toEqual(['estimate', 'confirmed', 'jobs', 'jobs', 'pull']);
    expect(text).toContain('- assets/generated/fox.png');
    expect(text).not.toContain('versions.json');
  });

  it('answers a failed job\'s error and does not pull', async () => {
    await start({ [`POST ${P}/generate`]: generateRoute, [`GET /api/w/${WS}/jobs`]: jobs({ state: 'failed', error: 'OpenAI refused the prompt' }) });
    await expect(run('generate_image', { prompt: 'x', width: 1024, height: 1024, confirm: true, max_usd: 0.04 })).rejects.toThrow('OpenAI refused the prompt');
    expect(pullFolder).not.toHaveBeenCalled();
  });

  it('answers the server\'s message when the budget refuses', async () => {
    await start({ [`POST ${P}/generate`]: json(409, { error: 'The workspace budget is used up', code: 'budget-exceeded' }) });
    await expect(run('generate_image', { prompt: 'x', width: 1024, height: 1024 })).rejects.toThrow('The workspace budget is used up');
    await expect(run('generate_image', { prompt: 'x', width: 1024, height: 1024, confirm: true, max_usd: 0.04 })).rejects.toThrow('The workspace budget is used up');
    expect(pullFolder).not.toHaveBeenCalled();
  });
});

describe('the confirmation carries the cost the user saw', () => {
  it('confirm without max_usd answers the estimate again and starts nothing', async () => {
    await start({ [`POST ${P}/generate`]: generateRoute });
    const text = await run('generate_image', { prompt: 'a red fox', width: 1024, height: 1024, confirm: true });
    expect(order).toEqual(['estimate']);
    expect(text).toContain('call again with confirm: true and max_usd: 0.04.');
    expect(pullFolder).not.toHaveBeenCalled();
  });

  it('a fresh estimate above max_usd starts nothing and answers the new cost', async () => {
    await start({ [`POST ${P}/generate`]: generateRoute });
    const text = await run('generate_image', { prompt: 'a red fox', width: 1024, height: 1024, confirm: true, max_usd: 0.03 });
    expect(order).toEqual(['estimate']);
    expect(text).toContain('The cost went up since the user agreed to $0.03: nothing was generated.');
    expect(text).toContain('max_usd: 0.04.');
  });

  it('sends max_usd as confirmedUsd when the estimate is within it', async () => {
    await start({ [`POST ${P}/generate`]: generateRoute, [`GET /api/w/${WS}/jobs`]: jobs({ state: 'succeeded' }) });
    await run('generate_image', { prompt: 'a red fox', width: 1024, height: 1024, confirm: true, max_usd: 0.05 });
    expect(api.seen.filter((r) => r.method === 'POST')[1]!.body).toMatchObject({ confirmedUsd: 0.05 });
  });

  it('the estimate answer shows the budget\'s warning', async () => {
    await start({ [`POST ${P}/generate`]: json(200, { ...estimate, warn: 'The OpenAI budget is at 85% of $10.00 this month.' }) });
    const text = await run('generate_image', { prompt: 'x', width: 1024, height: 1024 });
    expect(text).toContain('Budget: The OpenAI budget is at 85% of $10.00 this month.');
  });
});

describe('an estimate with no price', () => {
  it('says at once that it cannot be confirmed from Claude Code, and never asks for confirm: true', async () => {
    await start({ [`POST ${P}/generate`]: json(200, { ...estimate, estimatedUsd: null }) });
    const err = await run('generate_image', { prompt: 'x', width: 1024, height: 1024 }).catch((e: Error) => e);
    expect((err as Error).message).toContain('cannot be confirmed from Claude Code');
    expect((err as Error).message).not.toContain('confirm: true');
  });
});

describe('the other paid tools', () => {
  it('tts, sound_effect and music send the UI body of their kind', async () => {
    await start({ [`POST ${P}/generate`]: json(200, { ...estimate, provider: 'elevenlabs' }) });
    await run('tts', { text: 'hello', voice: 'alloy' });
    await run('sound_effect', { prompt: 'door', durationSec: 2 });
    const music = await run('music', { prompt: 'calm', durationSec: 30 });
    expect(api.seen.map((r) => r.body)).toMatchObject([
      { kind: 'voice', provider: 'openai', text: 'hello', options: { voice: 'alloy' } },
      { kind: 'sfx', provider: 'elevenlabs', prompt: 'door', options: { durationSec: 2 } },
      { kind: 'music', provider: 'elevenlabs', prompt: 'calm', options: { durationSec: 30 } },
    ]);
    expect(music).toContain("ElevenLabs key");
  });
});

describe('free tools', () => {
  it('stock_download saves the file on the server, then pulls', async () => {
    await start({ [`POST ${P}/stock/download`]: json(200, { file: 'assets/stock/pexels-9.jpg' }) });
    const text = await run('stock_download', { provider: 'pexels', id: '9' });
    expect(api.seen[0]!.body).toMatchObject({ provider: 'pexels', id: '9' });
    expect(text).toContain('assets/stock/pexels-9.jpg');
    expect(pullFolder).toHaveBeenCalledOnce();
  });

  it('fonts_fetch asks for the Google family with default weights, then pulls', async () => {
    await start({ [`POST ${P}/brand/fonts/google`]: json(200, { font: {}, files: ['assets/fonts/Inter-400.woff2'], updated: false }) });
    const text = await run('fonts_fetch', { family: 'Inter' });
    expect(api.seen[0]!.body).toMatchObject({ family: 'Inter', weights: [400, 700], italic: false });
    expect(text).toContain('Added Inter');
    expect(pullFolder).toHaveBeenCalledOnce();
  });

  it('list_voices lists both providers, cut to the limit', async () => {
    await start({
      [`GET /api/w/${WS}/voices`]: (req, res) => json(200, { configured: true, voices: [{ id: 'a', name: 'A', labels: {} }, { id: 'b', name: 'B', labels: {} }] })(req, res),
    });
    const text = await run('list_voices', { limit: 1 });
    expect(text).toContain('openai (2 voices, first 1)');
    expect(text).toContain('elevenlabs');
  });
});

describe('start_subtitles', () => {
  const sub = `${P}/creatives/promo/subtitles`;

  it('posts to the subtitles route, waits for the job, pulls and lists the subtitle files', async () => {
    pullFolder.mockImplementation(async () => {
      order.push('pull');
      return { text: 'PULLED', changed: ['creatives/promo/work/subtitles/en.json', 'creatives/promo/versions.json'] };
    });
    await start({
      [`POST ${sub}`]: (req, res) => { order.push('start'); json(200, { job: { id: 'j1', state: 'queued' } })(req, res); },
      [`GET ${sub}`]: json(200, { sets: [], job: null, pending: null }),
      [`GET /api/w/${WS}/jobs`]: jobs({ state: 'running' }, { state: 'succeeded' }),
    });
    const text = await run('start_subtitles', { creative: 'promo', lang: 'en' });
    expect(api.seen[0]!.body).toMatchObject({ lang: 'en' });
    expect(order).toEqual(['start', 'jobs', 'jobs', 'pull']);
    expect(text).toContain('- creatives/promo/work/subtitles/en.json');
  });

  const pending = { kind: 'transcription', audioSec: 30, whisper: { available: false, installed: false, model: 'small', sizeBytes: 5e8, canInstall: false, engine: null, downloadsOwnModel: false }, openai: { costUsd: 0.18 }, elevenlabs: null };

  it('answers the choices of a method that needs one, cancels the held job, and does not pull', async () => {
    await start({
      [`POST ${sub}`]: json(200, { job: { id: 'j1', state: 'queued' } }),
      [`GET ${sub}`]: json(200, { sets: [], job: null, pending }),
      [`GET /api/w/${WS}/jobs`]: jobs({ state: 'queued' }),
      [`POST /api/w/${WS}/jobs/j1/cancel`]: json(200, {}),
    });
    const text = await run('start_subtitles', { creative: 'promo' });
    expect(text).toContain('method "openai": about $0.18');
    expect(text).toContain('call start_subtitles again');
    expect(api.seen.some((r) => r.path.endsWith('/jobs/j1/cancel'))).toBe(true);
    expect(pullFolder).not.toHaveBeenCalled();
  });

  it('answers the choice with the given method, then waits and pulls', async () => {
    await start({
      [`POST ${sub}`]: json(200, { job: { id: 'j1', state: 'queued' } }),
      [`GET ${sub}`]: json(200, { sets: [], job: null, pending }),
      [`POST ${sub}/transcription-choice`]: json(200, { job: null, pending: null }),
      [`GET /api/w/${WS}/jobs`]: jobs({ state: 'queued' }, { state: 'succeeded' }),
    });
    await run('start_subtitles', { creative: 'promo', method: 'openai' });
    const choice = api.seen.find((r) => r.path.endsWith('/transcription-choice'));
    expect(choice?.body).toEqual({ choice: 'openai', remember: false });
    expect(pullFolder).toHaveBeenCalledOnce();
  });
});

describe('start_subtitles, the choice', () => {
  const sub = `${P}/creatives/promo/subtitles`;
  const pending = (error?: string) => ({ kind: 'transcription', audioSec: 30, whisper: { available: true, installed: false, model: 'small', sizeBytes: 5e8, canInstall: true, engine: null, downloadsOwnModel: false }, openai: null, elevenlabs: null, ...(error ? { error } : {}) });
  const base = (p: unknown): Record<string, Route> => ({
    [`POST ${sub}`]: json(200, { job: { id: 'j1', state: 'queued' } }),
    [`GET ${sub}`]: json(200, { sets: [], job: null, pending: p }),
    [`POST ${sub}/transcription-choice`]: json(200, { job: null, pending: null }),
    [`GET /api/w/${WS}/jobs`]: jobs({ state: 'queued' }),
    [`POST /api/w/${WS}/jobs/j1/cancel`]: json(200, {}),
  });

  it('method none answers a plain stop, not the cancelled-job error', async () => {
    await start(base(pending()));
    expect(await run('start_subtitles', { creative: 'promo', method: 'none' })).toBe('Stopped: no subtitles were made.');
    expect(pullFolder).not.toHaveBeenCalled();
  });

  it('a choice that failed (the dialog comes back with an error) answers that error at once', async () => {
    await start(base(pending('model download failed')));
    jobWait.maxMs = 60_000;
    expect(await run('start_subtitles', { creative: 'promo', method: 'whisper' })).toContain('model download failed');
    expect(pullFolder).not.toHaveBeenCalled();
  });
});

describe('waiting for a job', () => {
  it('gives up after the limit with a message', async () => {
    jobWait.maxMs = 30;
    await start({ [`POST ${P}/generate`]: generateRoute, [`GET /api/w/${WS}/jobs`]: jobs({ state: 'running' }) });
    await expect(run('generate_image', { prompt: 'x', width: 1024, height: 1024, confirm: true, max_usd: 0.04 })).rejects.toThrow('still running');
    expect(pullFolder).not.toHaveBeenCalled();
  });
});
