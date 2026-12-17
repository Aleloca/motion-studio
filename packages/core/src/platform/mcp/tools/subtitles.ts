import type { JobSummary, SubtitleSet, SubtitlesSummary, TranscriptionPending } from '@motion-studio/shared';
import { z } from 'zod';
import { workspaceId } from './account.ts';
import { creativeArg, creativePath, jsonResult, projectArg, routes, usd, wsArg, type AtCreative } from './common.ts';
import { jobFailed, jobWait, JOBS_ROUTE, stillRunning, waitForJob } from './jobs.ts';
import { errorResult, textResult, type AddMcpTool, type McpContext, type McpResult } from './registry.ts';

/**
 * Remote MCP, Task 7 (spec §5.4): a creative's subtitles. `start_subtitles` transcribes the latest version's speech with the
 * workspace's method; when none is set, the job asks which one (some cost money): the tool answers the choices, and the
 * person's choice comes back as `method` (a paid one with `confirm: true` and `max_usd`, as the paid services). The sets are
 * read and edited by language; an edit names the set's `hash` it read, so a colleague's change is never overwritten.
 */

const C = '/api/w/:ws/projects/:slug/creatives/:c';
const S = `${C}/subtitles`;
const langArg = z.string().min(2).max(40).describe('the subtitles\' language tag, e.g. it, en');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Method = 'whisper' | 'openai' | 'elevenlabs' | 'none';
type StartArgs = AtCreative & { mode?: 'new' | 'retime'; lang?: string; method?: Method; confirm?: boolean; max_usd?: number };

/** The choices of a transcription that waits for one, worded as the plugin's. */
function pendingText(creative: string, p: TranscriptionPending): string {
  const w = p.whisper;
  const lines = [
    `Subtitles for ${creative} need a transcription method, and the workspace has none set. Ask the user which one, then call start_subtitles again with the same arguments and method:`,
    w.available && w.installed ? '- method "whisper": free, on the server.' : w.canInstall ? `- method "whisper": free; the server first downloads its ${w.model} model (${Math.round(w.sizeBytes / 1_000_000)} MB).` : '- whisper is not available on the server.',
  ];
  if (p.openai) lines.push(`- method "openai": about ${usd(p.openai.costUsd)} on the workspace's OpenAI key (with confirm: true and max_usd: ${p.openai.costUsd}).`);
  if (p.elevenlabs) lines.push(`- method "elevenlabs": about ${usd(p.elevenlabs.costUsd)} on the workspace's ElevenLabs key (with confirm: true and max_usd: ${p.elevenlabs.costUsd}).`);
  lines.push('- method "none": stop, no subtitles.');
  if (p.error) lines.push(`The last attempt failed: ${p.error}`);
  return lines.join('\n');
}

/** Why a paid method cannot be chosen now (null: it can): its cost unknown, not confirmed, or above `max_usd`. */
function paidRefusal(a: StartArgs, p: TranscriptionPending): string | null {
  if (a.method !== 'openai' && a.method !== 'elevenlabs') return null;
  const cost = p[a.method]?.costUsd;
  if (cost === undefined) return `Method "${a.method}" is not offered for this transcription.\n${pendingText(a.creative, p)}`;
  const ask = `This costs about ${usd(cost)} on the workspace's ${a.method === 'openai' ? 'OpenAI' : 'ElevenLabs'} key. Ask the user; if they agree, call again with confirm: true and max_usd: ${cost}.`;
  if (!a.confirm) return ask;
  if (a.max_usd === undefined) return `confirm: true needs the max_usd the user agreed to: nothing was transcribed.\n${ask}`;
  if (cost > a.max_usd) return `The cost is above the ${usd(a.max_usd)} the user agreed to: nothing was transcribed.\n${ask}`;
  return null;
}

async function startSubtitles(ctx: McpContext, a: StartArgs): Promise<McpResult> {
  const ws = await workspaceId(ctx, a.workspace);
  const url = `${await creativePath(ctx, a)}/subtitles`;
  const cancel = (job: JobSummary) => ctx.call('POST', `/api/w/${encodeURIComponent(ws)}/jobs/${encodeURIComponent(job.id)}/cancel`).catch(() => {});
  const { job } = await ctx.call<{ job: JobSummary }>('POST', url, { ...(a.mode ? { mode: a.mode } : {}), ...(a.lang ? { lang: a.lang } : {}) });
  const deadline = Date.now() + jobWait.maxMs;
  let chosen = false;
  for (;;) {
    const now = await waitForJob(ctx, ws, job.id, 0);
    if (now.done) {
      if (now.job.state !== 'succeeded') return jobFailed(now.job);
      const { sets } = await ctx.call<{ sets: SubtitlesSummary[] }>('GET', url);
      return jsonResult(`Subtitles done for ${a.creative}. Read a language with get_subtitles.`, sets.map((s) => ({ lang: s.lang, hash: s.hash })));
    }
    const { pending } = await ctx.call<{ pending: TranscriptionPending | null }>('GET', url);
    if (pending) {
      // The job would wait for ever: stopped when nobody chose yet, or when the choice cannot be honoured (it is asked again).
      if (!a.method) { await cancel(job); return textResult(pendingText(a.creative, pending)); }
      if (chosen) {
        if (pending.error) { await cancel(job); return errorResult(`The transcription could not start: ${pending.error}`); }
      } else {
        const refused = paidRefusal(a, pending);
        if (refused) { await cancel(job); return (a.confirm ? errorResult : textResult)(refused); }
        chosen = true;
        await ctx.call('POST', `${url}/transcription-choice`, {
          choice: a.method, remember: false, ...(a.method === 'whisper' && !pending.whisper.installed ? { sizeBytes: pending.whisper.sizeBytes } : {}),
        });
        if (a.method === 'none') return textResult('Stopped: no subtitles were made.');
      }
    }
    if (Date.now() >= deadline) return stillRunning(now.job, `The subtitles of ${a.creative}`);
    await sleep(Math.min(jobWait.pollMs, Math.max(0, deadline - Date.now())));
  }
}

