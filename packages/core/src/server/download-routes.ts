import { createReadStream } from 'node:fs';
import { basename } from 'node:path';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { exportNameVars, renderName } from '@motion-studio/shared';
import type { DownloadArea } from '../creatives/download-area.ts';
import { t } from '../i18n.ts';
import { CodedError } from '../workspace-store.ts';
import { zipSize, zipStream, type ZipSourceEntry } from '../zip/zip-writer.ts';

/**
 * Server phase 6: the export downloads of this core's workspace (`DownloadArea`), for 24 h after the export.
 * - `GET /api/projects/:slug/downloads/:id` → `{ id, files: [{ name, size }], expiresAt, zipBytes }`;
 * - `GET /api/projects/:slug/downloads/:id/files/:name` → one file (one Range answers 206, outside the file 416); `:name`
 *   is a listed name, URL-encoded once (a nested one's `/` as `%2F`);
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

/** `attachment; filename*=UTF-8''<name>` (RFC 5987/6266). */
export const attachmentDisposition = (name: string): string =>
  `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;

/** `attachmentDisposition`, and the headers that keep a browser from running or caching it. */
export function attachment(reply: FastifyReply, name: string): FastifyReply {
  return reply
    .header('Content-Disposition', attachmentDisposition(name))
    .header('X-Content-Type-Options', 'nosniff')
    .header('Content-Security-Policy', 'sandbox')
    .header('Cache-Control', 'private, no-store');
}

export async function* each<T>(list: T[]): AsyncIterable<T> { for (const x of list) yield x; }

/**
 * The body of a HEAD answer: an empty stream, so Fastify's HEAD route keeps the `Content-Length` set (an empty payload would
 * reset it to 0).
 */
export const headBody = () => Readable.from([]);

/**
 * The byte range a `Range` header asks of a file of `size` bytes: null for the whole file (no header, another unit, several
 * ranges, or a header that does not parse), 'unsatisfiable' for a range outside the file (416).
 */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header ?? '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start: number;
  let end: number;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (suffix === 0) return 'unsatisfiable';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
    if (m[2] !== '' && Number(m[2]) < start) return null;
  }
  if (!Number.isSafeInteger(start) || start >= size || end < start) return 'unsatisfiable';
  return { start, end };
}

/**
 * Sends a download's file from its own listed path (the name was decoded once, by the router, and matched against the
 * list: it is never resolved again). One range answers 206, a range outside the file 416; HEAD answers the headers only.
 */
function sendDownloadFile(req: FastifyRequest, reply: FastifyReply, path: string, size: number): FastifyReply {
  reply.header('Accept-Ranges', 'bytes').header('Content-Type', 'application/octet-stream');
  const range = byteRange(req.headers.range, size);
  if (range === 'unsatisfiable') {
    return reply.status(416).header('Content-Range', `bytes */${size}`).header('Content-Length', '0').send();
  }
  const { start, end } = range ?? { start: 0, end: size - 1 };
  const length = size === 0 ? 0 : end - start + 1;
  if (range) reply.status(206).header('Content-Range', `bytes ${start}-${end}/${size}`);
  reply.header('Content-Length', String(length));
  if (req.method === 'HEAD') return reply.send(headBody());
  if (length === 0) return reply.send();
  return reply.send(createReadStream(path, { start, end }));
}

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
    return sendDownloadFile(req, reply, f.path, f.size);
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
    // HEAD: the size only, the zip is never built (nor any file opened).
    if (req.method === 'HEAD') return reply.send(headBody());
    return reply.send(zipStream(each(entries)));
  });
}
