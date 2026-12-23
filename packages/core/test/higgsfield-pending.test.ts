import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PendingVideos, type PendingVideo } from '../src/providers/higgsfield-pending.ts';
import { LOCAL_EXCLUDES } from '../src/git.ts';

const entry = (id: string): PendingVideo => ({
  requestId: id, jobId: 'j1', cancelUrl: null, confirmedUsd: 0.245, actor: null, creativeSlug: null, createdAt: '2026-12-22T10:00:00.000Z', billed: false,
  checked: { model: 'kling' as never, mode: 'text', prompt: 'p', durationSec: 5, endpoint: 'kling-video/v4.5-preview/text-to-video', resolution: '720p', aspectRatio: null, audio: null, image: null },
});
const dir = () => mkdtemp(join(tmpdir(), 'hf-pending-'));

describe('PendingVideos', () => {
  it('add, list, markBilled, remove', async () => {
    const p = new PendingVideos(await dir());
    expect(await p.list()).toEqual([]);
    await p.add(entry('a'));
    await p.add(entry('b'));
    expect((await p.list()).map((x) => x.requestId)).toEqual(['a', 'b']);
    await p.markBilled('a');
    expect((await p.list()).map((x) => x.billed)).toEqual([true, false]);
    await p.remove('a');
    expect((await p.list()).map((x) => x.requestId)).toEqual(['b']);
  });
  it('claimBill succeeds once, even when claimed concurrently', async () => {
    const p = new PendingVideos(await dir());
    await p.add(entry('a'));
    expect((await Promise.all([p.claimBill('a'), p.claimBill('a'), p.claimBill('a')])).filter(Boolean)).toHaveLength(1);
    expect((await p.list())[0]!.billed).toBe(true);
  });
  it('claimBill on an entry no longer in the file is true and writes nothing (final review I7)', async () => {
    const d = await dir();
    const p = new PendingVideos(d);
    expect(await p.claimBill('missing')).toBe(true);
    expect(await readdir(d)).toEqual([]);
    await p.add(entry('a'));
    expect(await p.claimBill('gone')).toBe(true);
    expect(await p.list()).toEqual([entry('a')]);
  });
  it('concurrent adds both persist', async () => {
    const d = await dir();
    const p = new PendingVideos(d);
    await Promise.all([p.add(entry('a')), p.add(entry('b'))]);
    expect((await new PendingVideos(d).list()).map((x) => x.requestId).sort()).toEqual(['a', 'b']);
  });
  it('a corrupt file lists nothing and is left as is', async () => {
    const d = await dir();
    await mkdir(join(d, '.studio'));
    await writeFile(join(d, '.studio', 'higgsfield-pending.json'), '{nope');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await new PendingVideos(d).list()).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    expect(await readFile(join(d, '.studio', 'higgsfield-pending.json'), 'utf8')).toBe('{nope');
  });
  it('an add over a corrupt file keeps the corrupt copy aside', async () => {
    const d = await dir();
    await mkdir(join(d, '.studio'));
    await writeFile(join(d, '.studio', 'higgsfield-pending.json'), '{nope');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p = new PendingVideos(d);
    await p.add(entry('a'));
    warn.mockRestore();
    expect((await p.list()).map((x) => x.requestId)).toEqual(['a']);
    const aside = (await readdir(join(d, '.studio'))).filter((f) => f.startsWith('higgsfield-pending.json.corrupt-'));
    expect(aside).toHaveLength(1);
    expect(await readFile(join(d, '.studio', aside[0]!), 'utf8')).toBe('{nope');
  });
  it('is excluded from git', () => { expect(LOCAL_EXCLUDES).toContain('/.studio/higgsfield-pending.json'); });
});
