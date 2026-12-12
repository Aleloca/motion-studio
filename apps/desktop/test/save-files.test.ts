// @vitest-environment node
// Server phase 6, Task 6: «Salva in una cartella…» of an export download. The shell checks every url (the server's own
// downloads routes) and name (a plain relative path), asks for a folder, then streams each file into `<name>.part` and
// renames it; an existing name gets « (2)», « (3)»… before the extension.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSavedFolders, downloadUrlAllowed, placeExclusive, plainRelativeName, saveFiles } from '../src/save-files.ts';

const SERVER = 'https://studio.example.com';
const WS = '0f8fad5b-d9cb-469f-a165-70867728950e';
const DL = 'a1b2c3d4e5f60718';
const fileUrl = (name: string) => `${SERVER}/api/w/${WS}/projects/acme/downloads/${DL}/files/${encodeURIComponent(name)}`;

let root: string;
let folder: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ms-save-'));
  folder = join(root, 'Summer launch');
  mkdirSync(folder);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const deps = (over: Partial<Parameters<typeof saveFiles>[2]> = {}) => ({
  pickFolder: vi.fn(async (_defaultPath: string) => folder as string | null),
  downloadsDir: root,
  fetch: vi.fn(async (url: string) => new Response(`bytes of ${decodeURIComponent(url.split('/').pop()!)}`)),
  invalid: () => new Error('Richiesta non valida'),
  ...over,
});

