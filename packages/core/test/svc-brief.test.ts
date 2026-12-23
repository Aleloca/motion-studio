/**
 * Service API phase 1, Task 5 (spec §4, "Kinds and formats", "Carousel"): a client's creative request becomes the core's
 * creative body. A carousel is one format instance per slide, in slide order; wrong pairings and unknown assets are refused.
 */
import { describe, expect, it } from 'vitest';
import { briefWriteSchema, MAX_INSTANCES } from '@motion-studio/shared';
import { svcCreativeBody, svcCreativeInput, type SvcCreativeInput } from '../src/platform/svc/brief.ts';
import { parseVersionId, versionIdOf } from '../src/platform/svc/routes-creatives.ts';
import { SvcError } from '../src/platform/svc/errors.ts';

const assets = new Map([['a_logo', 'logo.png'], ['a_photo', 'photos/shop.jpg']]);
const input = (o: Record<string, unknown>): SvcCreativeInput => svcCreativeInput.parse({ externalRef: 'c-1', kind: 'single', brief: 'Spring sale: 20% off every bike', ...o });
const refusal = (fn: () => unknown): SvcError => {
  try { fn(); } catch (err) { if (err instanceof SvcError) return err; throw err; }
  throw new Error('not refused');
};

describe('svcCreativeBody', () => {
  it('a carousel of 3 slides on instagram-post-4x5 has 3 formats: the preset, then two instances of it, in slide order', () => {
    const body = svcCreativeBody(input({
      kind: 'carousel', format: 'instagram-post-4x5', assetIds: ['a_logo'],
      slides: [{ title: 'Spring', text: 'Ride more', assetIds: ['a_photo'] }, { title: 'Sale' }, { title: 'Shop now', text: 'Link in bio' }],
      caption: 'Our spring sale is on',
    }), assets);
    expect(body.brief.formats).toEqual(['instagram-image-4x5', 'instagram-image-4x5@2', 'instagram-image-4x5@3']);
    expect(body.brief.formatLabels).toEqual({ 'instagram-image-4x5': 'Slide 1', 'instagram-image-4x5@2': 'Slide 2', 'instagram-image-4x5@3': 'Slide 3' });
    expect(body.brief.assets).toEqual(['assets/logo.png', 'assets/photos/shop.jpg']);
    expect(body.brief.goal).toBe('Spring sale: 20% off every bike');
    expect(body.generate).toBe(true);
    // Slide i is told as format i, one series with a shared look; the caption is not drawn.
    const notes = body.brief.notes;
    expect(notes).toContain('Slide 1 (format instagram-image-4x5)');
    expect(notes).toContain('Slide 3 (format instagram-image-4x5@3)');
    expect(notes).toMatch(/one series with a shared look/);
    expect(notes).toContain('Assets: assets/photos/shop.jpg');
    expect(notes).toContain('Our spring sale is on');
    expect(notes.indexOf('Slide 1')).toBeLessThan(notes.indexOf('Slide 2'));
    // The core takes it as it is.
    expect(briefWriteSchema.safeParse(body.brief).success).toBe(true);
  });

  it('formats default by kind: still image presets for single, carousel and story; the reel keeps its video preset', () => {
    expect(svcCreativeBody(input({ kind: 'single' }), assets).brief.formats).toEqual(['instagram-image-4x5']);
    expect(svcCreativeBody(input({ kind: 'carousel', slides: [{ title: 'a' }, { title: 'b' }] }), assets).brief.formats).toEqual(['instagram-image-4x5', 'instagram-image-4x5@2']);
    expect(svcCreativeBody(input({ kind: 'story' }), assets).brief.formats).toEqual(['instagram-story-image-9x16']);
    const reel = svcCreativeBody(input({ kind: 'reel', format: 'facebook-story-9x16', scenes: [{ title: 'Open', text: 'A bike', note: 'slow zoom' }, { title: 'Close' }] }), assets);
    expect(reel.brief.formats).toEqual(['facebook-story-9x16']);
    expect(reel.brief.notes).toContain('Scene 1: Open');
    expect(reel.brief.notes).toContain('Note: slow zoom');
    expect(svcCreativeBody(input({ kind: 'single', format: 'facebook-feed-1x1' }), assets).brief.formats).toEqual(['instagram-image-1x1']);
  });

  it('a wrong pairing is invalid: reel with instagram-post-4x5, single with the reel format, an unknown format', () => {
    for (const o of [{ kind: 'reel', format: 'instagram-post-4x5' }, { kind: 'single', format: 'instagram-reel-9x16' }, { kind: 'carousel', format: 'youtube-16x9', slides: [{ title: 'x' }] }] as const) {
      const e = refusal(() => svcCreativeBody(input(o), assets));
      expect([e.status, e.code]).toEqual([400, 'invalid-request']);
      expect(e.message).toContain(o.format);
    }
  });

  it('slides belong to carousels and scenes to stories and reels; a carousel needs slides', () => {
    for (const o of [{ kind: 'single', slides: [{ title: 'x' }] }, { kind: 'carousel', scenes: [{ title: 'x' }] }, { kind: 'reel', slides: [{ title: 'x' }] }, { kind: 'carousel' }] as const) {
      expect(refusal(() => svcCreativeBody(input(o), assets)).code).toBe('invalid-request');
    }
  });

  it(`21 slides are invalid (at most ${MAX_INSTANCES})`, () => {
    const slides = (n: number) => Array.from({ length: n }, (_, i) => ({ title: `Slide ${i + 1}` }));
    expect(svcCreativeBody(input({ kind: 'carousel', slides: slides(20) }), assets).brief.formats).toHaveLength(20);
    const e = refusal(() => svcCreativeBody(input({ kind: 'carousel', slides: slides(21) }), assets));
    expect(e.code).toBe('invalid-request');
    expect(e.message).toContain('20');
  });

  it('an unknown assetId is not-found, in the creative or in a slide', () => {
    for (const o of [{ assetIds: ['a_nope'] }, { kind: 'carousel', slides: [{ title: 'x', assetIds: ['a_nope'] }] }] as const) {
      const e = refusal(() => svcCreativeBody(input(o), assets));
      expect([e.status, e.code]).toEqual([404, 'not-found']);
    }
  });
});