export function registerSubtitleTools(add: AddMcpTool): void {
  const at = { workspace: wsArg, project: projectArg, creative: creativeArg };
  add({
    name: 'start_subtitles',
    description: 'Transcribes the latest version\'s speech into subtitles with the workspace\'s transcription method. When none is set, the answer lists the choices (some cost money): '
      + 'ask the user, then call again with `method` (a paid one also with confirm: true and the max_usd the choices gave, only after they agree).',
    routes: routes(`POST ${S}`, `GET ${S}`, `POST ${S}/transcription-choice`, JOBS_ROUTE, 'POST /api/w/:ws/jobs/:id/cancel'),
    input: {
      ...at, mode: z.enum(['new', 'retime']).optional().describe('retime redoes the times of an existing set'), lang: langArg.optional(),
      method: z.enum(['whisper', 'openai', 'elevenlabs', 'none']).optional().describe('the transcription method the user chose'),
      confirm: z.boolean().optional().describe('for a paid method: true only after the user agreed to its cost'),
      max_usd: z.number().min(0).optional().describe('with confirm: true, the cost the user agreed to'),
    },
    run: startSubtitles,
  });

  add({
    name: 'get_subtitles',
    description: 'A creative\'s subtitles: without `lang` the list of languages; with `lang` that language\'s cues (id, start and end in ms, text) and the `hash` to pass to update_subtitles.',
    routes: routes(`GET ${S}`, `GET ${S}/:lang`),
    input: { ...at, lang: langArg.optional() },
    run: async (ctx, a: AtCreative & { lang?: string }) => {
      const url = `${await creativePath(ctx, a)}/subtitles`;
      if (a.lang === undefined) {
        const r = await ctx.call<{ sets: SubtitlesSummary[]; job: JobSummary | null }>('GET', url);
        return jsonResult(r.sets.length ? `${a.creative} has subtitles in ${r.sets.map((s) => s.lang).join(', ')}.` : `${a.creative} has no subtitles yet.`,
          { sets: r.sets, ...(r.job ? { running: r.job.id } : {}) });
      }
      const r = await ctx.call<{ set: SubtitleSet; hash: string }>('GET', `${url}/${encodeURIComponent(a.lang)}`);
      return jsonResult(`Subtitles of ${a.creative} in ${a.lang} (${r.set.cues.length} cues, timed on v${r.set.timing.version}).`, {
        hash: r.hash, origin: r.set.origin, cues: r.set.cues.map((c) => ({ id: c.id, start: c.start, end: c.end, text: c.text })),
      });
    },
  });

  add({
    name: 'update_subtitles',
    description: 'Replaces the cues of one language (the whole list: id, start, end in ms, text). Pass the `hash` get_subtitles gave: if the set changed since, nothing is saved; read it again.',
    routes: routes(`PUT ${S}/:lang`),
    input: {
      ...at, lang: langArg, hash: z.string().regex(/^[0-9a-f]{64}$/),
      cues: z.array(z.object({ id: z.string(), start: z.number().int().min(0), end: z.number().int().min(0), text: z.string() })).max(5000),
    },
    run: async (ctx, a: AtCreative & { lang: string; hash: string; cues: Array<{ id: string; start: number; end: number; text: string }> }) => {
      const r = await ctx.call<{ hash?: string }>('PUT', `${await creativePath(ctx, a)}/subtitles/${encodeURIComponent(a.lang)}`, { baseHash: a.hash, cues: a.cues });
      return jsonResult(`Saved the ${a.lang} subtitles.`, r);
    },
  });

  add({
    name: 'mark_subtitles_timing_checked',
    description: 'Marks a language\'s subtitle timing as checked by the person (after the video changed). Pass the set\'s `hash` from get_subtitles.',
    routes: routes(`POST ${S}/:lang/timing-checked`),
    input: { ...at, lang: langArg, hash: z.string().regex(/^[0-9a-f]{64}$/) },
    run: async (ctx, a: AtCreative & { lang: string; hash: string }) => {
      const r = await ctx.call('POST', `${await creativePath(ctx, a)}/subtitles/${encodeURIComponent(a.lang)}/timing-checked`, { baseHash: a.hash });
      return jsonResult(`The ${a.lang} timing is marked as checked.`, r);
    },
  });
}
