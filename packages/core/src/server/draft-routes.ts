import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { messages, PROJECT_LOCK_SCOPE, type PlatformActor } from '@motion-studio/shared';
import { DraftService, IMAGE_MAX_SIDE, type DraftOwner } from '../creatives/drafts.ts';
import type { DraftPlatform, ProjectRef } from '../creatives/local-sync.ts';
import type { PreviewService } from '../creatives/previews.ts';
import { currentLocale, t } from '../i18n.ts';
import { CodedError, type WorkspaceStore } from '../workspace-store.ts';

/**
 * Remote MCP (spec §5.5): a person's draft, through the core's routes (`P` = `/api/projects/:slug`), for a creative
 * (`P/creatives/:c/draft…`) and for the brand (`P/brand/draft…`, target `@project`):
 *
 * - `POST …/draft` `{ formats? }` opens it (idempotent) → `DraftView`; `DELETE …/draft` discards it;
 * - `GET …/draft/files` → `DraftFile[]`; `GET …/draft/file?path=&offset=&length=&image=1` → `{ text? | base64?, mime, size }`;
 * - `PUT …/draft/file` `{ path, text? | base64? }`, `PATCH …/draft/file` `{ path, oldText, newText }`,
 *   `DELETE …/draft/file?path=`, `POST …/draft/copy-asset` `{ assetPath, to }`;
 * - `POST …/draft/validate` → `{ ok, problems }`, `POST …/draft/rebase` `{ overwrite?, takeServer? }` → `{ conflicts }`,
 *   `POST …/draft/save` `{ message, overwrite?, takeServer? }` → `{ version, created } | { conflicts } | { problems }`
 *   (`created`: false when only `work/` or brand files changed, no new version);
 * - `POST P/creatives/:c/draft/preview-session` `{ format, parentOrigin }` → `PreviewSessionInfo` (spec §5.6): a live preview
 *   of the person's own draft, read-only (it neither takes nor needs the lock).
 *
 * The owner is always the request's actor: nobody reaches another person's draft. The lock is the platform's: its gate
 * takes (or refuses) the creative's (`@project`'s) for every change, and a save or a discard releases it. Registered only
 * behind the platform (`ServerDeps.draftPlatform`, which names the person).
 */

const MiB = 1024 * 1024;
const pathSchema = z.string().min(1).max(1024);
const openSchema = z.strictObject({ formats: z.array(z.string().min(1).max(200)).max(50).optional(), fromVersion: z.number().int().min(1).max(1_000_000).optional() });
const writeSchema = z.strictObject({ path: pathSchema, text: z.string().optional(), base64: z.string().optional() });
const editSchema = z.strictObject({ path: pathSchema, oldText: z.string().min(1), newText: z.string() });
const copySchema = z.strictObject({ assetPath: pathSchema, to: pathSchema });
const overwriteSchema = z.array(z.string().min(1).max(1024)).max(500).optional();
const rebaseSchema = z.strictObject({ overwrite: overwriteSchema, takeServer: overwriteSchema });
const saveSchema = z.strictObject({ message: z.string().trim().min(1).max(500), overwrite: overwriteSchema, takeServer: overwriteSchema });
const readQuery = z.object({
  path: pathSchema,
  offset: z.coerce.number().int().min(0).optional(),
  length: z.coerce.number().int().min(0).max(5 * MiB).optional(),
  image: z.enum(['1']).optional(),
});
const pathQuery = z.object({ path: pathSchema });
const previewSchema = z.strictObject({ format: z.string().min(1).max(200), parentOrigin: z.string().min(1).max(2048) });

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new CodedError(400, messages(currentLocale()).errors.invalidRequestDetail({ detail: r.error.issues[0]?.message ?? '' }), 'invalid-request');
  return r.data;
}

export interface DraftRoutesCtx {
  requireWorkspace: () => WorkspaceStore;
  drafts: DraftService;
  previews: PreviewService;
  platform: DraftPlatform;
  actor: (req: FastifyRequest) => PlatformActor | null;
}

type Params = { slug: string; c?: string };