describe('versionId', () => {
  it('is the creative id, a dot and the version number; parsed back only for that creative', () => {
    expect(versionIdOf('c_abc', 3)).toBe('c_abc.v3');
    expect(parseVersionId('c_abc', 'c_abc.v3')).toBe(3);
    for (const bad of ['c_abc.v0', 'c_abc.v', 'c_abc.3', 'c_other.v3', 'c_abc.v3x', 'c_abc.v03', '', 'c_abc.v-1']) expect(parseVersionId('c_abc', bad), bad).toBeNull();
  });

  it('stills: post and feed names become the image presets, a story the story image preset, each asking for duration 0; a reel stays video', () => {
    const post = svcCreativeBody(input({ kind: 'single', format: 'instagram-post-1x1' }), assets);
    expect(post.brief.formats).toEqual(['instagram-image-1x1']);
    expect(post.brief.notes).toContain('"duration": 0');
    const feed = svcCreativeBody(input({ kind: 'carousel', format: 'facebook-feed-4x5', slides: [{ title: 'a' }, { title: 'b' }] }), assets);
    expect(feed.brief.formats).toEqual(['instagram-image-4x5', 'instagram-image-4x5@2']);
    expect(feed.brief.notes).toContain('"duration": 0');
    for (const format of ['instagram-reel-9x16', 'facebook-story-9x16']) {
      const story = svcCreativeBody(input({ kind: 'story', format }), assets);
      expect(story.brief.formats).toEqual(['instagram-story-image-9x16']);
      expect(story.brief.notes).toContain('"duration": 0');
    }
    const reel = svcCreativeBody(input({ kind: 'reel' }), assets);
    expect(reel.brief.formats).toEqual(['instagram-reel-9x16']);
    expect(reel.brief.notes).not.toContain('"duration": 0');
  });
});
