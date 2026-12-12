// @vitest-environment node
// Server phase 6, Task 6: «Importa una cartella» in the shell. The folder must be a project (a regular project.json and a
// .git directory); it is zipped on the fly (no node_modules, .venv, .cache, no symlink followed) and streamed to
// `POST <server>/api/w/<id>/projects/import` as a hand-built multipart body with one part `file`, with the server's Origin.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importProjectFolder, isProjectFolder, projectEntries, type ImportRequest } from '../src/import-folder.ts';

const SERVER = 'https://studio.example.com';
const WS = '0f8fad5b-d9cb-469f-a165-70867728950e';
const RESULT = { slug: 'acme', name: 'Acme', renamed: false, droppedCodebases: 0, stored: true };

let root: string;
let project: string;
let outside: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ms-import-'));
  project = join(root, 'acme');
  outside = join(root, 'secret.txt');
  writeFileSync(outside, 'not for the server');
  mkdirSync(join(project, '.git', 'objects', 'pack'), { recursive: true });
  mkdirSync(join(project, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(project, '.git', 'objects', 'pack', 'p.pack'), 'PACK');
  writeFileSync(join(project, 'project.json'), JSON.stringify({ name: 'Acme' }));
  mkdirSync(join(project, 'creatives', 'c1', 'node_modules', 'x'), { recursive: true });
  writeFileSync(join(project, 'creatives', 'c1', 'node_modules', 'x', 'index.js'), 'x');
  writeFileSync(join(project, 'creatives', 'c1', 'index.html'), '<html></html>');
  mkdirSync(join(project, '.venv'), { recursive: true });
  writeFileSync(join(project, '.venv', 'pyvenv.cfg'), 'x');
  mkdirSync(join(project, 'assets', '.cache'), { recursive: true });
  writeFileSync(join(project, 'assets', '.cache', 'thumb.png'), 'x');
  writeFileSync(join(project, 'assets', 'logo.svg'), '<svg/>');
  symlinkSync(outside, join(project, 'assets', 'link.txt'));
  symlinkSync(root, join(project, 'assets', 'up'));
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** The local headers of a stored zip: name and data of each entry. */
function zipEntries(zip: Buffer): Array<{ name: string; data: Buffer }> {
  const out: Array<{ name: string; data: Buffer }> = [];
  let at = 0;
  while (zip.readUInt32LE(at) === 0x04034b50) {
    const size = zip.readUInt32LE(at + 18);
    const nameLen = zip.readUInt16LE(at + 26);
    const extra = zip.readUInt16LE(at + 28);
    const name = zip.subarray(at + 30, at + 30 + nameLen).toString('utf8');
    const start = at + 30 + nameLen + extra;
    out.push({ name, data: zip.subarray(start, start + size) });
    at = start + size;
  }
  return out;
}

/** A fake Electron ClientRequest: records its headers and body, answers `status` with `body` once ended. */
function fakeRequest(status: number, body: unknown) {
  const headers: Record<string, string> = {};
  const chunks: Buffer[] = [];
  const req = new Writable({
    write(chunk: Buffer, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
    final(cb) {
      cb();
      setImmediate(() => {
        const res = Object.assign(new PassThrough(), { statusCode: status });
        req.emit('response', res);
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
      });
    },
  }) as Writable & ImportRequest;
  Object.assign(req, { chunkedEncoding: false, setHeader: (n: string, v: string) => { headers[n] = v; }, abort: vi.fn() });
  return { req, headers, body: () => Buffer.concat(chunks) };
}

const deps = (fake = fakeRequest(201, RESULT), over: Partial<Parameters<typeof importProjectFolder>[0]> = {}) => ({
  workspaceId: WS,
  serverOrigin: SERVER,
  pickFolder: vi.fn(async () => project as string | null),
  request: vi.fn((_url: string) => fake.req),
  ...over,
});

/** The multipart body's parts: headers and content, split on the boundary of `contentType`. */
function parts(body: Buffer, contentType: string) {
  const boundary = /boundary=(.+)$/.exec(contentType)![1]!;
  const text = body.toString('latin1');
  expect(text.startsWith(`--${boundary}\r\n`)).toBe(true);
  expect(text.endsWith(`\r\n--${boundary}--\r\n`)).toBe(true);
  return text.slice(0, -`--${boundary}--\r\n`.length).split(`--${boundary}\r\n`).slice(1).map((p) => {
    const at = p.indexOf('\r\n\r\n');
    return { head: p.slice(0, at), content: Buffer.from(p.slice(at + 4, -2), 'latin1') };
  });
}

describe('importProjectFolder', () => {
  it('a folder without project.json or .git is not-a-project', async () => {
    expect(await isProjectFolder(project)).toBe(true);
    rmSync(join(project, '.git'), { recursive: true });
    const d = deps();
    expect(await importProjectFolder(d)).toEqual({ error: 'not-a-project' });
    expect(d.request).not.toHaveBeenCalled();
    mkdirSync(join(project, '.git'));
    rmSync(join(project, 'project.json'));
    expect(await isProjectFolder(project)).toBe(false);
    // A project.json that is a link, or a .git that is a file, is not a project either.
    symlinkSync(outside, join(project, 'project.json'));
    expect(await isProjectFolder(project)).toBe(false);
    rmSync(join(project, 'project.json'));
    writeFileSync(join(project, 'project.json'), '{}');
    rmSync(join(project, '.git'), { recursive: true });
    writeFileSync(join(project, '.git'), 'gitdir: /elsewhere');
    expect(await isProjectFolder(project)).toBe(false);
  });

  it('a chosen folder that is itself a link is not-a-project, and nothing is read through it', async () => {
    const link = join(root, 'linked');
    symlinkSync(project, link);
    expect(await isProjectFolder(link)).toBe(false);
    const d = deps(undefined, { pickFolder: vi.fn(async () => link) });
    expect(await importProjectFolder(d)).toEqual({ error: 'not-a-project' });
    expect(d.request).not.toHaveBeenCalled();
  });

  it('node_modules and symlinks are not in the zip', async () => {
    const names = (await projectEntries(project))!.map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining(['project.json', '.git/HEAD', '.git/objects/pack/p.pack', 'creatives/c1/index.html', 'assets/logo.svg']));
    expect(names.filter((n) => /node_modules|\.venv|\.cache|link\.txt|assets\/up/.test(n))).toEqual([]);
    const fake = fakeRequest(201, RESULT);
    await importProjectFolder(deps(fake));
    const zip = parts(fake.body(), fake.headers['Content-Type']!)[0]!.content;
    const inZip = zipEntries(zip).map((e) => e.name);
    expect(inZip.filter((n) => /node_modules|\.venv|\.cache|link\.txt|assets\/up/.test(n))).toEqual([]);
    // An empty folder git needs (refs/heads) is kept as a folder entry.
    expect(inZip).toContain('.git/refs/heads/');
  });

  it('the multipart body has one part named file with the zip bytes', async () => {
    const fake = fakeRequest(201, RESULT);
    const d = deps(fake);
    expect(await importProjectFolder(d)).toEqual(RESULT);
    expect(d.request).toHaveBeenCalledWith(`${SERVER}/api/w/${WS}/projects/import`);
    expect(fake.headers['Content-Type']).toMatch(/^multipart\/form-data; boundary=[A-Za-z0-9-]+$/);
    expect(fake.req.chunkedEncoding).toBe(true);
    const all = parts(fake.body(), fake.headers['Content-Type']!);
    expect(all).toHaveLength(1);
    expect(all[0]!.head).toBe('Content-Disposition: form-data; name="file"; filename="project.zip"\r\nContent-Type: application/zip');
    const entries = zipEntries(all[0]!.content);
    expect(entries.find((e) => e.name === 'project.json')?.data.toString()).toBe(JSON.stringify({ name: 'Acme' }));
    expect(entries.find((e) => e.name === 'assets/logo.svg')?.data.toString()).toBe('<svg/>');
  });

  it('Origin is the server origin', async () => {
    const fake = fakeRequest(201, RESULT);
    await importProjectFolder(deps(fake));
    expect(fake.headers['Origin']).toBe(SERVER);
  });

  it("the server's refusal is its error message; a cancelled dialog is null", async () => {
    const fake = fakeRequest(422, { code: 'import-not-a-project', error: 'Questo zip non è un progetto' });
    expect(await importProjectFolder(deps(fake))).toEqual({ error: 'failed', message: 'Questo zip non è un progetto' });
    const proxy = fakeRequest(413, '<html>too large</html>');
    expect(await importProjectFolder(deps(proxy))).toEqual({ error: 'too-large' });
    const d = deps(undefined, { pickFolder: vi.fn(async () => null) });
    expect(await importProjectFolder(d)).toBeNull();
    expect(d.request).not.toHaveBeenCalled();
  });

  it('past the import limits it is too-large, before anything is sent', async () => {
    const d = deps(undefined, { limits: { maxBytes: 100, maxEntries: 200_000 } });
    expect(await importProjectFolder(d)).toEqual({ error: 'too-large' });
    // Too many files is its own answer (the page does not say «2 GB» for it).
    const e = deps(undefined, { limits: { maxBytes: 2 ** 31, maxEntries: 3 } });
    expect(await importProjectFolder(e)).toEqual({ error: 'too-many-files' });
    expect(d.request).not.toHaveBeenCalled();
    expect(e.request).not.toHaveBeenCalled();
  });
});
