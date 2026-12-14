// @vitest-environment node
/** Server phase 7, Task 10: the `export` tool against a fake API serving two files. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Api } from '../src/client.ts';
import type { RegisterTool } from '../src/index.ts';
import { EXPORT_TIMEOUT_MS, registerWorkTools } from '../src/tools/work.ts';
import { fakeApi, json, type Route } from './fake-api.ts';

type Handler = (args: Record<string, unknown>) => Promise<string>;
const tools = new Map<string, Handler>();
const register: RegisterTool = (name, _schema, handler) => void tools.set(name, handler as unknown as Handler);
registerWorkTools(register);
const exportTool = (args: Record<string, unknown>) => tools.get('export')!(args);

const P = '/api/w/ws1/projects/acme';
const A = 'instagram-post-1x1';
const B = 'instagram-post-4x5';
const F = 'instagram-reel-9x16';

let root: string;
let api: Awaited<ReturnType<typeof fakeApi>>;

const file = (bytes: string): Route => (_req, res) => {
  res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(Buffer.from(bytes));
};

async function setup(o: { a?: Route; b?: Route } = {}) {
  api = await fakeApi({
    [`GET ${P}/creatives/promo`]: json(200, {
      slug: 'promo',
      creative: { title: 'Promo', brief: { formats: [A, B, F], links: { [F]: A } } },
      versions: [
        { n: 1, outputs: [{ format: A }], compositions: [{ format: A, dir: `compositions/${A}` }] },
        { n: 2, outputs: [], compositions: [{ format: A, dir: `compositions/${A}` }, { format: B, dir: `compositions/${B}` }, { format: F, dir: `compositions/${F}` }] },
      ],
    }),
    [`POST ${P}/creatives/promo/export`]: json(200, { files: ['a.mp4', 'b.png'], download: { id: 'd1', files: ['a.mp4', 'b.png'], zipBytes: null, expiresAt: 0 } }),
    [`GET ${P}/downloads/d1/files/a.mp4`]: o.a ?? file('video bytes'),
    [`GET ${P}/downloads/d1/files/b.png`]: o.b ?? file('image bytes'),
  });
  api.use();
  writeFileSync(join(root, '.motion-studio.json'), JSON.stringify({ server: api.url, workspaceId: 'ws1', project: 'acme' }));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ms-export-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await api?.close();
  rmSync(root, { recursive: true, force: true });
});

describe('export', () => {
  it('downloads every file into dest; an existing name gets " (2)", never overwritten; the request may take 30 min', async () => {
    await setup();
    const request = vi.spyOn(Api.prototype, 'request');
    const dest = join(root, 'out');
    mkdirSync(dest);
    writeFileSync(join(dest, 'a.mp4'), 'mine');
    const out = await exportTool({ creative: 'promo', dest, project_dir: root });

    expect(readFileSync(join(dest, 'a.mp4'), 'utf8')).toBe('mine');
    expect(readFileSync(join(dest, 'a (2).mp4'), 'utf8')).toBe('video bytes');
    expect(readFileSync(join(dest, 'b.png'), 'utf8')).toBe('image bytes');
    expect(out).toContain(join(dest, 'a (2).mp4'));
    expect(out).toContain(join(dest, 'b.png'));

    expect(EXPORT_TIMEOUT_MS).toBe(30 * 60_000);
    const call = request.mock.calls.find((c) => c[1] === `${P}/creatives/promo/export`);
    expect(call?.[3]).toEqual({ timeoutMs: EXPORT_TIMEOUT_MS });
    // The latest version, every format of it: primaries as picks, the follower through its primary.
    expect(call?.[2]).toEqual({ picks: { [A]: 2, [B]: 2 }, follow: [F] });
  });

  it('a version and formats: only those; the default folder is ~/Downloads/Motion Studio/<project>/<creative>/', async () => {
    await setup();
    const out = await exportTool({ creative: 'promo', version: 1, formats: [A], project_dir: root });
    const dest = join(homedir(), 'Downloads', 'Motion Studio', 'acme', 'promo');
    expect(existsSync(join(dest, 'a.mp4'))).toBe(true);
    expect(out).toContain(join(dest, 'a.mp4'));
    expect(api.seen.find((r) => r.path.endsWith('/export'))?.body).toEqual({ picks: { [A]: 1 } });
    rmSync(join(homedir(), 'Downloads'), { recursive: true, force: true });
  });

  it('a format the version does not have is refused before the export', async () => {
    await setup();
    await expect(exportTool({ creative: 'promo', version: 1, formats: [B], project_dir: root })).rejects.toThrow(/v1 has no instagram-post-4x5/);
    expect(api.seen.some((r) => r.path.endsWith('/export'))).toBe(false);
  });
  it('a file that appears at the chosen name during the download survives; the person\'s own a.mp4.part is untouched', async () => {
    const dest = join(root, 'out');
    mkdirSync(dest);
    writeFileSync(join(dest, 'a.mp4.part'), 'my part');
    await setup({
      a: (req, res) => {
        // Someone (another export, the person) writes a.mp4 while this one downloads.
        writeFileSync(join(dest, 'a.mp4'), 'other');
        return file('video bytes')(req, res);
      },
    });
    const out = await exportTool({ creative: 'promo', dest, project_dir: root });
    expect(readFileSync(join(dest, 'a.mp4'), 'utf8')).toBe('other');
    expect(readFileSync(join(dest, 'a (2).mp4'), 'utf8')).toBe('video bytes');
    expect(readFileSync(join(dest, 'a.mp4.part'), 'utf8')).toBe('my part');
    expect(out).toContain(join(dest, 'a (2).mp4'));
    // No download name of ours is left behind.
    expect(readdirSync(dest).sort()).toEqual(['a (2).mp4', 'a.mp4', 'a.mp4.part', 'b.png']);
  });

  it('a follower exported without its primary names its version (the record form), so the core checks it', async () => {
    await setup();
    await exportTool({ creative: 'promo', version: 2, formats: [F], dest: 'out', project_dir: root });
    expect(api.seen.find((r) => r.path.endsWith('/export'))?.body).toEqual({ follow: { [F]: 2 } });
    // A relative dest is in the project folder.
    expect(existsSync(join(root, 'out', 'a.mp4'))).toBe(true);
  });

  it('a download that fails partway names the files already saved', async () => {
    await setup({ b: json(500, { error: 'disk on fire' }) });
    const dest = join(root, 'out');
    const err = await exportTool({ creative: 'promo', dest, project_dir: root }).then(() => null, (e: Error) => e);
    expect(err?.message).toContain('b.png could not be downloaded');
    expect(err?.message).toContain(`- ${join(dest, 'a.mp4')}`);
    expect(readdirSync(dest)).toEqual(['a.mp4']);
  });
});
