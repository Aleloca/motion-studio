// @vitest-environment node
/**
 * Server phase 7, Task 6 (controller ruling): `GET …/versions/:n/compositions.zip` gives a plugin clone or pull the
 * version's compositions (the project's `.gitignore` leaves `outputs/` out of git): a stored zip of
 * `creatives/<c>/outputs/v<n>/compositions/**`, paths relative to `compositions/`. 404 for a missing version or one with
 * no compositions (a legacy version).
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readZipDirectory } from '../src/platform/zip-reader.ts';
import { ROUTE_POLICY } from '../src/platform/route-policy.ts';
import { startInstanceEnv, type InstanceEnv } from './helpers/instance-server.ts';

let env: InstanceEnv;
beforeEach(async () => { env = await startInstanceEnv('ms-test-compositions-zip-'); });
afterEach(async () => { await env?.close(); });

const url = (slug: string, n: number | string) => `/api/projects/acme/creatives/${slug}/versions/${n}/compositions.zip`;
/** Every file under `dir`, relative to it, POSIX separators. */
function filesOf(dir: string, rel = ''): string[] {
  return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const r = rel ? `${rel}/${e.name}` : e.name;
    return e.isDirectory() ? filesOf(dir, r) : [r];
  });
}

describe('compositions.zip', { timeout: 120_000 }, () => {
  it('is a viewer route; zips v1\'s compositions (composition.json and its assets), byte-identical, paths relative to compositions/', async () => {
    expect(ROUTE_POLICY['GET /api/projects/:slug/creatives/:c/versions/:n/compositions.zip']).toBe('viewer');
    const slug = await env.create(['test-wide', 'test-tall'], { links: {} });
    const dir = join(env.store().dir(slug), 'outputs', 'v1', 'compositions');
    // An asset beside the composition, in a subfolder.
    writeFileSync(join(dir, 'test-wide', 'assets-note.txt'), 'asset bytes è');
    const r = await env.app.inject({ url: url(slug, 1) });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.headers['content-type']).toBe('application/zip');
    expect(Number(r.headers['content-length'])).toBe(r.rawPayload.length);
    const zip = join(env.base, 'v1.zip');
    writeFileSync(zip, r.rawPayload);
    const { items } = await readZipDirectory(zip, { maxBytes: 1 << 30, maxEntries: 10_000 });
    const files = items.filter((i) => !i.dir);
    const expected = filesOf(dir).sort();
    expect(files.map((i) => i.path.join('/')).sort()).toEqual(expected);
    expect(expected).toEqual(expect.arrayContaining(['test-wide/composition.json', 'test-tall/composition.json', 'test-wide/assets-note.txt']));
    for (const i of files) {
      expect(i.method).toBe(0);
      const bytes = r.rawPayload.subarray(i.dataStart, i.dataStart + i.csize);
      expect(Buffer.compare(bytes, readFileSync(join(dir, ...i.path))), i.path.join('/')).toBe(0);
      expect(i.usize).toBe(statSync(join(dir, ...i.path)).size);
    }
  });

  it('404 for a missing version, a malformed number, and a legacy version with no compositions', async () => {
    const slug = await env.create(['test-wide'], { links: {} });
    expect((await env.app.inject({ url: url(slug, 9) })).statusCode).toBe(404);
    expect((await env.app.inject({ url: url(slug, 'x') })).statusCode).toBe(404);
    await env.store().appendVersion(slug, {
      n: 2, commit: null, sessionId: null, status: 'complete', createdAt: new Date().toISOString(), request: 'r', problems: [], tools: [],
      renderCommand: null, basedOn: null, outputs: [],
    });
    expect((await env.app.inject({ url: url(slug, 2) })).statusCode).toBe(404);
  });
});
