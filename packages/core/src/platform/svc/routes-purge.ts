import { z } from 'zod';
import { auditActorOf } from '../audit.ts';
import { clientActor } from './clients.ts';
import { SvcError } from './errors.ts';
import { registerSvcRoute, type SvcContext } from './facade.ts';
import type { SvcKind } from './objects.ts';
import { own, param } from './routes-creatives.ts';

/**
 * Service API (spec §7): true deletion. A DELETE is always a purge (`?purge=true` is accepted and changes nothing): no copy of
 * the object's bytes is left in the project, the downloads, the bucket or git. It answers `{ purged: true }` once done, or
 * `202 { jobId }` when it takes longer than 30 seconds; the `*.purged` event follows either way. A purged object answers 410
 * `purged` from then on, and its externalRef stays taken.
 */

const purgedOut = z.object({ purged: z.literal(true) });
const pendingOut = z.object({ jobId: z.string() });

const AFTER = 'Answers { purged: true } once done, or 202 { jobId } when the purge takes longer than 30 seconds (GET /jobs/:j follows it); the event follows either way. `?purge=true` is accepted: a DELETE is always a purge. Asked again, a purged object answers 410 purged; its externalRef stays taken (a new object with it is refused, 409 external-ref-taken). 409 purge-incomplete: the bytes are still in the project\'s git history (never for a project made through this API).';

async function purgeOwn(ctx: SvcContext, kind: Exclude<SvcKind, 'job'>, id: string): Promise<{ status: number; body: unknown }> {
  const object = own(ctx, kind, id);
  if (kind === 'creative' && ctx.locks) {
    // The creative's lock rules: one held by anyone but the client (and its own agent runs) refuses the purge.
    const held = ctx.locks.peek(object.workspaceId, object.projectSlug, object.internalId, clientActor(ctx.client));
    if (held) throw new SvcError(409, 'conflict', 'The creative is locked by someone else: retry once the lock is released.');
  }
  return ctx.purges.answer(object, auditActorOf(clientActor(ctx.client)));
}

const responses = { 200: { description: 'Purged', schema: purgedOut }, 202: { description: 'Still purging', schema: pendingOut } };

registerSvcRoute({
  method: 'DELETE', path: '/assets/:a',
  openapi: {
    summary: 'Purge an asset',
    description: `Removes the asset for good: the file and its metadata, every copy the agent made in the project, the outputs and exports of the versions that used it (those versions stay, marked as such, and cannot be exported again: a new turn makes a new version), its caches and downloads, and its copies in the server's bucket. Every running job of the project is cancelled first (an agent could be copying the asset), and no job starts in the project while the purge runs (409 conflict). ${AFTER}`,
    responses,
  },
  handler: async (ctx, req) => purgeOwn(ctx, 'asset', param(req, 'a')),
});

registerSvcRoute({
  method: 'DELETE', path: '/creatives/:c',
  openapi: {
    summary: 'Purge a creative',
    description: `Removes the creative for good: its folder (brief, compositions, versions, renders), its exports and caches, its jobs' records, and its copies in the server's bucket. Its running jobs are cancelled first. 409 conflict while someone else holds its lock. ${AFTER}`,
    responses,
  },
  handler: async (ctx, req) => purgeOwn(ctx, 'creative', param(req, 'c')),
});

registerSvcRoute({
  method: 'DELETE', path: '/projects/:p',
  openapi: {
    summary: 'Purge a project',
    description: `Removes the project for good (never to a trash): its folder, its unit in the server's bucket with every copy, its downloads, its assets, creatives and jobs. Its running jobs are cancelled first. ${AFTER}`,
    responses,
  },
  handler: async (ctx, req) => purgeOwn(ctx, 'project', param(req, 'p')),
});
