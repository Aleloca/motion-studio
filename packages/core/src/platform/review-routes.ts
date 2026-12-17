import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  reviewLinkCreateSchema, reviewLinkStatusSchema, reviewTeamReplySchema, type ReviewLinkView, type ReviewRoundView, type User,
} from '@motion-studio/shared';
import { CREATIVE_SLUG_RE, CreativeStore } from '../creatives/creative-store.ts';
import { feedbackText } from '../creatives/review-tools.ts';
import { t } from '../i18n.ts';
import { SLUG_RE } from '../workspace-store.ts';
import { parseBody, type PlatformContext } from './auth-routes.ts';
import { actingRole, PlatformError, pluginVia, requestActor, requireTotpIfNeeded } from './guards.ts';
import { reviewHooksFor } from './review-hooks.ts';
import { REVIEW_MAX_NAME, type LinkRow } from './review-store.ts';
import type { WorkspaceHost } from './workspace-host.ts';

export interface ReviewRoutesDeps {
  host: WorkspaceHost;
  dataDir: string;
  /** `PLATFORM_ORIGIN`: the links' base; unset, the request's own scheme and `Host` (like the invite links). */
  origin?: string;
  logError: (err: unknown) => void;
  /** Final review A-I1: after every change (link, reply): ask for a database backup soon (decision 2065). */
  onChanged?: () => void;
}

const notFound = () => new PlatformError(404, 'not-found', t().errors.notFound);

/**
 * Server phase 5 (spec §2.13, §9, §13): the team's side of a creative group's review link, under `/api/w/:id/review/:project/:scope`
 * (`scope` = `lockScopeOf(creative)`). Every role reads it; members, workspace admins and server admins create it, change its
 * status, regenerate its token and answer a client's notes; viewers get 403 `role` on those. Phase 7: `GET …/feedback`
 * answers `{ text }`, what the server agent's `check_feedback` says (every role). Every id is checked against the
 * request's workspace and group (review T1-M1): a note of another link is 404. Each change is audited by link id (never
 * the token) and broadcast to the workspace as `{ type: 'review', event: 'link' }`.
 */
export function registerReviewRoutes(scope: FastifyInstance, ctx: PlatformContext, deps: ReviewRoutesDeps): void {
  const { host } = deps;
  const reviews = host.reviews;

  const reader = (req: FastifyRequest<{ Params: Params }>) => {
    const s = requireTotpIfNeeded(req);
    const { id, project, scope: group } = req.params;
    const role = ctx.workspaces.roleOf(s.user, id);
    if (role === null) throw notFound();
    try { ctx.workspaces.get(id); } catch { throw notFound(); }
    // A group's scope is a creative's own slug (never a variant's `~` slug).
    if (!SLUG_RE.test(project) || !CREATIVE_SLUG_RE.test(group)) throw notFound();
    return { user: s.user, role };
  };
  const editor = (req: FastifyRequest<{ Params: Params }>): User => {
    const { user, role } = reader(req);
    if (role === 'viewer' && !user.isAdmin) throw new PlatformError(403, 'role', t().platform.roleTooLow);
    return user;
  };
  const base = (req: FastifyRequest) => (deps.origin ? new URL(deps.origin).origin : `${req.protocol}://${req.headers.host ?? 'localhost'}`);
  const view = (req: FastifyRequest<{ Params: Params }>): ReviewLinkView | null =>
    reviews.ofScope(req.params.id, req.params.project, req.params.scope, base(req));
  const mustLink = (req: FastifyRequest<{ Params: Params }>): LinkRow => {
    const link = reviews.linkOf(req.params.id, req.params.project, req.params.scope);
    if (!link) throw notFound();
    return link;
  };
  const changed = (req: FastifyRequest<{ Params: Params }>, user: User, action: string, details: Record<string, unknown>) => {
    const { id, project, scope: group } = req.params;
    ctx.audit.append({
      ...requestActor(req, user), workspaceId: id, action, target: `${project}/${group}`, details,
    });
    host.broadcast(id, { type: 'review', project, scope: group, event: 'link' });
    deps.onChanged?.();
  };

  /** The workspace's review seam, as its core's agent sees it (no bucket to wait for here). */
  const hooksOf = (ws: string) => reviewHooksFor(ws, {
    reviews, storage: null, audit: ctx.audit, broadcast: (w, m) => host.broadcast(w, m), logError: deps.logError,
    ...(deps.onChanged ? { onChanged: deps.onChanged } : {}),
  });

  type Params = { id: string; project: string; scope: string };
  type Req = { Params: Params };
  const path = '/:id/review/:project/:scope';

  scope.get<Req>(path, async (req): Promise<ReviewLinkView | null> => {
    reader(req);
    return view(req);
  });

  // Phase 7: the client's feedback as text for a model (the plugin's `check_feedback`): the server agent's very text.
  scope.get<Req>(`${path}/feedback`, async (req): Promise<{ text: string }> => {
    reader(req);
    return { text: feedbackText(hooksOf(req.params.id), req.params.project, req.params.scope) };
  });

  scope.post<Req>(`${path}/link`, async (req): Promise<ReviewLinkView> => {
    const user = editor(req);
    const { locale } = parseBody(reviewLinkCreateSchema, req.body);
    const { id, project, scope: group } = req.params;
    // Only for a creative that exists (the workspace hydrated first, like any request to its core).
    await host.get(id);
    const exists = await new CreativeStore(join(deps.dataDir, 'workspaces', id, 'projects', project)).get(group).then(() => true, () => false);
    if (!exists) throw notFound();
    const role = actingRole(req, ctx.workspaces.roleOf(user, id)!);
    const { link } = reviews.create(id, project, group, locale, { userId: user.id, label: user.email, role, ...pluginVia(req) });
    changed(req, user, 'review.link.created', { link: link.id, locale });
    return view(req)!;
  });

  scope.patch<Req>(`${path}/link`, async (req): Promise<ReviewLinkView> => {
    const user = editor(req);
    const { status } = parseBody(reviewLinkStatusSchema, req.body);
    const link = mustLink(req);
    reviews.setStatus(link.id, status);
    changed(req, user, 'review.link.status', { link: link.id, status });
    return view(req)!;
  });

  scope.post<Req>(`${path}/link/regenerate`, async (req): Promise<ReviewLinkView> => {
    const user = editor(req);
    const link = mustLink(req);
    reviews.regenerate(link.id);
    changed(req, user, 'review.link.regenerated', { link: link.id, generation: link.generation + 1 });
    return view(req)!;
  });

  scope.post<{ Params: Params & { note: string } }>(`${path}/notes/:note/replies`, async (req): Promise<ReviewRoundView> => {
    const user = editor(req);
    const { status, text } = parseBody(reviewTeamReplySchema, req.body);
    const link = mustLink(req);
    // Review T1-M1: the note must be one of this link's (another workspace's or group's note is not there).
    const info = reviews.noteInfo(req.params.note);
    if (!info || info.linkId !== link.id) throw notFound();
    const hooks = hooksOf(req.params.id);
    // Final review A-M3: a name may be up to 200 characters, a reply's label 80: cut it (as the agent's label is).
    const label = user.name.slice(0, REVIEW_MAX_NAME).trim() || user.email.slice(0, REVIEW_MAX_NAME);
    // Remote MCP: the audit names the person through their connector (client `mcp`), as the link's other changes do.
    const audit = pluginVia(req).via ? { audit: requestActor(req, user) } : {};
    return hooks.reply(req.params.project, req.params.scope, { type: 'user', label, userId: user.id, ...audit }, [{ note: req.params.note, status, text }]);
  });
}
