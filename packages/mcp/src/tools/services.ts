import type { JobSummary, TranscriptionPending } from '@motion-studio/shared';
import { z } from 'zod';
import type { Api } from '../client.ts';
import type { ProjectLink } from '../config.ts';
import type { RegisterTool } from '../index.ts';
import { existingKeeper } from '../lock-keeper.ts';
import { linkedProject, projectPath, pullFolder } from './projects.ts';

/** How a job is waited for: polled every 2 s, for at most 15 min (tests shorten both). */
export const jobWait = { pollMs: 2000, maxMs: 15 * 60_000 };

const enc = encodeURIComponent;
export const workspacePath = (link: Pick<ProjectLink, 'workspaceId'>) => `/api/w/${enc(link.workspaceId)}`;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Thrown by a `during` callback to end the wait with an answer for the person. */
class StopWaiting extends Error {}

/**
 * Waits for a job of the workspace (`GET …/jobs`, found by id) until it succeeds. A failed or cancelled job throws its
 * error. `during` runs on each poll while the job has not ended (it may throw `StopWaiting`).
 */
export async function waitForJob(api: Api, link: Pick<ProjectLink, 'workspaceId'>, jobId: string, during?: (job: JobSummary) => Promise<void>): Promise<JobSummary> {
  const deadline = Date.now() + jobWait.maxMs;
  let missing = 0;
  for (;;) {
    const job = (await api.request<JobSummary[]>('GET', `${workspacePath(link)}/jobs`)).find((j) => j.id === jobId);
    if (!job) {
      if (++missing >= 3) throw new Error('The server no longer lists the job: check the result in the app.');
    } else {
      missing = 0;
      if (job.state === 'succeeded') return job;
      if (job.state === 'failed') throw new Error(`The job failed: ${job.error ?? 'no reason given'}`);
      if (job.state === 'cancelled') throw new Error(`The job was cancelled${job.error ? `: ${job.error}` : ''}.`);
      await during?.(job);
    }
    if (Date.now() >= deadline) throw new Error(`The job is still running after ${Math.round(jobWait.maxMs / 60_000)} minutes: check it in the app, then run pull.`);
    await sleep(jobWait.pollMs);
  }
}

const usd = (x: number) => `$${x < 0.01 ? x.toFixed(4) : x.toFixed(2)}`;

interface Estimate { estimatedUsd: number | null; provider: string; title: string; detail: string; warn?: string }

/** The request the paid tools send: the UI's body of the generate route. */
interface GenerateRequest { kind: 'image' | 'voice' | 'sfx' | 'music'; provider: 'openai' | 'elevenlabs'; prompt?: string; text?: string; options: Record<string, unknown> }

/**
 * A paid generation in two steps. Without `confirm` (or without the `maxUsd` the person agreed to) the server's estimate is
 * the answer (with the budget's warning, at 80% or more), for the person to agree to. With both the estimate is asked
 * again: higher than `maxUsd`, nothing runs and the new estimate is the answer; else `maxUsd` is sent as `confirmedUsd`
 * (the workspace budget gate still applies on the server), the job is waited for, the folder pulled, and the new files
 * under assets/ listed.
 */
async function generate(req: GenerateRequest, confirm: boolean | undefined, maxUsd: number | undefined, projectDir: string | undefined): Promise<string> {
  const { root, link, api } = await linkedProject(projectDir);
  existingKeeper(root)?.touched();
  const url = `${projectPath(link)}/generate`;
  const est = await api.request<Estimate>('POST', url, { ...req, estimate: true });
  const label = est.provider === 'openai' ? 'OpenAI' : est.provider === 'elevenlabs' ? 'ElevenLabs' : est.provider;
  if (est.estimatedUsd === null) {
    throw new Error(`The cost of this generation (${est.title}) is not known in advance, so it cannot be confirmed from Claude Code. Ask the user to run it in the Motion Studio app.`);
  }
  const ask = [
    `This costs about ${usd(est.estimatedUsd)} on the workspace's ${label} key. Ask the user; if they agree, call again with confirm: true and max_usd: ${est.estimatedUsd}.`,
    `${est.title}: ${est.detail}`,
    ...(est.warn ? [`Budget: ${est.warn}`] : []),
  ];
  if (!confirm || maxUsd === undefined) return ask.join('\n');
  if (est.estimatedUsd > maxUsd) return [`The cost went up since the user agreed to ${usd(maxUsd)}: nothing was generated.`, ...ask].join('\n');
  const { jobId } = await api.request<{ jobId: string }>('POST', url, { ...req, confirmedUsd: maxUsd });
  await waitForJob(api, link, jobId);
  const { text, changed } = await pullFolder(projectDir);
  const files = changed.filter((f) => f.startsWith('assets/'));
  return [`Generated (${usd(est.estimatedUsd)} on the workspace's ${label} key).`, files.length ? `New files:\n${files.map((f) => `- ${f}`).join('\n')}` : 'The generated file is in assets/ (see the library in the app).', '', text].join('\n');
}

