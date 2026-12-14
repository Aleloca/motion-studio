import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { ApiError, type Api } from './client.ts';
import type { ProjectLink } from './config.ts';
import { localLatestVersions } from './source-repo.ts';

/**
 * The project's `.gitignore` leaves `outputs/` out of git, so after a clone, a pull or a push each creative's latest
 * compositions come from the server (`compositions.zip`) into `outputs/v<N>/compositions/`. Only `v<N>` and the draft
 * `v<N+1>` stay; older local `outputs/vK/` folders are removed.
 */

const exists = (p: string) => stat(p).then(() => true, () => false);

/** The regular files of a zip (stored or deflated), by POSIX path; a name that could leave the folder is refused. */
function unzip(buf: Buffer): Array<{ name: string; data: Buffer }> {
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error('the compositions zip is not a zip');
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out: Array<{ name: string; data: Buffer }> = [];
  for (let k = 0; k < count; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('the compositions zip is damaged');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    const segs = name.split('/');
    if (name.startsWith('/') || name.includes('\\') || segs.some((s) => s === '' || s === '.' || s === '..')) {
      throw new Error(`the compositions zip has a refused name: ${JSON.stringify(name)}`);
    }
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    if (method !== 0 && method !== 8) throw new Error(`the compositions zip uses an unknown compression (${method})`);
    out.push({ name, data: method === 0 ? Buffer.from(raw) : inflateRawSync(raw) });
  }
  return out;
}

export interface RefreshResult {
  /** Each creative with its latest version number (0: none yet). */
  creatives: Array<{ slug: string; latest: number }>;
  /** What the person should know (a draft moved to the next free version, compositions that could not be downloaded). */
  notes: string[];
}

/**
 * Brings `outputs/` in line with the server for every creative of the folder. `before`: each creative's latest version
 * before a pull; a draft (`outputs/v<old+1>/compositions/`) that a newer server version would overwrite moves to the next
 * free version.
 */
export async function refreshOutputs(api: Api, link: ProjectLink, root: string, before?: Map<string, number>): Promise<RefreshResult> {
  const result: RefreshResult = { creatives: [], notes: [] };
  const tmp = join(root, '.motion-studio', 'tmp');
  await mkdir(tmp, { recursive: true });
  for (const [slug, latest] of await localLatestVersions(root)) {
    result.creatives.push({ slug, latest });
    const outputs = join(root, 'creatives', slug, 'outputs');
    const old = before?.get(slug);
    if (old !== undefined && latest > old) {
      const draft = join(outputs, `v${old + 1}`, 'compositions');
      const next = join(outputs, `v${latest + 1}`, 'compositions');
      if ((await exists(draft)) && !(await exists(next))) {
        await mkdir(dirname(next), { recursive: true });
        await rename(draft, next);
        result.notes.push(
          `${slug}: the server made v${latest} meanwhile, so your draft moved from outputs/v${old + 1}/ to outputs/v${latest + 1}/. It was based on v${old}: check it against v${latest} before pushing.`,
        );
      }
    }
    if (latest > 0) {
      const zip = join(tmp, `${slug}-v${latest}.zip`);
      try {
        await api.download(
          `/api/w/${encodeURIComponent(link.workspaceId)}/projects/${encodeURIComponent(link.project)}/creatives/${encodeURIComponent(slug)}/versions/${latest}/compositions.zip`,
          zip,
        );
        const files = unzip(await readFile(zip));
        const dest = join(outputs, `v${latest}`, 'compositions');
        const staging = `${dest}.part`;
        await rm(staging, { recursive: true, force: true });
        for (const f of files) {
          await mkdir(dirname(join(staging, f.name)), { recursive: true });
          await writeFile(join(staging, f.name), f.data);
        }
        await rm(dest, { recursive: true, force: true });
        await mkdir(dirname(dest), { recursive: true });
        await rename(staging, dest);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) result.notes.push(`${slug}: v${latest} has no compositions to download (an older version).`);
        else if (e instanceof ApiError && e.status === 401) throw e;
        else result.notes.push(`${slug}: the compositions of v${latest} could not be downloaded (${(e as Error).message}). Run pull again.`);
      } finally {
        await rm(zip, { force: true });
      }
    }
    // Only the latest version and the draft stay.
    for (const e of await readdir(outputs, { withFileTypes: true }).catch(() => [])) {
      const m = /^v(\d+)$/.exec(e.name);
      if (!m || !e.isDirectory()) continue;
      const k = Number(m[1]);
      if (k !== latest && k !== latest + 1) await rm(join(outputs, e.name), { recursive: true, force: true });
    }
  }
  return result;
}
