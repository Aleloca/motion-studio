/**
 * Server phase 7, Task 6: the stock routes the plugin calls (`POST /api/projects/:slug/stock/search` and `/stock/download`),
 * as the bridge's `stock_search` / `stock_download`: the workspace's keys, free (no confirmation). A download lands in the
 * project's library with its attribution and is committed. Fake Pexels fetch only.
 */
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { AppConfigStore } from '../src/app-config.ts';
import { ApprovalBroker } from '../src/approvals/broker.ts';
import { Git } from '../src/git.ts';
import { t } from '../src/i18n.ts';
import { LibraryStore } from '../src/library/library-store.ts';
import { NoMediaTools, type MediaTools } from '../src/media/media-tools.ts';
import { KeyCheckCache } from '../src/providers/key-check.ts';
import type { LookupFn } from '../src/providers/safe-fetch.ts';
import { MemoryVault } from '../src/secrets/vault.ts';
import { ROUTE_POLICY } from '../src/platform/route-policy.ts';
import { buildTestCore, testConfigDir } from './helpers/core-app.ts';
import { testDownloads } from './helpers/downloads.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const P = '/api/projects/acme';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const publicLookup: LookupFn = async () => [{ address: '93.184.216.34', family: 4 }];
const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });

let app: FastifyInstance;
let base: string;
let broker: ApprovalBroker;
let calls: Array<{ url: string; auth: string | undefined }>;
const media: MediaTools = { ...NoMediaTools, available: true, probe: async () => ({ width: 8, height: 8, durationSec: null }) as never };
const fakeFetch = (async (url: string, init: RequestInit = {}) => {
  calls.push({ url, auth: (init.headers as Record<string, string> | undefined)?.authorization });
  if (url.startsWith('https://api.pexels.com/v1/search')) {
    return json({ photos: [{ id: 7, width: 4000, height: 3000, url: 'https://www.pexels.com/photo/7', photographer: 'Ana', src: { medium: 'https://images.pexels.com/m7.jpg' } }] });
  }
  if (url === 'https://api.pexels.com/v1/photos/7') return json({ url: 'https://www.pexels.com/photo/7', photographer: 'Ana', src: { original: 'https://images.pexels.com/o7.jpg' } });
  if (url === 'https://images.pexels.com/o7.jpg') return new Response(JPEG, { status: 200, headers: { 'content-type': 'image/jpeg' } });
  return new Response('no', { status: 404 });
}) as unknown as typeof fetch;

async function boot(keys: Record<string, string> = { pexels: 'pexels-key-0123456789' }) {
  const vault = new MemoryVault();
  for (const [k, v] of Object.entries(keys)) await vault.set(k as 'pexels', v);
  app = await buildTestCore({ requireSandbox: false, workspace: join(base, 'ws'), downloads: testDownloads(join(base, 'downloads')),
    sandbox: async () => ({ available: false, reason: 'test' }), appConfig: new AppConfigStore(join(base, 'config')), git: new Git(), doctor: async () => [],
    runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), vault, approvals: broker, keyChecks: new KeyCheckCache(), media,
    stockHttp: { fetch: fakeFetch, lookup: publicLookup },
  });
  await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Acme' } });
  // Paid confirmations on: the stock routes are free and never ask.
  await app.inject({ method: 'PUT', url: '/api/settings', payload: { confirmPaidProviders: true } });
}
const projectDir = () => join(base, 'ws', 'acme');
const git = (...args: string[]) => execFileSync('git', args, { cwd: projectDir(), encoding: 'utf8' });

beforeEach(async () => { base = await mkdtemp(join(tmpdir(), 'ms-stock-')); broker = new ApprovalBroker({ configDir: testConfigDir(), broadcast: () => {} }); calls = []; });
afterEach(async () => { await app.close(); vi.restoreAllMocks(); });

describe('stock routes', () => {
  it('search answers the results as the bridge\'s stock_search, with the workspace\'s key (a member route)', async () => {
    expect(ROUTE_POLICY['POST /api/projects/:slug/stock/search']).toBe('member');
    expect(ROUTE_POLICY['POST /api/projects/:slug/stock/download']).toBe('member');
    await boot();
    const r = await app.inject({ method: 'POST', url: `${P}/stock/search`, payload: { provider: 'pexels', query: 'coffee', orientation: 'square', limit: 3 } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ results: [{ id: '7', provider: 'pexels', kind: 'photo', width: 4000, height: 3000, durationSec: null, thumb: 'https://images.pexels.com/m7.jpg', author: 'Ana', pageUrl: 'https://www.pexels.com/photo/7' }] });
    expect(calls[0]).toEqual({ url: 'https://api.pexels.com/v1/search?query=coffee&per_page=3&orientation=square', auth: 'pexels-key-0123456789' });
  });

  it('refuses a malformed request: 400 invalid-request', async () => {
    await boot();
    for (const payload of [{ provider: 'pexels', query: '' }, { provider: 'pexels', query: 'x'.repeat(201) }, { provider: 'flickr', query: 'x' }, { provider: 'pexels', query: 'x', limit: 21 }]) {
      const r = await app.inject({ method: 'POST', url: `${P}/stock/search`, payload });
      expect(r.statusCode).toBe(400);
    }
    expect((await app.inject({ method: 'POST', url: `${P}/stock/download`, payload: { provider: 'pexels', id: 'x'.repeat(101) } })).statusCode).toBe(400);
    expect(calls).toEqual([]);
  });

  it('download writes the file under assets/, registers it with its attribution, commits, and asks no confirmation', async () => {
    await boot();
    const ask = vi.spyOn(broker, 'request');
    const head = git('rev-parse', 'HEAD');
    const r = await app.inject({ method: 'POST', url: `${P}/stock/download`, payload: { provider: 'pexels', id: '7' } });
    expect(r.statusCode).toBe(200);
    const { file } = r.json();
    expect(file).toBe('assets/stock/pexels-7.jpg');
    expect(new Uint8Array(await readFile(join(projectDir(), file)))).toEqual(JPEG);
    const [a] = await new LibraryStore(projectDir(), media).listAssets();
    expect(a).toMatchObject({ file: 'stock/pexels-7.jpg', origin: 'stock', sourceUrl: 'https://www.pexels.com/photo/7', attribution: t().providers.photoBy({ author: 'Ana', provider: 'Pexels' }) });
    expect(git('rev-parse', 'HEAD')).not.toBe(head);
    expect(git('status', '--porcelain')).toBe('');
    expect(ask).not.toHaveBeenCalled();
  });

  it('no key: 400 with the configure-key message, and no call', async () => {
    await boot({});
    for (const [url, payload] of [[`${P}/stock/search`, { provider: 'pexels', query: 'coffee' }], [`${P}/stock/download`, { provider: 'pexels', id: '7' }]] as const) {
      const r = await app.inject({ method: 'POST', url, payload });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe(t().providers.configureKey({ provider: 'Pexels' }));
    }
    expect(calls).toEqual([]);
  });
});