export function registerDraftRoutes(app: FastifyInstance, ctx: DraftRoutesCtx): void {
  /** The project, the acting person (never from the request's body or query) and the draft's target. */
  const scope = async (req: FastifyRequest<{ Params: Params }>): Promise<{ p: ProjectRef; owner: DraftOwner; target: string }> => {
    const actor = ctx.actor(req);
    if (!actor) throw new CodedError(403, t().platform.roleTooLow, 'role');
    const ws = ctx.requireWorkspace();
    await ws.getProject(req.params.slug); // 404 for unknown projects
    const person = ctx.platform.person();
    return {
      p: { root: ws.root, projectSlug: req.params.slug, projectDir: ws.projectDir(req.params.slug) },
      owner: { userId: actor.userId, name: person.name, email: person.email },
      target: req.params.c ?? PROJECT_LOCK_SCOPE,
    };
  };
  /** The person's lock on the target is freed (a saved or discarded draft), and the draft's preview links end (decision 2245). */
  const release = (p: ProjectRef, owner: DraftOwner, target: string) => {
    ctx.previews.revokeVersion({ creativeDir: ctx.drafts.dir(p, owner, target), n: 0 });
    ctx.platform.released(p.projectSlug, [target]);
  };

  for (const base of ['/api/projects/:slug/creatives/:c/draft', '/api/projects/:slug/brand/draft']) {
    app.post<{ Params: Params }>(base, async (req) => {
      const { p, owner, target } = await scope(req);
      const { formats, fromVersion } = parse(openSchema, req.body);
      if (target === PROJECT_LOCK_SCOPE) return ctx.drafts.open(p, owner, target);
      return ctx.drafts.open(p, owner, target, formats, fromVersion);
    });

    app.delete<{ Params: Params }>(base, async (req) => {
      const { p, owner, target } = await scope(req);
      await ctx.drafts.discard(p, owner, target);
      release(p, owner, target);
      return { ok: true };
    });

    app.get<{ Params: Params }>(`${base}/files`, async (req) => {
      const { p, owner, target } = await scope(req);
      return ctx.drafts.list(p, owner, target);
    });

    app.get<{ Params: Params }>(`${base}/file`, async (req) => {
      const { p, owner, target } = await scope(req);
      const q = parse(readQuery, req.query);
      const range = q.offset !== undefined || q.length !== undefined ? { offset: q.offset ?? 0, length: q.length ?? 5 * MiB } : undefined;
      return ctx.drafts.read(p, owner, target, q.path, range, q.image ? { imageMaxSide: IMAGE_MAX_SIDE } : {});
    });

    // A 5 MiB file as base64 (6.7 MiB) and its JSON fit.
    app.put<{ Params: Params }>(`${base}/file`, { bodyLimit: 8 * MiB }, async (req) => {
      const { p, owner, target } = await scope(req);
      const b = parse(writeSchema, req.body);
      await ctx.drafts.write(p, owner, target, b.path, { ...(b.text !== undefined ? { text: b.text } : {}), ...(b.base64 !== undefined ? { base64: b.base64 } : {}) });
      return { ok: true };
    });

    app.patch<{ Params: Params }>(`${base}/file`, { bodyLimit: 12 * MiB }, async (req) => {
      const { p, owner, target } = await scope(req);
      const b = parse(editSchema, req.body);
      await ctx.drafts.edit(p, owner, target, b.path, b.oldText, b.newText);
      return { ok: true };
    });

    app.delete<{ Params: Params }>(`${base}/file`, async (req) => {
      const { p, owner, target } = await scope(req);
      await ctx.drafts.remove(p, owner, target, parse(pathQuery, req.query).path);
      return { ok: true };
    });

    app.post<{ Params: Params }>(`${base}/copy-asset`, async (req) => {
      const { p, owner, target } = await scope(req);
      const b = parse(copySchema, req.body);
      await ctx.drafts.copyFromAssets(p, owner, target, b.assetPath, b.to);
      return { ok: true };
    });

    app.post<{ Params: Params }>(`${base}/validate`, async (req) => {
      const { p, owner, target } = await scope(req);
      return ctx.drafts.validate(p, owner, target);
    });

    app.post<{ Params: Params }>(`${base}/rebase`, async (req) => {
      const { p, owner, target } = await scope(req);
      const b = parse(rebaseSchema, req.body);
      return ctx.drafts.rebase(p, owner, target, b.overwrite ?? [], b.takeServer ?? []);
    });

    app.post<{ Params: Params }>(`${base}/save`, async (req) => {
      const { p, owner, target } = await scope(req);
      const b = parse(saveSchema, req.body);
      const out = await ctx.drafts.save(p, owner, target, b.message, b.overwrite ?? [], b.takeServer ?? []);
      if ('version' in out) release(p, owner, target);
      return out;
    });
  }

  // A creative draft's live preview (the brand draft has no composition). The draft must be open (404 `draft-missing`).
  app.post<{ Params: Params }>('/api/projects/:slug/creatives/:c/draft/preview-session', async (req) => {
    const { p, owner, target } = await scope(req);
    const b = parse(previewSchema, req.body);
    await ctx.drafts.list(p, owner, target);
    return ctx.previews.mintDraftPreview({ projectDir: p.projectDir, creativeSlug: target }, ctx.drafts.dir(p, owner, target), b.format, b.parentOrigin, currentLocale());
  });
}