const confirmArg = z.boolean().optional().describe('true only after the user agreed to the estimated cost');
const maxUsdArg = z.number().min(0).optional().describe('with confirm: true, the max_usd the estimate answer gave (the cost the user agreed to)');
const nameArg = z.string().max(60).optional().describe('file name (without extension)');
const dirArg = z.string().optional();

/** The files a subtitles job made, from what the pull changed. */
const isSubtitleFile = (f: string) => /subtitle/i.test(f) || /\.(srt|vtt)$/i.test(f);

function pendingText(creative: string, p: TranscriptionPending): string {
  const w = p.whisper;
  const lines = [
    `Subtitles for ${creative} need a transcription method, and the workspace has none set. Ask the user which one, then call start_subtitles again with the same arguments and method:`,
    w.available && w.installed ? '- method "whisper": free, on the server.' : w.canInstall ? `- method "whisper": free; the server first downloads its ${w.model} model (${Math.round(w.sizeBytes / 1_000_000)} MB).` : '- whisper is not available on the server.',
  ];
  if (p.openai) lines.push(`- method "openai": about ${usd(p.openai.costUsd)} on the workspace's OpenAI key.`);
  if (p.elevenlabs) lines.push(`- method "elevenlabs": about ${usd(p.elevenlabs.costUsd)} on the workspace's ElevenLabs key.`);
  lines.push('- method "none": stop, no subtitles.');
  if (p.error) lines.push(`The last attempt failed: ${p.error}`);
  return lines.join('\n');
}

