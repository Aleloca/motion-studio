import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { expect, vi } from 'vitest';
import { AppConfigStore } from '../../src/app-config.ts';
import { Git } from '../../src/git.ts';
import { buildServer, type ServerDeps } from '../../src/server/app.ts';
import { CreativeSideStateStore } from '../../src/creatives/creative-side-state.ts';
import { ControlledRunner } from './controlled-runner.ts';
import { testDownloads } from './downloads.ts';

/** Phase 13: a server on a temp workspace with the controlled runner, a project `acme` and a draft creative. */
export interface LiveApp {
  app: FastifyInstance; runner: ControlledRunner; base: string; slug: string;
  /** The server's store of queues and remembered sessions (in the config folder, out of the agent's reach). */
  side: CreativeSideStateStore;
  /** The project folder of `acme`. */
  projectDir: string;
  /** Remembers `sessionId` as a stopped turn's session, as a Stop would (the core's side state, never creative.json). */
  remember(sessionId: string, jobId?: string): Promise<void>;
  /** `/api/projects/acme/creatives/<slug>` */
  url: string;
  jobs(): Promise<Array<{ id: string; kind: string; state: string; sessionId?: string; liveMessages?: number }>>;
  waitIdle(): Promise<void>;
  creative(): Promise<{ queued?: Array<{ clientId: string; text: string }>; stoppedSession?: { sessionId: string; jobId: string }; status: string }>;
  conversation(): Promise<Array<Record<string, unknown>>>;
  versions(): Promise<unknown[]>;
}

export const brief = { goal: 'Lancio app', message: '', formats: ['instagram-post-1x1', 'web-banner-300x250'], durationSec: 10, assets: [], notes: '' };

/**
 * `live`: the workspace opts in to live input and interrupt (with a known Claude Code version), as Settings would.
 * `base`/`runner`: reuse a workspace and runner (a second start of the app on the same data).
 */
export async function liveApp(o: { live?: boolean; base?: string; runner?: ControlledRunner; slug?: string; onSubtitles?: ServerDeps['onSubtitles']; extra?: Partial<ServerDeps> } = {}): Promise<LiveApp> {
  const base = o.base ?? await mkdtemp(join(tmpdir(), 'ms-live-'));
  const runner = o.runner ?? new ControlledRunner();
  const side = new CreativeSideStateStore(join(base, 'config'));
  const app = await buildServer({ downloads: testDownloads(join(base, 'downloads')),
    sideState: side,
    agentContract: 'media', uiToken: null, sandbox: async () => ({ available: false, reason: 'test' }),
    appConfig: new AppConfigStore(join(base, 'config')), configDir: join(base, 'config'),
    // Decision 804: live on a verified version (2.1.301); the fallback on an older one (the settings default to on).
    git: new Git(), runner, doctor: async () => [], claudeVersion: async () => (o.live ? '2.1.301' : '2.1.0'),
    ...(o.onSubtitles ? { onSubtitles: o.onSubtitles } : {}),
    ...o.extra,
  });
  let slug = o.slug ?? '';
  if (!o.base) {
    await app.inject({ method: 'PUT', url: '/api/workspace', payload: { path: join(base, 'ws') } });
    await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
    if (o.live) await app.inject({ method: 'PUT', url: '/api/settings', payload: { agentLiveInput: true, agentInterrupt: true } });
    slug = (await app.inject({ method: 'POST', url: '/api/projects/acme/creatives', payload: { title: 'Lancio', brief, generate: false } })).json().slug;
  }
  const url = `/api/projects/acme/creatives/${slug}`;
  const jobs = async () => (await app.inject('/api/jobs')).json();
  const projectDir = join(base, 'ws', 'acme');
  return {
    app, runner, base, slug, url, jobs, side, projectDir,
    remember: async (sessionId, jobId = 'old-job') => { await side.update(projectDir, slug, () => ({ stoppedSession: { sessionId, at: new Date().toISOString(), jobId } })); },
    waitIdle: () => vi.waitFor(async () => expect((await jobs()).every((j: { state: string }) => j.state !== 'queued' && j.state !== 'running')).toBe(true), { timeout: 20_000, interval: 20 }),
    creative: async () => (await app.inject(url)).json().creative,
    conversation: async () => (await app.inject(`${url}/conversation`)).json(),
    versions: async () => (await app.inject(url)).json().versions,
  };
}

/** A fresh client message id (what the web sends; a UUID). */
let n = 0;
export const cid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
