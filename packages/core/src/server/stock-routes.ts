import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ServerMessage } from '@motion-studio/shared';
import { z } from 'zod';
import { jobHttp, paidHelpers } from '../bridge/provider-tools.ts';
import type { Git } from '../git.ts';
import { t } from '../i18n.ts';
import { LibraryStore } from '../library/library-store.ts';
import type { MediaTools } from '../media/media-tools.ts';
import { saveGeneratedFile } from '../providers/files.ts';
import { ProviderError } from '../providers/http.ts';
import type { KeyCheckCache } from '../providers/key-check.ts';
import type { LookupFn, Transport } from '../providers/safe-fetch.ts';
import { stockDownload, stockSearch } from '../providers/stock.ts';
import type { SecretsVault } from '../secrets/vault.ts';
import { CodedError, WorkspaceError, type WorkspaceStore } from '../workspace-store.ts';

export interface StockRoutesContext {
  requireWorkspace: () => WorkspaceStore; vault: SecretsVault; keyChecks: KeyCheckCache; media: MediaTools; git: Pick<Git, 'commitAll'>;
  broadcast: (m: ServerMessage) => void;
  /** Default: the real fetch, downloads through the pinned-DNS node transport. Tests inject a fake fetch. */
  http: { fetch?: typeof fetch; transport?: Transport; lookup?: LookupFn };
}

const provider = z.enum(['pexels', 'unsplash']);
const kind = z.enum(['photo', 'video']).optional();
const searchBody = z.object({
  provider, query: z.string().trim().min(1).max(200), kind, orientation: z.enum(['landscape', 'portrait', 'square']).optional(),
  limit: z.number().int().min(1).max(20).optional(),
}).strict();
const downloadBody = z.object({ provider, id: z.string().min(1).max(100), kind }).strict();

const parse = <T>(schema: z.ZodType<T>, raw: unknown): T => {
  const r = schema.safeParse(raw ?? {});
  if (!r.success) throw new CodedError(400, t().errors.invalidRequest, 'invalid-request');
  return r.data;
};
/** A provider's refusal as the route's answer (its own 400/404/429, anything else 503), as the voices routes do. */
const answered = async <T>(run: () => Promise<T>): Promise<T> => {
  try { return await run(); } catch (e) {
    if (e instanceof ProviderError) throw new WorkspaceError(e.status === 400 || e.status === 404 || e.status === 429 ? e.status : 503, e.message);
    throw e;
  }
};

/**
 * Server phase 7 (the plugin): the bridge's `stock_search` and `stock_download` as project routes, with the workspace's
 * keys. Free: no confirmation and no budget.
 * - `POST /api/projects/:slug/stock/search` `{ provider, query, kind?, orientation?, limit? }` → `{ results }`.
 * - `POST /api/projects/:slug/stock/download` `{ provider, id, kind? }` → `{ file }` (`assets/stock/…`): saved into the
 *   project's library with its attribution, then committed (a plugin pull sees it).
 */
export function registerStockRoutes(app: FastifyInstance, ctx: StockRoutesContext): void {
  const { keyOf, withKeyCheck } = paidHelpers({ vault: ctx.vault, keyChecks: ctx.keyChecks });
  /** No job to cancel: a request's calls end with the provider's own timeouts. */
  const http = () => jobHttp(ctx.http, { signal: new AbortController().signal });
  const project = async (slug: string) => {
    const ws = ctx.requireWorkspace();
    await ws.getProject(slug);
    return ws.projectDir(slug);
  };

  app.post<{ Params: { slug: string } }>('/api/projects/:slug/stock/search', async (req) => {
    const b = parse(searchBody, req.body);
    await project(req.params.slug);
    return answered(async () => {
      const apiKey = await keyOf(b.provider);
      const results = await withKeyCheck(b.provider, apiKey, 'search', () => stockSearch({ ...http(), apiKey }, {
        provider: b.provider, query: b.query, kind: b.kind ?? 'photo', orientation: b.orientation, limit: b.limit ?? 10,
      }));
      return { results };
    });
  });

  app.post<{ Params: { slug: string } }>('/api/projects/:slug/stock/download', async (req) => {
    const b = parse(downloadBody, req.body);
    const slug = req.params.slug;
    const projectDir = await project(slug);
    const d = await answered(async () => {
      const apiKey = await keyOf(b.provider);
      return withKeyCheck(b.provider, apiKey, 'search', () => stockDownload({ ...http(), apiKey }, { provider: b.provider, id: b.id, kind: b.kind ?? 'photo' }));
    });
    const file = await saveGeneratedFile(projectDir, 'stock', `${b.provider}-${b.id}.${d.ext}`, d.bytes);
    try {
      await new LibraryStore(projectDir, ctx.media).registerAssets([
        { file, origin: 'stock', sourceUrl: d.sourceUrl, description: d.attribution, tags: ['stock', b.provider], attribution: d.attribution },
      ]);
    } catch (e) {
      await rm(join(projectDir, 'assets', ...file.split('/')), { force: true }).catch(() => {});
      throw e;
    }
    ctx.broadcast({ type: 'library', project: slug });
    await ctx.git.commitAll(projectDir, t().jobs.stockAssetCommit({ file }));
    return { file: `assets/${file}` };
  });
}
