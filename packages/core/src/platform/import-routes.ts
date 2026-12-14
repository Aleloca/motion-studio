import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import fastifyMultipart from '@fastify/multipart';
import type { FastifyInstance } from 'fastify';
import type { ImportResult } from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { CodedError } from '../workspace-store.ts';
import type { PlatformContext } from './auth-routes.ts';
import { PlatformError, pluginVia, requireTotpIfNeeded } from './guards.ts';
import { IMPORT_LIMITS, importProject } from './project-import.ts';
import type { StorageService } from './storage/storage-service.ts';
import type { WorkspaceHost } from './workspace-host.ts';

/** The uploaded file's name as the audit keeps it: its last path segment, no control characters, at most 200 characters. */
const displayName = (raw: string | undefined): string =>
  (raw ?? '').split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200);

/**
 * `POST /:id/projects/import` (server phase 3): a project of the local app, uploaded as a zip (multipart, part `file`),
 * imported by `importProject`. Members and administrators (a viewer gets 403 `role`, a stranger 404). A platform route:
 * it wins over forwarding to the core. The file is streamed to `<dataDir>/tmp/imports/` with the size cap and always
 * removed. The multipart parser exists in this route's own plugin only.
 */
export async function registerImportRoutes(
  scope: FastifyInstance, ctx: PlatformContext, dataDir: string, host: WorkspaceHost, storage: StorageService | undefined,
): Promise<void> {
  const uploads = join(dataDir, 'tmp', 'imports');
  // Only imports in flight live there: what a stopped server left (an upload, a staging folder) goes now.
  await rm(uploads, { recursive: true, force: true }).catch(() => {});
  await scope.register(async (up) => {
    await up.register(fastifyMultipart, { limits: { fileSize: IMPORT_LIMITS.maxBytes, files: 1, fields: 2, fieldSize: 1024, parts: 3 } });
    up.post<{ Params: { id: string } }>('/:id/projects/import', async (req, reply): Promise<ImportResult> => {
      const ws = req.params.id;
      const s = requireTotpIfNeeded(req);
      const role = ctx.workspaces.roleOf(s.user, ws);
      if (role === null) throw new PlatformError(404, 'not-found', t().errors.notFound);
      try { ctx.workspaces.get(ws); } catch { throw new PlatformError(404, 'not-found', t().errors.notFound); }
      if (role === 'viewer') throw new PlatformError(403, 'role', t().platform.roleRequired);
      if (!req.isMultipart()) throw new CodedError(400, t().platform.importZipMissing, 'import-zip-missing');
      // The workspace's folders first: a workspace the disk lacks comes back from the bucket before a slug is picked.
      await host.get(ws);
      await mkdir(uploads, { recursive: true });
      const tmp = join(uploads, `.upload-${randomBytes(8).toString('hex')}.zip`);
      let haveFile = false;
      let originalName = '';
      try {
        for await (const part of req.parts()) {
          if (part.type === 'field') continue;
          if (part.fieldname !== 'file' || haveFile) { part.file.resume(); continue; }
          await pipeline(part.file, createWriteStream(tmp, { flags: 'wx' }));
          if (part.file.truncated) throw new CodedError(413, t().platform.importTooLarge, 'import-too-large');
          originalName = displayName(part.filename);
          haveFile = true;
        }
        if (!haveFile) throw new CodedError(400, t().platform.importZipMissing, 'import-zip-missing');
        const bytes = (await stat(tmp)).size;
        const result = await importProject(
          { dataDir, git: host.git, integrity: host.integrity, storage: storage ?? null, audit: ctx.audit },
          ws, { filePath: tmp, originalName, bytes }, { userId: s.user.id, label: s.user.email, ip: req.ip, ...pluginVia(req) },
        );
        reply.status(201);
        return result;
      } finally {
        await rm(tmp, { force: true }).catch(() => {});
      }
    });
  });
}