export function registerServiceTools(registerTool: RegisterTool): void {
  const paid = 'The server runs it on the workspace\'s own provider key. Without confirm it only answers the estimated cost: tell the user the cost and call again with confirm: true and the max_usd the answer gives, only if they agree.';
  registerTool(
    'generate_image',
    {
      title: 'Generate an image (paid)',
      description: `Generate an image with OpenAI and add it to the project's assets/. ${paid}`,
      inputSchema: {
        prompt: z.string(), width: z.number().int(), height: z.number().int(), quality: z.enum(['low', 'medium', 'high', 'auto']).optional(),
        background: z.enum(['transparent', 'opaque', 'auto']).optional(), name: nameArg, confirm: confirmArg, max_usd: maxUsdArg, project_dir: dirArg,
      },
    },
    async ({ prompt, width, height, quality, background, name, confirm, max_usd, project_dir }) =>
      generate({ kind: 'image', provider: 'openai', prompt, options: { width, height, quality, background, name } }, confirm, max_usd, project_dir),
  );

  registerTool(
    'tts',
    {
      title: 'Generate a voice-over (paid)',
      description: `Speak a text (text to speech) and add the audio to the project's assets/. Use list_voices for voice ids. ${paid}`,
      inputSchema: {
        text: z.string(), provider: z.enum(['openai', 'elevenlabs']).optional().describe('default openai'), voice: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(), instructions: z.string().optional(),
        format: z.enum(['mp3', 'wav']).optional(), name: nameArg, confirm: confirmArg, max_usd: maxUsdArg, project_dir: dirArg,
      },
    },
    async ({ text, provider, voice, instructions, format, name, confirm, max_usd, project_dir }) =>
      generate({ kind: 'voice', provider: provider ?? 'openai', text, options: { voice, instructions, format, name } }, confirm, max_usd, project_dir),
  );

  registerTool(
    'sound_effect',
    {
      title: 'Generate a sound effect (paid)',
      description: `Generate a sound effect with ElevenLabs and add it to the project's assets/. ${paid}`,
      inputSchema: {
        prompt: z.string(), durationSec: z.number().optional(), loop: z.boolean().optional(), promptInfluence: z.number().optional(), name: nameArg, confirm: confirmArg, max_usd: maxUsdArg, project_dir: dirArg,
      },
    },
    async ({ prompt, durationSec, loop, promptInfluence, name, confirm, max_usd, project_dir }) =>
      generate({ kind: 'sfx', provider: 'elevenlabs', prompt, options: { durationSec, loop, promptInfluence, name } }, confirm, max_usd, project_dir),
  );

  registerTool(
    'music',
    {
      title: 'Generate music (paid)',
      description: `Generate a music track with ElevenLabs and add it to the project's assets/. ${paid}`,
      inputSchema: { prompt: z.string(), durationSec: z.number(), instrumental: z.boolean().optional(), name: nameArg, confirm: confirmArg, max_usd: maxUsdArg, project_dir: dirArg },
    },
    async ({ prompt, durationSec, instrumental, name, confirm, max_usd, project_dir }) =>
      generate({ kind: 'music', provider: 'elevenlabs', prompt, options: { durationSec, instrumental, name } }, confirm, max_usd, project_dir),
  );

  registerTool(
    'list_voices',
    {
      title: 'List the voices',
      description: 'The text-to-speech voices of the workspace\'s providers (OpenAI and ElevenLabs), to pick a `voice` for tts. Free.',
      inputSchema: { search: z.string().max(100).optional(), limit: z.number().int().min(1).max(100).optional(), project_dir: dirArg },
    },
    async ({ search, limit, project_dir }) => {
      const { link, api } = await linkedProject(project_dir);
      const lines: string[] = [];
      for (const provider of ['openai', 'elevenlabs'] as const) {
        const q = new URLSearchParams({ provider, ...(search ? { q: search } : {}) });
        const r = await api.request<{ configured: boolean; voices: Array<{ id: string; name: string; labels?: Record<string, string> }> }>('GET', `${workspacePath(link)}/voices?${q}`);
        if (!r.configured) {
          lines.push(`${provider}: no key configured in the workspace.`);
          continue;
        }
        const shown = r.voices.slice(0, limit ?? 20);
        lines.push(`${provider} (${r.voices.length} voices${shown.length < r.voices.length ? `, first ${shown.length}` : ''}):`);
        for (const v of shown) {
          const labels = Object.values(v.labels ?? {}).join(', ');
          lines.push(`- ${v.id}${v.name !== v.id ? ` "${v.name}"` : ''}${labels ? ` (${labels})` : ''}`);
        }
      }
      return lines.join('\n');
    },
  );

  registerTool(
    'stock_search',
    {
      title: 'Search stock photos and videos',
      description: 'Search Pexels or Unsplash with the workspace\'s key. Free. Download a result with stock_download.',
      inputSchema: {
        provider: z.enum(['pexels', 'unsplash']), query: z.string().min(1).max(200), kind: z.enum(['photo', 'video']).optional(),
        orientation: z.enum(['landscape', 'portrait', 'square']).optional(), limit: z.number().int().min(1).max(20).optional(), project_dir: dirArg,
      },
    },
    async ({ provider, query, kind, orientation, limit, project_dir }) => {
      const { link, api } = await linkedProject(project_dir);
      const r = await api.request<{ results: Array<{ id: string; kind: string; width: number; height: number; durationSec: number | null; author: string; pageUrl: string }> }>(
        'POST', `${projectPath(link)}/stock/search`, { provider, query, kind, orientation, limit });
      if (!r.results.length) return `No ${provider} results for "${query}".`;
      return [`${r.results.length} result(s) on ${provider}; pass an id to stock_download:`, ...r.results.map((x) =>
        `- ${x.id}: ${x.kind} ${x.width}x${x.height}${x.durationSec ? ` ${x.durationSec}s` : ''} by ${x.author} ${x.pageUrl}`)].join('\n');
    },
  );

  registerTool(
    'stock_download',
    {
      title: 'Download a stock photo or video',
      description: 'Save a stock_search result into the project\'s assets/stock/ (with its attribution), then pull it into this folder. Free.',
      inputSchema: { provider: z.enum(['pexels', 'unsplash']), id: z.string().min(1).max(100), kind: z.enum(['photo', 'video']).optional(), project_dir: dirArg },
    },
    async ({ provider, id, kind, project_dir }) => {
      const { root, link, api } = await linkedProject(project_dir);
      existingKeeper(root)?.touched();
      const { file } = await api.request<{ file: string }>('POST', `${projectPath(link)}/stock/download`, { provider, id, kind });
      return [`Saved ${file}.`, '', (await pullFolder(project_dir)).text].join('\n');
    },
  );

  registerTool(
    'fonts_fetch',
    {
      title: 'Add a Google font to the brand',
      description: 'Download a Google Fonts family into the project\'s assets/ and add it to the brand kit, then pull it into this folder. Free.',
      inputSchema: {
        family: z.string().min(1).max(60), weights: z.array(z.number().int().min(100).max(900)).min(1).max(9).optional().describe('default 400 and 700'),
        italic: z.boolean().optional(), project_dir: dirArg,
      },
    },
    async ({ family, weights, italic, project_dir }) => {
      const { root, link, api } = await linkedProject(project_dir);
      existingKeeper(root)?.touched();
      const r = await api.request<{ files: string[]; updated: boolean }>('POST', `${projectPath(link)}/brand/fonts/google`, {
        family, weights: weights ?? [400, 700], italic: italic ?? false, role: 'other',
      });
      return [`${r.updated ? 'Updated' : 'Added'} ${family} (${r.files.join(', ')}) in the brand kit.`, '', (await pullFolder(project_dir)).text].join('\n');
    },
  );

  registerTool(
    'start_subtitles',
    {
      title: 'Make the subtitles of a creative',
      description:
        'Transcribe the latest version\'s speech into subtitle files (.srt/.vtt) with the workspace\'s transcription method, wait for it, then pull. When the workspace has no method set the answer lists the choices (some cost money): ask the user, then call again with `method`.',
      inputSchema: {
        creative: z.string().describe('the creative\'s slug'), mode: z.enum(['new', 'retime']).optional().describe('retime redoes the times of an existing set'),
        lang: z.string().optional().describe('the subtitles\' language tag (e.g. it, en)'), method: z.enum(['whisper', 'openai', 'elevenlabs', 'none']).optional().describe('the transcription method the user chose'), project_dir: dirArg,
      },
    },
    async ({ creative, mode, lang, method, project_dir }) => {
      const { root, link, api } = await linkedProject(project_dir);
      existingKeeper(root)?.touched();
      const url = `${projectPath(link)}/creatives/${enc(creative)}/subtitles`;
      const { job } = await api.request<{ job: JobSummary }>('POST', url, { mode, lang });
      let chosen = false;
      try {
        await waitForJob(api, link, job.id, async () => {
          const { pending } = await api.request<{ pending: TranscriptionPending | null }>('GET', url);
          if (!pending) return;
          if (!method) {
            // The job would wait for ever: stopped, and started again with the person's choice.
            await api.request('POST', `${workspacePath(link)}/jobs/${enc(job.id)}/cancel`).catch(() => {});
            throw new StopWaiting(pendingText(creative, pending));
          }
          if (chosen) {
            // A choice that could not be carried out (e.g. a model download failed) keeps the dialog, with its error.
            if (pending.error) {
              await api.request('POST', `${workspacePath(link)}/jobs/${enc(job.id)}/cancel`).catch(() => {});
              throw new StopWaiting(`The transcription could not start: ${pending.error}`);
            }
            return;
          }
          chosen = true;
          await api.request('POST', `${url}/transcription-choice`, {
            choice: method, remember: false, ...(method === 'whisper' && !pending.whisper.installed ? { sizeBytes: pending.whisper.sizeBytes } : {}),
          });
          if (method === 'none') throw new StopWaiting('Stopped: no subtitles were made.');
        });
      } catch (e) {
        if (e instanceof StopWaiting) return e.message;
        throw e;
      }
      const { text, changed } = await pullFolder(project_dir);
      const files = changed.filter(isSubtitleFile);
      return [`Subtitles done for ${creative}.`, files.length ? `Files:\n${files.map((f) => `- ${f}`).join('\n')}` : 'The subtitle files are under creatives/' + creative + '/ (see the pull below).', '', text].join('\n');
    },
  );
}
