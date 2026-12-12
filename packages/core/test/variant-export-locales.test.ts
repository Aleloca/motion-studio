// @vitest-environment node
/**
 * Phase 15, final wave I3 (orchestrator ruling on decisions log 854): a group export renders a missing translation on demand,
 * in the member the selection picked, exactly like a single creative's export: "Renderizza comunque" (`force`) for one with
 * open problems, a translation rendered now with problems left out and listed (Ruling J), a languages-only export never
 * skipping a source silently, and a render error reported with its own message.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { messages } from '@motion-studio/shared';
import { currentLocale } from '../src/i18n.ts';
import { H, startInstanceEnv, type InstanceEnv } from './helpers/instance-server.ts';

let env: InstanceEnv;
/** Server phase 6: the download folder of the last group export (reset by each export; '' when it was refused). */
let dest: string;
const destFiles = () => (dest ? readdirSync(dest).filter((f) => f !== 'meta.json').sort() : []);
beforeEach(async () => { env = await startInstanceEnv('ms-test-group-locale-'); dest = ''; });
afterEach(async () => { await env?.close(); });

const LONG = 'Herzlich willkommen zur brandneuen Version unserer wunderbaren Anwendung für alle Geräte';
const P = '/api/projects/acme/creatives';
const put = (slug: string, inst: string, title: string) =>
  env.app.inject({ method: 'PUT', url: `${P}/${slug}/versions/1/localizations/de/${encodeURIComponent(inst)}`, headers: H, payload: { texts: { title } } });
const exportGroup = async (slug: string, payload: object) => {
  dest = '';
  const r = await env.app.inject({ method: 'POST', url: `${P}/${slug}/export-group`, headers: H, payload });
  if (r.statusCode === 200) dest = join(env.downloads.root, (r.json() as { download: { id: string } }).download.id);
  return r;
};

/** A group of two whose B starts from A's v1 (its own v1, same compositions), with the ★ of test-wide on B. */
async function group(): Promise<{ host: string; b: string }> {
  const host = await env.create(['test-wide', 'test-tall'], { links: {}, locales: { primary: 'en', extra: ['de'] } });
  const made = await env.app.inject({ method: 'POST', url: `${P}/${host}/variants`, headers: H, payload: { count: 2, baseFrom: { slug: host, version: 1 } } });
  expect(made.statusCode, made.body).toBe(201);
  const b = `${host}~b`;
  const pick = await env.app.inject({ method: 'PUT', url: `${P}/${host}/variants/picks/test-wide`, headers: H, payload: { slug: b, version: 1 } });
  expect(pick.statusCode, pick.body).toBe(200);
  return { host, b };
}

describe('group export translations', { timeout: 120_000 }, () => {
  it('a translation with no render is rendered now in its own member (the ★ variant) and exported', async () => {
    const { host, b } = await group();
    expect((await put(b, 'test-wide', 'Hallo')).statusCode).toBe(200);
    const r = await exportGroup(host, { formats: ['test-wide'], locales: ['en', 'de'] });
    expect(r.statusCode, r.body).toBe(200);
    expect(destFiles()).toEqual(['launch-test-wide-v1-de.mp4', 'launch-test-wide-v1.mp4']);
    expect((r.json() as { unavailable: unknown[] }).unavailable).toEqual([]);
    // Rendered in B's folder (the member the selection picked), never in A's.
    const outs = env.fake.renders.map((x) => x.out);
    expect(outs).toContain(join(env.store().dir(b), 'outputs', 'v1', 'test-wide.de.mp4'));
    expect(outs.some((o) => o.startsWith(env.store().dir(host) + '/') && o.endsWith('.de.mp4'))).toBe(false);
  });

  it('open problems: 409 localization-needs-force (the "Renderizza comunque" flow); with force it is rendered and exported', async () => {
    const { host, b } = await group();
    expect((await put(b, 'test-wide', LONG)).json().problems).toHaveLength(1);
    const refused = await exportGroup(host, { formats: ['test-wide'], locales: ['de'] });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'localization-needs-force' });
    expect((refused.json() as { problems: string[] }).problems.length).toBeGreaterThan(0);
    expect(destFiles()).toEqual([]);
    const ok = await exportGroup(host, { formats: ['test-wide'], locales: ['de'], force: true });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(destFiles()).toEqual(['launch-test-wide-v1-de.mp4']);
  });

  it('Ruling J: a translation rendered now with problems is left out and listed, copied once seen', async () => {
    const { host, b } = await group();
    await put(b, 'test-wide', 'Hallo');
    env.fake.overflows = ['title'];
    const r = await exportGroup(host, { formats: ['test-wide'], locales: ['de'] });
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json() as { files: unknown[]; unavailable: Array<{ format: string; letter: string; locale?: string; message: string }> };
    expect(body.files).toEqual([]);
    expect(body.unavailable).toEqual([expect.objectContaining({ format: 'test-wide', letter: 'b', locale: 'de' })]);
    expect(body.unavailable[0]!.message).toContain(messages(currentLocale()).export.groupReason.renderProblems({ list: '' }).trim().split(':')[0]!);
    env.fake.overflows = [];
    const again = await exportGroup(host, { formats: ['test-wide'], locales: ['de'] });
    expect(again.statusCode, again.body).toBe(200);
    expect(destFiles()).toEqual(['launch-test-wide-v1-de.mp4']);
  });

  it('languages only: a source with no primary render is not skipped (its translation is rendered, as for a single creative); one without translation is listed', async () => {
    const { host, b } = await group();
    await put(b, 'test-wide', 'Hallo');
    const plan = (await env.app.inject({ url: `${P}/${host}/export-group`, headers: H })).json() as { items: Array<{ format: string; state: string }> };
    expect(plan.items.map((i) => [i.format, i.state])).toEqual([['test-wide', 'needs-render'], ['test-tall', 'needs-render']]);
    const r = await exportGroup(host, { locales: ['de'] });
    expect(r.statusCode, r.body).toBe(200);
    expect(destFiles()).toEqual(['launch-test-wide-v1-de.mp4']);
    const body = r.json() as { unavailable: Array<{ format: string; letter: string; locale?: string; message: string }> };
    expect(body.unavailable.map((u) => [u.format, u.letter, u.locale])).toEqual([['test-tall', 'a', 'de']]);
    expect(body.unavailable[0]!.message).toContain(messages(currentLocale()).export.groupReason.noTranslation({ locale: 'de' }));
    // Only the translation was rendered: the primary-language files of a languages-only export are not.
    expect(env.fake.renders.map((x) => x.out.split('/').pop())).toEqual(['test-wide.de.mp4']);
  });

  it('deferred 100: a source render that fails is reported with its own error, not the generic "not rendered"', async () => {
    const { host } = await group();
    env.fake.after = () => { throw new Error('boom from the renderer'); };
    const r = await exportGroup(host, { formats: ['test-tall'] });
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json() as { unavailable: Array<{ format: string; message: string }> };
    expect(body.unavailable).toHaveLength(1);
    expect(body.unavailable[0]!.message).not.toContain(messages(currentLocale()).export.groupReason.notRendered);
    expect(body.unavailable[0]!.message).toContain('boom from the renderer');
  });
});

