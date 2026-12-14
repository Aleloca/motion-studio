import { createReadStream } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { CreativeStore } from '../creatives/creative-store.ts';
import { t } from '../i18n.ts';
import { CodedError, WorkspaceError, type WorkspaceStore } from '../workspace-store.ts';
import { zipSize, zipStream, ZipTooLargeError, type ZipSourceEntry } from '../zip/zip-writer.ts';
import { attachment, each, headBody } from './download-routes.ts';

/** The regular files under `dir` (links and anything else are left out, never followed), named relative to it. */
async function filesUnder(dir: string, rel = ''): Promise<ZipSourceEntry[]> {
  const out: ZipSourceEntry[] = [];
  for (const e of (await readdir(join(dir, rel), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const name = rel ? `${rel}/${e.name}` : e.name;
    const abs = join(dir, rel, e.name);
    if (e.isDirectory()) { out.push(...await filesUnder(dir, name)); continue; }
    if (!e.isFile()) continue;
    const st = await lstat(abs);
    out.push({ name, size: st.size, mtime: st.mtime, open: async () => createReadStream(abs) });
  }
  return out;
}

/**
 * Server phase 7: `GET /api/projects/:slug/creatives/:c/versions/:n/compositions.zip`, a stored zip of the version's
 * `outputs/v<n>/compositions/**` (names relative to `compositions/`): what a plugin clone or pull writes locally, since the
 * project's `.gitignore` leaves `outputs/` out of git. 404 for a missing version or one with no compositions (a legacy
 * version). HEAD answers the size only.
 */
export function registerCompositionsZipRoute(app: FastifyInstance, ctx: { requireWorkspace: () => WorkspaceStore }): void {
  app.get<{ Params: { slug: string; c: string; n: string } }>('/api/projects/:slug/creatives/:c/versions/:n/compositions.zip', async (req, reply) => {
    const ws = ctx.requireWorkspace();
    await ws.getProject(req.params.slug);
    const projectDir = ws.projectDir(req.params.slug);
    const store = new CreativeStore(projectDir);
    await store.assertOpenable(req.params.c);
    const n = /^\d{1,6}$/.test(req.params.n) ? Number(req.params.n) : 0;
    const version = n > 0 ? (await store.readVersions(req.params.c)).find((v) => v.n === n) : undefined;
    if (!version || !version.compositions?.length) throw new WorkspaceError(404, t().errors.versionNotFound);
    const dir = join(store.outputsDir(req.params.c, n), 'compositions');
    // The folder must be a real one inside the project (never a link out of it).
    const st = await lstat(dir).catch(() => null);
    const [root, real] = await Promise.all([realpath(projectDir), realpath(dir).catch(() => null)]);
    if (!st?.isDirectory() || !real || !real.startsWith(root + sep)) throw new WorkspaceError(404, t().errors.versionNotFound);
    const entries = await filesUnder(dir);
    if (entries.length === 0) throw new WorkspaceError(404, t().errors.versionNotFound);
    let size: number;
    try { size = zipSize(entries); } catch (e) {
      if (e instanceof ZipTooLargeError) throw new CodedError(409, t().export.zipTooLarge, 'download-zip-too-large');
      throw e;
    }
    attachment(reply, `${req.params.c}-v${n}-compositions.zip`).header('Content-Type', 'application/zip').header('Content-Length', String(size));
    if (req.method === 'HEAD') return reply.send(headBody());
    return reply.send(zipStream(each(entries)));
  });
}
