import { basename, join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { exportNameVars, renderName } from '@motion-studio/shared';
import type { DownloadArea } from '../creatives/download-area.ts';
import { t } from '../i18n.ts';
import { CodedError } from '../workspace-store.ts';
import { zipSize, zipStream, type ZipSourceEntry } from '../zip/zip-writer.ts';

/**
 * Server phase 6: the export downloads of this core's workspace (`DownloadArea`), for 24 h after the export.
 * - `GET /api/projects/:slug/downloads/:id` → `{ id, files: [{ name, size }], expiresAt, zipBytes }`;
 * - `GET /api/projects/:slug/downloads/:id/files/:name` → one file (Range answers 206);
 * - `GET /api/projects/:slug/downloads/:id/zip` → all of them as one stored zip, `<title>-<date>.zip` (409
 *   `download-zip-too-large` when there is none: over 4 GiB − 1 or 65 535 files).
 * A download that is unknown, expired, or made from another project than `:slug` answers 404 `download-expired`.
 * Every file answer is an attachment, never rendered by the browser.
 */
export const DOWNLOAD_ROUTES = {
  list: '/api/projects/:slug/downloads/:id',
  file: '/api/projects/:slug/downloads/:id/files/:name',
  zip: '/api/projects/:slug/downloads/:id/zip',
} as const;

/** `attachment; filename*=UTF-8''<name>` (RFC 5987/6266), and the headers that keep a browser from running or caching it. */
function attachment(reply: FastifyReply, name: string): FastifyReply {
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return reply
    .header('Content-Disposition', `attachment; filename*=UTF-8''${encoded}`)
    .header('X-Content-Type-Options', 'nosniff')
    .header('Content-Security-Policy', 'sandbox')
    .header('Cache-Control', 'private, no-store');
}

async function* each<T>(list: T[]): AsyncIterable<T> { for (const x of list) yield x; }

export function registerDownloadRoutes(app: FastifyInstance, ctx: { downloads: DownloadArea }): void {
  const live = (slug: string, id: string) => {
    const info = ctx.downloads.info(id);
    if (!info || info.project !== slug) throw new CodedError(404, t().export.downloadExpired, 'download-expired');
    return info;
  };

  app.get<{ Params: { slug: string; id: string } }>(DOWNLOAD_ROUTES.list, async (req, reply) => {
    live(req.params.slug, req.params.id);
    const view = ctx.downloads.list(req.params.id);
    if (!view) throw new CodedError(404, t().export.downloadExpired, 'download-expired');
    return reply.header('Cache-Control', 'private, no-store').send(view);
  });

  app.get<{ Params: { slug: string; id: string; name: string } }>(DOWNLOAD_ROUTES.file, async (req, reply) => {
    const { slug, id, name } = req.params;
    live(slug, id);
    // Only a name the download lists (its own files, never a link): nothing else of the folder is reachable.
    const f = ctx.downloads.file(id, name);
    if (!f) throw new CodedError(404, t().export.downloadFileNotFound, 'not-found');
    attachment(reply, basename(name));
    return reply.sendFile(name, join(ctx.downloads.root, id), { cacheControl: false, lastModified: true, etag: false, dotfiles: 'deny' });
  });

  app.get<{ Params: { slug: string; id: string } }>(DOWNLOAD_ROUTES.zip, async (req, reply) => {
    const { slug, id } = req.params;
    const info = live(slug, id);
    const entries: ZipSourceEntry[] | null = ctx.downloads.zipEntries(id);
    if (!entries) throw new CodedError(409, t().export.zipTooLarge, 'download-zip-too-large');
    const size = zipSize(entries);
    // The export's own name rule (`{title}-{date}`, the creative's slug when the title has no usable character).
    const named = renderName('{title}-{date}', exportNameVars({ title: info.title ?? '', slug: info.creative ?? 'export', format: '', preset: undefined, version: 0, date: info.date ?? '' }));
    attachment(reply, `${named.ok ? named.name : 'export'}.zip`).header('Content-Type', 'application/zip').header('Content-Length', String(size));
    return reply.send(zipStream(each(entries)));
  });
}
