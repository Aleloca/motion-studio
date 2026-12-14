import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import fastifyMultipart from '@fastify/multipart';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { codebaseGitRequestSchema, gitCredentialRequestSchema, type CodebaseView, type GitCredentialView } from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { CodedError } from '../workspace-store.ts';
import { parseBody, type PlatformContext } from './auth-routes.ts';
import type { CodebaseActor, CodebaseStore } from './codebases.ts';
import { PlatformError, pluginVia, requireTotpIfNeeded } from './guards.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The git credentials and codebases of a workspace (spec §2.15, §16), run by the platform itself: every member lists them,
 * only a workspace administrator (or a server administrator) changes them; strangers get 404. No response ever carries a
 * token. `POST /:id/codebases` takes JSON (a git URL) or a multipart upload (a zip, fields `name` and `file`): the
 * multipart parser exists in this route's own plugin only, and streams the file to disk with the store's size cap.
 */
export async function registerCodebaseRoutes(scope: FastifyInstance, ctx: PlatformContext, store: CodebaseStore, uploadDir: string): Promise<void> {
  const roleIn = (req: FastifyRequest, id: string) => {
    const s = requireTotpIfNeeded(req);
    const role = ctx.workspaces.roleOf(s.user, id);
    if (role === null) throw new PlatformError(404, 'not-found', t().errors.notFound);
    ctx.workspaces.get(id);
    return { s, role };
  };
  const adminOf = (req: FastifyRequest, id: string): CodebaseActor => {
    const { s, role } = roleIn(req, id);
    if (role !== 'admin' && role !== 'server-admin') throw new PlatformError(403, 'role', t().platform.roleRequired);
    return { userId: s.user.id, label: s.user.email, ip: req.ip, ...pluginVia(req) };
  };
  const codebaseId = (raw: string) => {
    if (!UUID.test(raw)) throw new PlatformError(404, 'not-found', t().errors.notFound);
    return raw;
  };

  scope.get<{ Params: { id: string } }>('/:id/git-credentials', async (req): Promise<GitCredentialView[]> => {
    roleIn(req, req.params.id);
    return store.credentials(req.params.id);
  });

  scope.put<{ Params: { id: string; host: string } }>('/:id/git-credentials/:host', async (req): Promise<GitCredentialView> => {
    const actor = adminOf(req, req.params.id);
    const body = parseBody(gitCredentialRequestSchema, req.body);
    return store.setCredential(req.params.id, req.params.host, body.username, body.token, actor);
  });

  scope.delete<{ Params: { id: string; host: string } }>('/:id/git-credentials/:host', async (req) => {
    const actor = adminOf(req, req.params.id);
    if (!store.removeCredential(req.params.id, req.params.host, actor)) throw new PlatformError(404, 'not-found', t().errors.notFound);
    return { ok: true };
  });

  scope.get<{ Params: { id: string } }>('/:id/codebases', async (req): Promise<CodebaseView[]> => {
    const { role } = roleIn(req, req.params.id);
    // The folder (a path under the server's data dir) is what a form links: members and above may see it; a viewer,
    // who can't link anything, gets the list without it.
    if (role === 'viewer') return store.list(req.params.id);
    return store.list(req.params.id).map((c) => ({ ...c, folder: store.folderOf(req.params.id, c.id) }));
  });

  scope.post<{ Params: { id: string; cbId: string } }>('/:id/codebases/:cbId/refresh', async (req, reply): Promise<CodebaseView> => {
    const actor = adminOf(req, req.params.id);
    const view = await store.refresh(req.params.id, codebaseId(req.params.cbId), actor);
    reply.status(202);
    return view;
  });

  scope.delete<{ Params: { id: string; cbId: string } }>('/:id/codebases/:cbId', async (req) => {
    const actor = adminOf(req, req.params.id);
    await store.remove(req.params.id, codebaseId(req.params.cbId), actor);
    return { ok: true };
  });

  // The upload route in a plugin of its own: the multipart parser is registered for it alone.
  await scope.register(async (up) => {
    await up.register(fastifyMultipart, { limits: { fileSize: store.maxUploadBytes, files: 1, fields: 4, fieldSize: 1024, parts: 6 } });
    up.post<{ Params: { id: string } }>('/:id/codebases', async (req, reply): Promise<CodebaseView> => {
      const ws = req.params.id;
      const actor = adminOf(req, ws);
      if (!req.isMultipart()) {
        const body = parseBody(codebaseGitRequestSchema, req.body);
        const view = await store.addGit(ws, body, actor);
        reply.status(202);
        return view;
      }
      await mkdir(uploadDir, { recursive: true });
      const tmp = join(uploadDir, `.upload-${randomBytes(8).toString('hex')}.zip`);
      let name: string | null = null;
      let haveFile = false;
      try {
        for await (const part of req.parts()) {
          if (part.type === 'field') {
            if (part.fieldname === 'name' && typeof part.value === 'string') name = part.value;
            continue;
          }
          if (part.fieldname !== 'file' || haveFile) { part.file.resume(); continue; }
          await pipeline(part.file, createWriteStream(tmp, { flags: 'wx' }));
          if (part.file.truncated) throw new CodedError(413, t().platform.codebaseTooLarge, 'codebase-too-large');
          haveFile = true;
        }
        if (!haveFile || !name?.trim()) throw new CodedError(400, t().platform.codebaseZipMissing, 'codebase-zip-missing');
        const view = await store.addZip(ws, { name, filePath: tmp }, actor);
        reply.status(202);
        return view;
      } finally {
        await rm(tmp, { force: true }).catch(() => {});
      }
    });
  });
}