describe('residual fix: render-now and translation writes on a discarded variant', { timeout: 120_000 }, () => {
  const discardedB = async () => {
    const { host, b } = await group();
    expect((await put(b, 'test-wide', 'Hallo')).statusCode).toBe(200);
    const d = await env.app.inject({ method: 'POST', url: `${P}/${host}/variants/b/discard`, headers: H });
    expect(d.statusCode, d.body).toBe(200);
    return { host, b };
  };
  const refused = (r: { statusCode: number; body: string; json(): unknown }) => {
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json()).toMatchObject({ code: 'variant-discarded' });
  };

  it('POST …/versions/:n/render is refused (409 variant-discarded)', async () => {
    const { b } = await discardedB();
    refused(await env.app.inject({ method: 'POST', url: `${P}/${b}/versions/1/render`, headers: H, payload: {} }));
    expect(env.fake.renders).toEqual([]);
  });

  it('a locale render (…/render with locales) is refused', async () => {
    const { b } = await discardedB();
    refused(await env.app.inject({ method: 'POST', url: `${P}/${b}/versions/1/render`, headers: H, payload: { formats: ['test-wide'], locales: ['de'] } }));
    expect(env.fake.renders).toEqual([]);
  });

  it('PUT …/localizations/:locale/:instanceId is refused', async () => {
    const { b } = await discardedB();
    refused(await put(b, 'test-wide', 'Tschüss'));
  });

  it('POST …/export/prepare that would render is refused', async () => {
    const { b } = await discardedB();
    refused(await env.app.inject({ method: 'POST', url: `${P}/${b}/export/prepare`, headers: H, payload: { picks: { 'test-wide': 1 } } }));
  });

  it('POST …/export that would render first is refused; with everything already rendered it still exports (a read)', async () => {
    const { host, b } = await group();
    refused(await (async () => {
      await env.app.inject({ method: 'POST', url: `${P}/${host}/variants/b/discard`, headers: H });
      return env.app.inject({ method: 'POST', url: `${P}/${b}/export`, headers: H, payload: { picks: { 'test-wide': 1 } } });
    })());
    expect(env.fake.renders).toEqual([]);
    await env.app.inject({ method: 'POST', url: `${P}/${host}/variants/b/restore`, headers: H });
    await env.render(b, 1);
    await env.app.inject({ method: 'POST', url: `${P}/${host}/variants/b/discard`, headers: H });
    const ok = await env.app.inject({ method: 'POST', url: `${P}/${b}/export`, headers: H, payload: { picks: { 'test-wide': 1 } } });
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it('POST …/export with a translation to render first is refused', async () => {
    const { b } = await discardedB();
    refused(await env.app.inject({ method: 'POST', url: `${P}/${b}/export`, headers: H, payload: { picks: { 'test-wide': 1 }, locales: ['de'] } }));
  });

  it('review #5: a render made for the export that fails leaves that format out (unavailable), the others are exported', async () => {
    const { host } = await group();
    env.fake.content = (o) => { if (o.out.includes('ms-render-export-') && o.format.id === 'test-tall') throw new Error('boom'); return null; };
    const r = await exportGroup(host, { resolution: 480, quality: 'high', pattern: '{format}' });
    expect(r.statusCode, r.body).toBe(200);
    expect(destFiles()).toEqual(['test-wide.mp4']);
    const body = r.json() as { unavailable: Array<{ format: string; message: string }> };
    expect(body.unavailable.map((u) => u.format)).toEqual(['test-tall']);
    expect(body.unavailable[0]!.message).toContain('boom');
  });
});
