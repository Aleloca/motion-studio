import type { TranscriptionChoice, TranscriptionPending } from '@motion-studio/shared';
import { z } from 'zod';
import { usd } from './common.ts';

/**
 * Remote MCP: the question of a job that waits for its transcription method (a creative's subtitles, a video's analysis) and
 * the person's answer. A paid method is taken only with `confirm: true` and a `max_usd` its cost is within, as the paid
 * services.
 */
export type TranscriptionMethodArg = TranscriptionChoice['choice'];
export const transcriptionMethodArg = z.enum(['whisper', 'openai', 'elevenlabs', 'none']);
export const isPaidMethod = (m: TranscriptionMethodArg | undefined): m is 'openai' | 'elevenlabs' => m === 'openai' || m === 'elevenlabs';

export interface TranscriptionAnswer { method: TranscriptionMethodArg | undefined; confirm?: boolean | undefined; max_usd?: number | undefined }

/** The choices, one a line, worded as the plugin's. `arg`: the tool's argument that takes the method; `none`: what "none" does. */
export function methodLines(p: TranscriptionPending, arg: string, none: string): string[] {
  const w = p.whisper;
  const lines = [
    w.available && w.installed ? `- ${arg} "whisper": free, on the server.` : w.canInstall ? `- ${arg} "whisper": free; the server first downloads its ${w.model} model (${Math.round(w.sizeBytes / 1_000_000)} MB).` : '- whisper is not available on the server.',
  ];
  if (p.openai) lines.push(`- ${arg} "openai": about ${usd(p.openai.costUsd)} on the workspace's OpenAI key (with confirm: true and max_usd: ${p.openai.costUsd}).`);
  if (p.elevenlabs) lines.push(`- ${arg} "elevenlabs": about ${usd(p.elevenlabs.costUsd)} on the workspace's ElevenLabs key (with confirm: true and max_usd: ${p.elevenlabs.costUsd}).`);
  lines.push(`- ${arg} "none": ${none}`);
  if (p.error) lines.push(`The last attempt failed: ${p.error}`);
  return lines;
}

/**
 * Why a paid method cannot be chosen now (null: it can): its cost unknown, not confirmed, or above `max_usd`. `question`: the
 * choices again, for a method that is not among them.
 */
export function paidRefusal(a: TranscriptionAnswer, p: TranscriptionPending, question: string): string | null {
  if (!isPaidMethod(a.method)) return null;
  const cost = p[a.method]?.costUsd;
  if (cost === undefined) return `Method "${a.method}" is not offered for this transcription.\n${question}`;
  const ask = `This costs about ${usd(cost)} on the workspace's ${a.method === 'openai' ? 'OpenAI' : 'ElevenLabs'} key. Ask the user; if they agree, call again with confirm: true and max_usd: ${cost}.`;
  if (!a.confirm) return ask;
  if (a.max_usd === undefined) return `confirm: true needs the max_usd the user agreed to: nothing was transcribed.\n${ask}`;
  if (cost > a.max_usd) return `The cost is above the ${usd(a.max_usd)} the user agreed to: nothing was transcribed.\n${ask}`;
  return null;
}

/** The answer as the transcription-choice routes take it (never remembered; a model download with the size the server offers). */
export const choiceBody = (method: TranscriptionMethodArg, p: TranscriptionPending): Omit<TranscriptionChoice, 'file'> => ({
  choice: method, remember: false, ...(method === 'whisper' && !p.whisper.installed ? { sizeBytes: p.whisper.sizeBytes } : {}),
});
