// @vitest-environment node
/** The connector's `generate_video`: the same two-step paid protocol as `generate_image`, on a stubbed server. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { jobWait } from '../src/platform/mcp/tools/jobs.ts';
import { registerServiceTools } from '../src/platform/mcp/tools/services.ts';
import type { McpContext, McpTool } from '../src/platform/mcp/tools/registry.ts';

const WS = '11111111-1111-4111-8111-111111111111';
const tools: McpTool[] = [];
registerServiceTools((t) => tools.push(t));
const tool = tools.find((t) => t.name === 'generate_video')!;
const EST = { estimatedUsd: 1.25, provider: 'higgsfield', title: 'Kling 4.5 clip', detail: '5 s, 480p-draft' };

let posts: Array<Record<string, unknown>>;
let jobState: 'succeeded' | 'running';
let assets: Array<{ file: string }>;
const ctx = {
  call: async (method: string, path: string, body?: Record<string, unknown>) => {
    if (method === 'POST' && path.endsWith('/generate')) {
      posts.push(body!);
      if (body!.estimate) return EST;
      assets = [{ file: 'generated/clip.mp4' }];
      return { jobId: 'j1' };
    }
    if (path.endsWith('/assets')) return { assets };
    if (path.endsWith('/jobs')) return [{ id: 'j1', state: jobState, label: 'Video clip' }];
    throw new Error(`unexpected ${method} ${path}`);
  },
} as unknown as McpContext;
const at = { workspace: WS, project: 'acme' };
const args = { ...at, model: 'kling-4.5', prompt: 'A fox', duration_sec: 5, resolution: '480p-draft' };

beforeEach(() => { posts = []; assets = []; jobState = 'succeeded'; jobWait.pollMs = 5; jobWait.maxMs = 50; });
afterEach(() => { jobWait.pollMs = 2000; jobWait.maxMs = 200_000; });

describe('generate_video', () => {
  it('describes the models, upload_link and the paid rule', () => {
    expect(tool.description).toMatch(/Kling 4.5.*Seedance 2.5.*MiniMax H3/s);
    expect(tool.description).toContain('upload_link');
    expect(tool.description).toContain('Without confirm it only answers the estimated cost');
  });

  it('without confirm answers the estimate and max_usd, and starts nothing', async () => {
    const r = await tool.run(ctx, args);
    expect(JSON.stringify(r)).toContain('max_usd: 1.25');
    expect(JSON.stringify(r)).toContain('Higgsfield');
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ estimate: true, kind: 'video', provider: 'higgsfield' });
  });

  it('confirm needs max_usd', async () => {
    expect((await tool.run(ctx, { ...args, confirm: true })).isError).toBe(true);
    expect(posts.every((p) => p.estimate)).toBe(true);
  });

  it('confirm with max_usd sends confirmedUsd, no audio for Kling, mode image with an image, and lists the new asset', async () => {
    const r = await tool.run(ctx, { ...args, image: 'generated/x.png', audio: true, confirm: true, max_usd: 1.25 });
    const run = posts.find((p) => !p.estimate)!;
    expect(run).toMatchObject({ kind: 'video', provider: 'higgsfield', confirmedUsd: 1.25, options: { model: 'kling-4.5', mode: 'image', image: 'generated/x.png', durationSec: 5, resolution: '480p-draft' } });
    expect(run.options).not.toHaveProperty('audio', true);
    expect(JSON.stringify(r)).toContain('assets/generated/clip.mp4');
  });

  it('sends audio for Seedance', async () => {
    await tool.run(ctx, { ...args, model: 'seedance-2.5', audio: true, confirm: true, max_usd: 2 });
    expect(posts.find((p) => !p.estimate)).toMatchObject({ options: { model: 'seedance-2.5', mode: 'text', audio: true } });
  });

  it('a long job answers the still-running text pointing to wait_job', async () => {
    jobState = 'running';
    const r = await tool.run(ctx, { ...args, confirm: true, max_usd: 1.25 });
    expect(JSON.stringify(r)).toContain('wait_job');
    expect(r.isError).toBeFalsy();
  });
});