describe('saveFiles', () => {
  it('existing name becomes name (2).mp4', async () => {
    writeFileSync(join(folder, 'clip.mp4'), 'old');
    writeFileSync(join(folder, 'still.png'), 'old');
    writeFileSync(join(folder, 'still (2).png'), 'old');
    const d = deps();
    const r = await saveFiles({ files: [{ url: fileUrl('clip.mp4'), name: 'clip.mp4' }, { url: fileUrl('still.png'), name: 'still.png' }], suggestedFolderName: 'Summer launch' }, SERVER, d);
    expect(r).toEqual({ folder, saved: ['clip (2).mp4', 'still (3).png'] });
    expect(readFileSync(join(folder, 'clip.mp4'), 'utf8')).toBe('old');
    expect(readFileSync(join(folder, 'clip (2).mp4'), 'utf8')).toBe('bytes of clip.mp4');
    expect(readFileSync(join(folder, 'still (3).png'), 'utf8')).toBe('bytes of still.png');
    expect(readdirSync(folder).some((n) => n.endsWith('.part'))).toBe(false);
    // The dialog proposes ~/Downloads/<suggestedFolderName>.
    expect(d.pickFolder).toHaveBeenCalledWith(join(root, 'Summer launch'));
  });

  it('a file that appears under the name just before placement is untouched: the new one becomes name (2)', async () => {
    const d = deps({ beforePlace: (dir: string, base: string) => { writeFileSync(join(dir, base), 'arrived meanwhile'); } });
    const r = await saveFiles({ files: [{ url: fileUrl('clip.mp4'), name: 'clip.mp4' }], suggestedFolderName: 'x' }, SERVER, d);
    expect(r?.saved).toEqual(['clip (2).mp4']);
    expect(readFileSync(join(folder, 'clip.mp4'), 'utf8')).toBe('arrived meanwhile');
    expect(readFileSync(join(folder, 'clip (2).mp4'), 'utf8')).toBe('bytes of clip.mp4');
    expect(readdirSync(folder).some((n) => n.endsWith('.part'))).toBe(false);
  });

  it('without hard links the placement is an exclusive copy, still never overwriting', async () => {
    writeFileSync(join(folder, 'a.png'), 'old');
    writeFileSync(join(folder, 'a.png.part'), 'new');
    const fs = await import('node:fs/promises');
    const noLink = { link: vi.fn(async () => { throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' }); }), copyFile: fs.copyFile };
    expect(await placeExclusive(join(folder, 'a.png.part'), folder, 'a.png', noLink)).toBe('a (2).png');
    expect(readFileSync(join(folder, 'a.png'), 'utf8')).toBe('old');
    expect(readFileSync(join(folder, 'a (2).png'), 'utf8')).toBe('new');
    expect(existsSync(join(folder, 'a.png.part'))).toBe(false);
  });

  it('an aborted save (window closed, app quitting) leaves no .part', async () => {
    const abort = new AbortController();
    const d = deps({
      signal: abort.signal,
      fetch: vi.fn(async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('half')); setTimeout(() => abort.abort(), 20); } }))),
    });
    await expect(saveFiles({ files: [{ url: fileUrl('a.mp4'), name: 'a.mp4' }, { url: fileUrl('b.mp4'), name: 'b.mp4' }], suggestedFolderName: 'x' }, SERVER, d)).rejects.toThrow(/a\.mp4/);
    expect(readdirSync(folder)).toEqual([]);
    expect(d.fetch).toHaveBeenCalledTimes(1);
  });

  it("a store pack's subfolders are created inside the chosen folder", async () => {
    const name = 'pack/AppStore/x.png';
    const r = await saveFiles({ files: [{ url: fileUrl(name), name }], suggestedFolderName: 'Pack' }, SERVER, deps());
    expect(r?.saved).toEqual([name]);
    expect(readFileSync(join(folder, 'pack', 'AppStore', 'x.png'), 'utf8')).toBe(`bytes of ${name}`);
  });

  it("a subfolder that is a link out of the folder is refused; a user's own .part file is left alone", async () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(folder, 'pack'));
    const name = 'pack/AppStore/x.png';
    await expect(saveFiles({ files: [{ url: fileUrl(name), name }], suggestedFolderName: 'x' }, SERVER, deps())).rejects.toThrow(/pack\/AppStore\/x\.png/);
    expect(readdirSync(elsewhere)).toEqual([]);
    writeFileSync(join(folder, 'clip.mp4.part'), 'mine');
    const r = await saveFiles({ files: [{ url: fileUrl('clip.mp4'), name: 'clip.mp4' }], suggestedFolderName: 'x' }, SERVER, deps());
    expect(r?.saved).toEqual(['clip.mp4']);
    expect(readFileSync(join(folder, 'clip.mp4.part'), 'utf8')).toBe('mine');
  });

  it('a url on another origin or not a downloads path is refused', async () => {
    const bad = [
      'https://evil.example.com' + fileUrl('a.mp4').slice(SERVER.length),
      'http://studio.example.com' + fileUrl('a.mp4').slice(SERVER.length),
      `${SERVER}/api/w/${WS}/projects/acme/files/a.mp4`,
      `${SERVER}/api/w/${WS}/projects/acme/downloads/xyz/files/a.mp4`,
      `${SERVER}/api/w/${WS}/projects/acme/downloads/${DL}/files/a.mp4?x=1`,
      `${SERVER}/api/w/${WS}/projects/acme/downloads/${DL}/files/a/b.mp4`,
      `https://user:pw@studio.example.com/api/projects/acme/downloads/${DL}/zip`,
      'not a url',
    ];
    for (const url of bad) expect(downloadUrlAllowed(url, SERVER), url).toBe(false);
    expect(downloadUrlAllowed(fileUrl('pack/AppStore/x.png'), SERVER)).toBe(true);
    expect(downloadUrlAllowed(`${SERVER}/api/projects/acme/downloads/${DL}/zip`, SERVER)).toBe(true);
    const d = deps();
    await expect(saveFiles({ files: [{ url: bad[0]!, name: 'a.mp4' }], suggestedFolderName: 'x' }, SERVER, d)).rejects.toThrow('Richiesta non valida');
    expect(d.pickFolder).not.toHaveBeenCalled();
    expect(d.fetch).not.toHaveBeenCalled();
  });

  it('a name with / or .. is refused', async () => {
    for (const name of ['../a.mp4', 'a/../b.mp4', '/etc/passwd', 'a\\b.mp4', '', 'a//b', 'a/', '.', 'x\u0000y', 'é'.repeat(128) + '.mp4']) {
      expect(plainRelativeName(name), JSON.stringify(name)).toBe(false);
    }
    expect(plainRelativeName('pack/AppStore/x.png')).toBe(true);
    expect(plainRelativeName('clip.mp4')).toBe(true);
    const d = deps();
    await expect(saveFiles({ files: [{ url: fileUrl('../a.mp4'), name: '../a.mp4' }], suggestedFolderName: 'x' }, SERVER, d)).rejects.toThrow('Richiesta non valida');
    // 1 to 200 files.
    await expect(saveFiles({ files: [], suggestedFolderName: 'x' }, SERVER, d)).rejects.toThrow();
    const many = Array.from({ length: 201 }, (_, i) => ({ url: fileUrl(`f${i}.png`), name: `f${i}.png` }));
    await expect(saveFiles({ files: many, suggestedFolderName: 'x' }, SERVER, d)).rejects.toThrow();
    expect(d.pickFolder).not.toHaveBeenCalled();
  });

  it('a failed file leaves no .part', async () => {
    const d = deps({
      fetch: vi.fn(async (url: string) => (url.endsWith('b.mp4')
        ? new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('half')); c.error(new Error('connection reset')); } }))
        : new Response('ok'))),
    });
    const files = [{ url: fileUrl('a.mp4'), name: 'a.mp4' }, { url: fileUrl('b.mp4'), name: 'b.mp4' }];
    await expect(saveFiles({ files, suggestedFolderName: 'x' }, SERVER, d)).rejects.toThrow(/b\.mp4/);
    expect(readdirSync(folder).sort()).toEqual(['a.mp4']);
    // A refusal of the server (an expired download) names the file and carries its code.
    const gone = deps({ fetch: vi.fn(async () => Response.json({ code: 'download-expired', error: 'Il download è scaduto' }, { status: 404 })) });
    await expect(saveFiles({ files: [{ url: fileUrl('c.mp4'), name: 'c.mp4' }], suggestedFolderName: 'x' }, SERVER, gone)).rejects.toThrow(/c\.mp4.*download-expired/);
    expect(existsSync(join(folder, 'c.mp4.part'))).toBe(false);
    expect(existsSync(join(folder, 'c.mp4'))).toBe(false);
  });

  it('cancel returns null', async () => {
    const d = deps({ pickFolder: vi.fn(async () => null) });
    expect(await saveFiles({ files: [{ url: fileUrl('a.mp4'), name: 'a.mp4' }], suggestedFolderName: 'x' }, SERVER, d)).toBeNull();
    expect(d.fetch).not.toHaveBeenCalled();
  });

  it('a suggested folder name that is not a plain name is proposed as Motion Studio', async () => {
    const d = deps();
    await saveFiles({ files: [{ url: fileUrl('a.mp4'), name: 'a.mp4' }], suggestedFolderName: '../../etc' }, SERVER, d);
    expect(d.pickFolder).toHaveBeenCalledWith(join(root, 'Motion Studio'));
  });
});

describe('createSavedFolders', () => {
  it('knows only the folders saveFiles returned', () => {
    const s = createSavedFolders();
    s.add('/Users/a/Downloads/x');
    expect(s.has('/Users/a/Downloads/x')).toBe(true);
    expect(s.has('/Users/a/Downloads')).toBe(false);
    expect(s.has(42)).toBe(false);
  });
});
