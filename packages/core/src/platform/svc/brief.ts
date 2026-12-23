import { BRIEF_TEXT_MAX, instanceIdOf, MAX_INSTANCES, type Brief } from '@motion-studio/shared';
import { z } from 'zod';
import { SvcError } from './errors.ts';

/**
 * Service API (spec §4, "Kinds and formats", "Carousel", "Reel and story"): a client's creative request becomes the core's
 * creative body. The client names a kind and a format; the brief, the slides or scenes and the caption become the brief's
 * text the agent reads; a carousel is one format instance per slide, in slide order.
 */

export const SVC_CREATIVE_KINDS = ['carousel', 'single', 'story', 'reel'] as const;
export type SvcCreativeKind = (typeof SVC_CREATIVE_KINDS)[number];

/** The formats each kind takes; the first is the default. */
export const SVC_KIND_FORMATS: Record<SvcCreativeKind, readonly string[]> = {
  carousel: ['instagram-post-4x5', 'instagram-post-1x1', 'facebook-feed-4x5', 'facebook-feed-1x1'],
  single: ['instagram-post-4x5', 'instagram-post-1x1', 'facebook-feed-4x5', 'facebook-feed-1x1'],
  story: ['instagram-reel-9x16', 'facebook-story-9x16'],
  reel: ['instagram-reel-9x16', 'facebook-story-9x16'],
};

/**
 * Carousels, single graphics and stories are still images (a reel is the only video). The client's Instagram post and
 * Facebook feed names map to the catalog's still presets of the same pixel size (`instagram-image-*`), and its story names
 * to `instagram-story-image-9x16`; the creative's formats are instances of those, and the brief asks for stills (duration 0),
 * which export as png. The creative keeps reporting the client's own format name.
 */
const STILL_PRESETS: Record<string, string> = {
  'instagram-post-4x5': 'instagram-image-4x5', 'instagram-post-1x1': 'instagram-image-1x1',
  'facebook-feed-4x5': 'instagram-image-4x5', 'facebook-feed-1x1': 'instagram-image-1x1',
};
const STORY_STILL_PRESET = 'instagram-story-image-9x16';
const STILL_NOTE = 'Every format of this creative is a still image: each composition has "duration": 0, no scenes and no animation.';

const id = z.string().min(1).max(100);
const slideSchema = z.object({
  title: z.string().trim().max(300).optional(),
  text: z.string().max(5000).optional(),
  assetIds: z.array(id).max(20).optional(),
}).strict();
const sceneSchema = z.object({
  title: z.string().trim().max(300).optional(),
  text: z.string().max(5000).optional(),
  note: z.string().max(2000).optional(),
}).strict();

/** The body of `POST /projects/:p/creatives`. Slides above 20 pass here and are refused by `svcCreativeBody`, with the limit named. */
export const svcCreativeInput = z.object({
  externalRef: z.string().trim().min(1).max(200),
  kind: z.enum(SVC_CREATIVE_KINDS),
  format: z.string().min(1).max(100).optional(),
  brief: z.string().trim().min(1).max(20_000),
  slides: z.array(slideSchema).min(1).max(100).optional(),
  scenes: z.array(sceneSchema).min(1).max(50).optional(),
  caption: z.string().max(5000).optional(),
  assetIds: z.array(id).max(50).optional(),
  maxUsd: z.number().positive().max(10_000).optional(),
}).strict();
export type SvcCreativeInput = z.infer<typeof svcCreativeInput>;

/** What the core's `POST …/creatives` takes from the façade. */
export interface CreativeCreateBody {
  title: string;
  brief: Pick<Brief, 'goal' | 'message' | 'formats' | 'formatLabels' | 'durationSec' | 'assets' | 'notes' | 'links'>;
  generate: true;
}

const invalid = (message: string) => new SvcError(400, 'invalid-request', message);
const TITLE_MAX = 80;

