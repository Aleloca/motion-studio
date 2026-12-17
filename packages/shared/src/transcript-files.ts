import { toSrt, toVtt } from './subtitles/format.ts';
import type { SubtitleCue } from './subtitles/schema.ts';

/**
 * A video analysis's transcript as the files a person downloads (video analysis through the remote MCP): plain text, SRT and
 * VTT. The words come from the video, or from an edited analysis, so nothing in them may break a file's structure.
 */
export type TranscriptLine = { from: number; to: number; text: string };

/** The length (ms) of a line that does not end after it starts. */
const MIN_CUE_MS = 500;

/** The text as one cue's: its lines kept, no blank one (it would end the cue), no `-->` (it would read as a timing line). */
const cueText = (text: string) => text.split(/[\r\n\u2028\u2029]+/).map((l) => l.trim()).filter(Boolean).join('\n').replace(/-{2,}>/g, '→');

function cues(lines: ReadonlyArray<TranscriptLine>): SubtitleCue[] {
  return lines.map((l, i) => {
    const start = Math.round(l.from * 1000), end = Math.round(l.to * 1000);
    return { id: `l${i}`, start, end: end > start ? end : start + MIN_CUE_MS, text: cueText(l.text) };
  }).filter((c) => c.text !== '');
}

/** The words alone, one line of speech per line. */
export const transcriptTxt = (lines: ReadonlyArray<TranscriptLine>): string =>
  lines.map((l) => l.text.replace(/\s+/g, ' ').trim()).filter(Boolean).map((l) => `${l}\n`).join('');

export const transcriptSrt = (lines: ReadonlyArray<TranscriptLine>): string => toSrt(cues(lines), { durationMs: Infinity });

export const transcriptVtt = (lines: ReadonlyArray<TranscriptLine>): string => toVtt(cues(lines), { durationMs: Infinity });
