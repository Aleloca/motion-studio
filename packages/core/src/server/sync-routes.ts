import type { FastifyInstance } from 'fastify';
import { messages } from '@motion-studio/shared';
import { currentLocale } from '../i18n.ts';
import { syncBodySchema, type LocalSyncService } from '../creatives/local-sync.ts';
import { CodedError, type WorkspaceStore } from '../workspace-store.ts';

/**
 * Server phase 7: `POST /api/projects/:slug/sync` (`LocalSyncService`): a commit pushed by the plugin of a person's own
 * Claude Code becomes the creatives' new versions. `{ base, commit, ref, message, dryRun? }` → `{ head, versions, changed }`.
 * Refusals, each `{ code, error }`: 400 `invalid-request`, 404 `sync-commit-missing`, 409 `sync-behind`, 409 `sync-busy`,
 * 422 `sync-problems` (with `problems`), 423 `locked`. Registered only behind the platform (`ServerDeps.pluginSync`).
 */
export function registerSyncRoutes(app: FastifyInstance, ctx: { requireWorkspace: () => WorkspaceStore; sync: LocalSyncService }) {
  app.post<{ Params: { slug: string } }>('/api/projects/:slug/sync', async (req) => {
    const locale = currentLocale();
    const ws = ctx.requireWorkspace();
    await ws.getProject(req.params.slug); // 404 for unknown projects
    const parsed = syncBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new CodedError(400, messages(locale).errors.invalidRequestDetail({ detail: parsed.error.issues[0]?.message ?? '' }), 'invalid-request');
    }
    return ctx.sync.sync({ root: ws.root, projectSlug: req.params.slug, projectDir: ws.projectDir(req.params.slug) }, parsed.data, locale);
  });
}
