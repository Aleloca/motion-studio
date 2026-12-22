import { VIDEO_ASPECTS, VIDEO_MODELS, type AssetEntry, type VideoModel } from '@motion-studio/shared';
import { z } from 'zod';
import { workspaceId } from './account.ts';
import { jsonResult, projectArg, projectPath, routes, usd, wsArg, wsPath, type AtProject, type AtWs } from './common.ts';
import { jobFailed, JOBS_ROUTE, stillRunning, waitForJob } from './jobs.ts';
import { errorResult, textResult, type AddMcpTool, type McpContext, type McpResult } from './registry.ts';

/**
 * Remote MCP, Task 7 (spec §5.4): the provider services, on the workspace's own keys. The paid ones (`generate_image`,
 * `generate_video`, `tts`, `sound_effect`, `music`) keep the plugin's protocol and wording: without `confirm` the server's estimate is the
 * answer, for the person to agree to; with `confirm: true` and the `max_usd` they agreed to, the estimate is asked again
 * and the call runs only when it is within it (sent as `confirmedUsd`; the workspace budget gate still applies on the
 * server). A tool never confirms by itself. The files land in the project's Assets.
 */

const P = '/api/w/:ws/projects/:slug';
const GENERATE = `POST ${P}/generate`;

interface Estimate { estimatedUsd: number | null; provider: string; title: string; detail: string; warn?: string }

/** The request the paid tools send: the UI's body of the generate route. */
interface GenerateRequest { kind: 'image' | 'voice' | 'sfx' | 'music' | 'video'; provider: 'openai' | 'elevenlabs' | 'higgsfield'; prompt?: string; text?: string; options: Record<string, unknown> }

type PaidArgs = AtProject & { confirm?: boolean; max_usd?: number };

const assetFiles = async (ctx: McpContext, base: string) => new Set((await ctx.call<{ assets: AssetEntry[] }>('GET', `${base}/assets`)).assets.map((x) => x.file));

/**
 * A paid generation in two steps. Without `confirm` the server's estimate is the answer (with the budget's warning, at 80%
 * or more). With `confirm: true` it needs `max_usd`: the estimate is asked again; higher than `max_usd`, nothing runs and
 * the new estimate is the answer (an error); else `max_usd` is sent as `confirmedUsd`, the job is waited for, and the new
 * library files are listed.
 */
async function generate(ctx: McpContext, a: PaidArgs, req: GenerateRequest): Promise<McpResult> {
  const base = await projectPath(ctx, a);
  const url = `${base}/generate`;
  const est = await ctx.call<Estimate>('POST', url, { ...req, estimate: true });
  const label = est.provider === 'openai' ? 'OpenAI' : est.provider === 'elevenlabs' ? 'ElevenLabs' : est.provider === 'higgsfield' ? 'Higgsfield' : est.provider;
  if (est.estimatedUsd === null) {
    return errorResult(`The cost of this generation (${est.title}) is not known in advance, so it cannot be confirmed from here. Ask the user to run it in the Motion Studio app.`);
  }
  const ask = [
    `This costs about ${usd(est.estimatedUsd)} on the workspace's ${label} key. Ask the user; if they agree, call again with confirm: true and max_usd: ${est.estimatedUsd}.`,
    `${est.title}: ${est.detail}`,
    ...(est.warn ? [`Budget: ${est.warn}`] : []),
  ];
  if (!a.confirm) return textResult(ask.join('\n'));
  if (a.max_usd === undefined) return errorResult(['confirm: true needs the max_usd the user agreed to: nothing was generated.', ...ask].join('\n'));
  if (est.estimatedUsd > a.max_usd) return errorResult([`The cost is above the ${usd(a.max_usd)} the user agreed to: nothing was generated.`, ...ask].join('\n'));
  const before = await assetFiles(ctx, base);
  const { jobId } = await ctx.call<{ jobId: string }>('POST', url, { ...req, confirmedUsd: a.max_usd });
  const { done, job } = await waitForJob(ctx, await workspaceId(ctx, a.workspace), jobId);
  if (!done) return stillRunning(job, `The generation (${usd(est.estimatedUsd)} on the workspace's ${label} key)`);
  if (job.state !== 'succeeded') return jobFailed(job);
  const files = [...await assetFiles(ctx, base)].filter((f) => !before.has(f));
  return textResult([
    `Generated (${usd(est.estimatedUsd)} on the workspace's ${label} key).`,
    files.length ? `New files in Assets:\n${files.map((f) => `- assets/${f}`).join('\n')}` : 'The generated file is in Assets (list_assets).',
    'Copy it into a draft with copy_from_assets to use it.',
  ].join('\n'));
}

