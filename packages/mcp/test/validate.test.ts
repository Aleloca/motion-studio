// @vitest-environment node
/**
 * Server phase 7, Task 10: the `validate` tool. Local first (the contract, with the workspace's format presets); then the
 * server's dry run of the push. The network push of the commit is stubbed (`pushIncoming`): the snapshot is real.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_FORMATS } from '@motion-studio/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RegisterTool } from '../src/index.ts';
import { SourceRepo } from '../src/source-repo.ts';
import { clearFormatsCache, READY_TEXT, registerWorkTools } from '../src/tools/work.ts';
import { fakeApi, json, type Route } from './fake-api.ts';

type Handler = (args: Record<string, unknown>) => Promise<string>;
const tools = new Map<string, Handler>();
const register: RegisterTool = (name, _schema, handler) => void tools.set(name, handler as unknown as Handler);
registerWorkTools(register);
const validate = (args: Record<string, unknown>) => tools.get('validate')!(args);

const FORMAT = 'instagram-post-1x1';
const WS = 'ws1';

const composition = (o: { width?: number } = {}) => JSON.stringify({
  $schema: 'motion-studio/composition@1', width: o.width ?? 1080, height: 1080, fps: 30, duration: 4, background: '#101010', fonts: [], scenes: [],
  tracks: [{ id: 'visual', kind: 'visual', clips: [{ id: 'bg', type: 'shape', start: 0, duration: 4, props: { x: 0, y: 0, width: 1080, height: 1080, fill: '#2060c0' } }] }],
});

let root: string;
let api: Awaited<ReturnType<typeof fakeApi>>;

const write = (rel: string, text: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};

/** A linked folder with creative `promo` at v1, synced (its base is the first snapshot). */
async function linkedFolder(routes: Record<string, Route>) {
  api = await fakeApi({ [`GET /api/w/${WS}/formats`]: json(200, { presets: DEFAULT_FORMATS, error: null }), ...routes });
  api.use();
  write('.motion-studio.json', JSON.stringify({ server: api.url, workspaceId: WS, project: 'acme', name: 'Acme' }));
  write('.gitignore', 'outputs/\n');
  write('creatives/promo/versions.json', JSON.stringify({ schemaVersion: 1, versions: [{ n: 1 }] }));
  const repo = await SourceRepo.open(root);
  await repo.setBase(await repo.snapshot('base', { name: 'Srv', email: 's@x.test' }, undefined));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ms-validate-'));
  clearFormatsCache();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await api?.close();
  rmSync(root, { recursive: true, force: true });
});

describe('validate', () => {
  it('an invalid local composition is reported with its creative/format prefix, and nothing is sent to the server', async () => {
    await linkedFolder({});
    const push = vi.spyOn(SourceRepo.prototype, 'pushIncoming');
    write(`creatives/promo/outputs/v2/compositions/${FORMAT}/composition.json`, composition({ width: 720 }));
    const out = await validate({ project_dir: root });
    expect(out).toMatch(/problem/i);
    const lines = out.split('\n').filter((l) => l.startsWith('- '));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l.startsWith(`- promo/${FORMAT}: `)).toBe(true);
    expect(out).not.toContain(READY_TEXT);
    expect(push).not.toHaveBeenCalled();
    // Only the formats were asked for: no sync call.
    expect(api.seen.map((r) => `${r.method} ${r.path}`)).toEqual([`GET /api/w/${WS}/formats`]);
  });

  it('a locally valid draft goes to the server\'s dry run, whose problems are reported', async () => {
    const problems = ['`creatives/promo/versions.json` is managed by Motion Studio: change it from the app'];
    await linkedFolder({ 'POST /api/w/ws1/projects/acme/sync': json(422, { code: 'sync-problems', error: 'refused', problems }) });
    const push = vi.spyOn(SourceRepo.prototype, 'pushIncoming').mockResolvedValue('refs/incoming/00000000-0000-4000-8000-000000000000');
    write(`creatives/promo/outputs/v2/compositions/${FORMAT}/composition.json`, composition());
    const out = await validate({ project_dir: root });
    expect(push).toHaveBeenCalledTimes(1);
    const sync = api.seen.find((r) => r.path.endsWith('/sync'));
    expect(sync?.body).toMatchObject({ dryRun: true, ref: 'refs/incoming/00000000-0000-4000-8000-000000000000' });
    expect(out).toContain(`- ${problems[0]}`);
    expect(out).not.toContain(READY_TEXT);
    // The formats are asked once per session.
    await validate({ project_dir: root });
    expect(api.seen.filter((r) => r.path.endsWith('/formats'))).toHaveLength(1);
  });

  it('a locally valid draft the server accepts is ready to push', async () => {
    await linkedFolder({ 'POST /api/w/ws1/projects/acme/sync': json(200, { head: 'abc', versions: [{ creative: 'promo', version: 2 }], changed: [] }) });
    vi.spyOn(SourceRepo.prototype, 'pushIncoming').mockResolvedValue('refs/incoming/00000000-0000-4000-8000-000000000000');
    write(`creatives/promo/outputs/v2/compositions/${FORMAT}/composition.json`, composition());
    const out = await validate({ project_dir: root });
    expect(out).toContain(READY_TEXT);
    expect(out).toContain('promo v2');
  });

  it('an unknown format folder is a local problem', async () => {
    await linkedFolder({});
    write('creatives/promo/outputs/v2/compositions/not-a-format/composition.json', composition());
    const out = await validate({ project_dir: root });
    expect(out).toContain('- promo/not-a-format: ');
    expect(api.seen.some((r) => r.path.endsWith('/sync'))).toBe(false);
  });
});