/** The creative's title: the brief's first line, cut at 80 characters. */
function titleOf(brief: string): string {
  const line = brief.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? brief.trim();
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1).trimEnd()}…` : line;
}

/**
 * The core's creative body for a client's request. `assetFiles` maps the client's asset ids of this project to their file
 * (inside `assets/`). Throws `invalid-request` (a wrong kind and format pairing, slides or scenes on the wrong kind, more
 * than 20 slides, a brief too long) or `not-found` (an asset id that is not in `assetFiles`).
 */
export function svcCreativeBody(input: SvcCreativeInput, assetFiles: ReadonlyMap<string, string>): CreativeCreateBody {
  const allowed = SVC_KIND_FORMATS[input.kind];
  const format = input.format ?? allowed[0]!;
  if (!allowed.includes(format)) throw invalid(`format: ${format} is not a ${input.kind} format (one of ${allowed.join(', ')}).`);
  if (input.slides && input.kind !== 'carousel') throw invalid('slides: only a carousel has slides.');
  if (input.scenes && input.kind !== 'story' && input.kind !== 'reel') throw invalid('scenes: only a story or a reel has scenes.');
  if (input.kind === 'carousel' && !input.slides) throw invalid('slides: a carousel needs at least one slide.');
  const slides = input.slides ?? [];
  if (slides.length > MAX_INSTANCES) throw invalid(`slides: a carousel has at most ${MAX_INSTANCES} slides.`);

  const fileOf = (assetId: string): string => {
    const file = assetFiles.get(assetId);
    if (file === undefined) throw new SvcError(404, 'not-found', 'Not found.');
    return `assets/${file}`;
  };
  const assets: string[] = [];
  const use = (ids: readonly string[] | undefined): string[] => {
    const files = (ids ?? []).map(fileOf);
    for (const f of files) if (!assets.includes(f)) assets.push(f);
    return files;
  };
  use(input.assetIds);

  const preset = input.kind === 'story' ? STORY_STILL_PRESET : STILL_PRESETS[format] ?? format;
  const still = preset !== format;
  const formats = input.kind === 'carousel' ? slides.map((_, i) => instanceIdOf(preset, i + 1)) : [preset];
  const formatLabels = input.kind === 'carousel' ? Object.fromEntries(formats.map((f, i) => [f, `Slide ${i + 1}`])) : undefined;

  const parts: string[] = [];
  if (input.kind === 'carousel') {
    parts.push(`A carousel of ${slides.length} slide${slides.length === 1 ? '' : 's'}: slide i is format i, in this order. Treat the slides as one series with a shared look.`);
    slides.forEach((s, i) => {
      const files = use(s.assetIds);
      parts.push([
        `Slide ${i + 1} (format ${formats[i]})`,
        ...(s.title ? [`Title: ${s.title}`] : []), ...(s.text ? [`Text: ${s.text}`] : []), ...(files.length ? [`Assets: ${files.join(', ')}`] : []),
      ].join('\n'));
    });
  } else if (input.kind === 'single') {
    parts.push('A single image post.');
  } else if (input.kind === 'story') {
    parts.push('A story: a single still image.');
  } else {
    parts.push('A reel: a video composition.');
  }
  if (still) parts.push(STILL_NOTE);
  if (input.scenes) {
    parts.push(['Script (scenes in order):', ...input.scenes.map((s, i) => [
      `Scene ${i + 1}${s.title ? `: ${s.title}` : ''}`, ...(s.text ? [`Text: ${s.text}`] : []), ...(s.note ? [`Note: ${s.note}`] : []),
    ].join('\n'))].join('\n\n'));
  }
  if (input.caption) parts.push(`Caption (published beside the post, never drawn on it):\n${input.caption}`);
  const notes = parts.join('\n\n');
  if (input.brief.length + notes.length > BRIEF_TEXT_MAX) throw invalid(`The brief, slides, scenes and caption together are longer than ${BRIEF_TEXT_MAX} characters.`);

  return {
    title: titleOf(input.brief),
    brief: { goal: input.brief, message: '', formats, ...(formatLabels ? { formatLabels } : {}), durationSec: null, assets, notes, links: {} },
    generate: true,
  };
}