const confirmArg = z.boolean().optional().describe('true only after the user agreed to the estimated cost');
const maxUsdArg = z.number().min(0).optional().describe('with confirm: true, the max_usd the estimate answer gave (the cost the user agreed to)');
const nameArg = z.string().max(60).optional().describe('file name (without extension)');
const paidRoutes = routes(GENERATE, `GET ${P}/assets`, JOBS_ROUTE);
const PAID = 'The server runs it on the workspace\'s own provider key. Without confirm it only answers the estimated cost: tell the user the cost and call again with confirm: true and the max_usd the answer gives, only if they agree.';

export function registerServiceTools(add: AddMcpTool): void {
  const at = { workspace: wsArg, project: projectArg };
  add({
    name: 'generate_image',
    description: `Generate an image with OpenAI and add it to the project's Assets. ${PAID}`,
    routes: paidRoutes,
    input: {
      ...at, prompt: z.string(), width: z.number().int(), height: z.number().int(), quality: z.enum(['low', 'medium', 'high', 'auto']).optional(),
      background: z.enum(['transparent', 'opaque', 'auto']).optional(), name: nameArg, confirm: confirmArg, max_usd: maxUsdArg,
    },
    run: async (ctx, a: PaidArgs & { prompt: string; width: number; height: number; quality?: string; background?: string; name?: string }) =>
      generate(ctx, a, { kind: 'image', provider: 'openai', prompt: a.prompt, options: { width: a.width, height: a.height, quality: a.quality, background: a.background, name: a.name } }),
  });

  add({
    name: 'generate_video',
    description: `Generate a video clip with Higgsfield and add it to the project's Assets, from the prompt alone or animating a picture. Models: kling-4.5 (Kling 4.5: careful motion, a cheap 480p-draft to try first); seedance-2.5 (Seedance 2.5: scene audio, set audio: true); minimax-h3 (MiniMax H3: 2K, short clips). A picture from the chat is sent first with upload_link (scope 'library', the default); then pass in image the path upload_status reports for it (assets/…). ${PAID}`,
    routes: paidRoutes,
    input: {
      ...at, model: z.enum(Object.keys(VIDEO_MODELS) as [VideoModel, ...VideoModel[]]), prompt: z.string(),
      image: z.string().optional().describe('the picture to animate (jpeg, png, webp or gif in the Assets), as list_assets or upload_status give it, e.g. assets/generated/x.png'),
      duration_sec: z.number().int().optional(), aspect_ratio: z.enum(VIDEO_ASPECTS).optional(), resolution: z.string().optional().describe('per model: kling-4.5 1080p or 480p-draft; seedance-2.5 480p, 720p or 1080p; minimax-h3 2K'),
      audio: z.boolean().optional().describe('seedance-2.5 only'), name: nameArg, confirm: confirmArg, max_usd: maxUsdArg,
    },
    run: async (ctx, a: PaidArgs & { model: VideoModel; prompt: string; image?: string; duration_sec?: number; aspect_ratio?: string; resolution?: string; audio?: boolean; name?: string }) =>
      generate(ctx, a, { kind: 'video', provider: 'higgsfield', prompt: a.prompt, options: {
        model: a.model, mode: a.image ? 'image' : 'text', image: a.image, durationSec: a.duration_sec, aspectRatio: a.aspect_ratio, resolution: a.resolution,
        ...(VIDEO_MODELS[a.model].audio ? { audio: a.audio } : {}), name: a.name,
      } }),
  });

  add({
    name: 'tts',
    description: `Speak a text (text to speech) and add the audio to the project's Assets. Use list_voices for voice ids. ${PAID}`,
    routes: paidRoutes,
    input: {
      ...at, text: z.string(), provider: z.enum(['openai', 'elevenlabs']).optional().describe('default openai'), voice: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
      instructions: z.string().optional(), format: z.enum(['mp3', 'wav']).optional(), name: nameArg, confirm: confirmArg, max_usd: maxUsdArg,
    },
    run: async (ctx, a: PaidArgs & { text: string; provider?: 'openai' | 'elevenlabs'; voice?: string; instructions?: string; format?: string; name?: string }) =>
      generate(ctx, a, { kind: 'voice', provider: a.provider ?? 'openai', text: a.text, options: { voice: a.voice, instructions: a.instructions, format: a.format, name: a.name } }),
  });

  add({
    name: 'sound_effect',
    description: `Generate a sound effect with ElevenLabs and add it to the project's Assets. ${PAID}`,
    routes: paidRoutes,
    input: {
      ...at, prompt: z.string(), duration_sec: z.number().optional(), loop: z.boolean().optional(), prompt_influence: z.number().optional(), name: nameArg,
      confirm: confirmArg, max_usd: maxUsdArg,
    },
    run: async (ctx, a: PaidArgs & { prompt: string; duration_sec?: number; loop?: boolean; prompt_influence?: number; name?: string }) =>
      generate(ctx, a, { kind: 'sfx', provider: 'elevenlabs', prompt: a.prompt, options: { durationSec: a.duration_sec, loop: a.loop, promptInfluence: a.prompt_influence, name: a.name } }),
  });

  add({
    name: 'music',
    description: `Generate a music track with ElevenLabs and add it to the project's Assets. ${PAID}`,
    routes: paidRoutes,
    input: { ...at, prompt: z.string(), duration_sec: z.number(), instrumental: z.boolean().optional(), name: nameArg, confirm: confirmArg, max_usd: maxUsdArg },
    run: async (ctx, a: PaidArgs & { prompt: string; duration_sec: number; instrumental?: boolean; name?: string }) =>
      generate(ctx, a, { kind: 'music', provider: 'elevenlabs', prompt: a.prompt, options: { durationSec: a.duration_sec, instrumental: a.instrumental, name: a.name } }),
  });

  add({
    name: 'list_voices',
    description: 'The text-to-speech voices of the workspace\'s providers (OpenAI and ElevenLabs), to pick a `voice` for tts. Free.',
    routes: routes('GET /api/w/:ws/voices'),
    input: { workspace: wsArg, search: z.string().max(100).optional(), limit: z.number().int().min(1).max(100).optional() },
    run: async (ctx, a: AtWs & { search?: string; limit?: number }) => {
      const base = await wsPath(ctx, a);
      const lines: string[] = [];
      for (const provider of ['openai', 'elevenlabs'] as const) {
        const q = new URLSearchParams({ provider, ...(a.search ? { q: a.search } : {}) });
        const r = await ctx.call<{ configured: boolean; voices: Array<{ id: string; name: string; labels?: Record<string, string> }> }>('GET', `${base}/voices?${q}`);
        if (!r.configured) {
          lines.push(`${provider}: no key configured in the workspace.`);
          continue;
        }
        const shown = r.voices.slice(0, a.limit ?? 20);
        lines.push(`${provider} (${r.voices.length} voices${shown.length < r.voices.length ? `, first ${shown.length}` : ''}):`);
        for (const v of shown) {
          const labels = Object.values(v.labels ?? {}).join(', ');
          lines.push(`- ${v.id}${v.name !== v.id ? ` "${v.name}"` : ''}${labels ? ` (${labels})` : ''}`);
        }
      }
      return textResult(lines.join('\n'));
    },
  });

  add({
    name: 'stock_search',
    description: 'Search Pexels or Unsplash with the workspace\'s key. Free. Save a result into Assets with stock_download.',
    routes: routes(`POST ${P}/stock/search`),
    input: {
      ...at, provider: z.enum(['pexels', 'unsplash']), query: z.string().min(1).max(200), kind: z.enum(['photo', 'video']).optional(),
      orientation: z.enum(['landscape', 'portrait', 'square']).optional(), limit: z.number().int().min(1).max(20).optional(),
    },
    run: async (ctx, a: AtProject & { provider: 'pexels' | 'unsplash'; query: string; kind?: string; orientation?: string; limit?: number }) => {
      const r = await ctx.call<{ results: Array<{ id: string; kind: string; width: number; height: number; durationSec: number | null; author: string; pageUrl: string }> }>(
        'POST', `${await projectPath(ctx, a)}/stock/search`, { provider: a.provider, query: a.query, kind: a.kind, orientation: a.orientation, limit: a.limit });
      if (!r.results.length) return textResult(`No ${a.provider} results for "${a.query}".`);
      return textResult([`${r.results.length} result(s) on ${a.provider}; pass an id to stock_download:`, ...r.results.map((x) =>
        `- ${x.id}: ${x.kind} ${x.width}x${x.height}${x.durationSec ? ` ${x.durationSec}s` : ''} by ${x.author} ${x.pageUrl}`)].join('\n'));
    },
  });

  add({
    name: 'stock_download',
    description: 'Saves a stock_search result into the project\'s Assets (assets/stock/, with its attribution: keep it). Free.',
    routes: routes(`POST ${P}/stock/download`),
    input: { ...at, provider: z.enum(['pexels', 'unsplash']), id: z.string().min(1).max(100), kind: z.enum(['photo', 'video']).optional() },
    run: async (ctx, a: AtProject & { provider: 'pexels' | 'unsplash'; id: string; kind?: string }) => {
      const r = await ctx.call<{ file: string }>('POST', `${await projectPath(ctx, a)}/stock/download`, { provider: a.provider, id: a.id, kind: a.kind });
      return jsonResult(`Saved ${r.file} into Assets.`, r);
    },
  });
}
