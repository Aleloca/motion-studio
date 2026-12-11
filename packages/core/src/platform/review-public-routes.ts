import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  projectFileSchema, REVIEW_CLIENT_HEADER, REVIEW_CLIENT_KEY_RE, reviewNoteAddSchema, reviewNoteChangeSchema,
  reviewSendSchema, type ReviewNoteView, type ReviewPublicRound, type ReviewPublicState, type ReviewRoundView,
} from '@motion-studio/shared';
import { CreativeStore, isCreativeFolderShape } from '../creatives/creative-store.ts';
import { t } from '../i18n.ts';
import { readJsonFile } from '../json-file.ts';
import { SLUG_RE } from '../workspace-store.ts';
import { clientOf } from './audit.ts';
import { parseBody, type PlatformContext } from './auth-routes.ts';
import { PlatformError } from './guards.ts';
import { sendReviewMedia, type ReviewMediaSigner } from './review-media.ts';
import type { LinkRow } from './review-store.ts';
import type { WorkspaceHost } from './workspace-host.ts';

const MINUTE = 60_000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The one answer for every link the client can no longer open (Review Focus 1): no hint of why. */
const gone = () => new PlatformError(404, 'review-not-found', t().platform.reviewNotFound);
const bad = () => new PlatformError(400, 'invalid-request', t().platform.invalidRequest);

export interface ReviewPublicDeps {
  host: WorkspaceHost;
  signer: ReviewMediaSigner;
  dataDir: string;
  /** Final review A-I1: after every client write (notes, decision): ask for a database backup soon (decision 2065). */
  onChanged?: () => void;
}

/** An open link with what the client page names: the workspace is hydrated, its project and creative exist. */
interface Opened { link: LinkRow; ws: string; project: string; scope: string; projectDir: string; projectName: string; title: string; round: ReviewRoundView | null }

/**
 * Server phase 5 (spec §2.13): the client's side of a review link, on the platform's root app with no session. The token in
 * the path is the capability; it never reaches a log, an audit entry, an error or a media URL. An unknown token, a
 * disabled link, or a link whose workspace, project or creative is gone all answer the same 404 `review-not-found`.
 * Writes need the page's client key (`x-review-client`), are refused on a read-only link (409 `review-read-only`) and on a
 * round that is not the newest open one (409 `review-round-closed`), and are audited as the client and broadcast to the
 * team. Media are served from the round's copies (`outputs/review/<round>/`) with signed, expiring URLs.
 */
export function registerReviewPublicRoutes(app: FastifyInstance, ctx: PlatformContext, deps: ReviewPublicDeps): void {
  const { host, signer } = deps;
  const reviews = host.reviews;

  const clientKey = (req: FastifyRequest): string | null => {
    const v = req.headers[REVIEW_CLIENT_HEADER];
    return typeof v === 'string' && REVIEW_CLIENT_KEY_RE.test(v) ? v : null;
  };
  const projectDirOf = (ws: string, project: string) => join(deps.dataDir, 'workspaces', ws, 'projects', project);

  /** The link a token opens, after hydrating its workspace (Review Focus 5); `gone()` for anything the client cannot open. */
  const open = async (token: string): Promise<Opened> => {
    const found = TOKEN.test(token) ? reviews.resolve(token) : null;
    if (!found || !SLUG_RE.test(found.project) || !isCreativeFolderShape(found.scope)) throw gone();
    try { ctx.workspaces.get(found.ws); } catch { throw gone(); }
    // The core's build hydrates the workspace from the bucket first (a restored server has an empty disk).
    await host.get(found.ws);
    const projectDir = projectDirOf(found.ws, found.project);
    const project = await readJsonFile(join(projectDir, 'project.json'), projectFileSchema).catch(() => null);
    const round = reviews.currentRound(found.link.id);
    const creative = round?.creative ?? found.scope;
    const c = isCreativeFolderShape(creative) ? await new CreativeStore(projectDir).get(creative).catch(() => null) : null;
    if (!project || !c) throw gone();
    return { ...found, projectDir, projectName: project.name, title: c.title, round };
  };

  const audit = (req: FastifyRequest, o: Opened, label: string, action: string, details: Record<string, unknown>) => {
    ctx.audit.append({
      actorType: 'client', actorLabel: label, workspaceId: o.ws, action, target: `${o.project}/${o.scope}`,
      details: { link: o.link.id, ...details }, ip: req.ip, client: clientOf(req.headers['user-agent']),
    });
  };
  /** After a client write: the team's sockets, and a database backup soon (the client's words exist nowhere else). */
  const tell = (o: Opened, event: 'note' | 'sent') => {
    host.broadcast(o.ws, { type: 'review', project: o.project, scope: o.scope, event });
    deps.onChanged?.();
  };

  /** A write: counted (30 a minute per address), the client key required, the link opened. */
  const writer = async (req: FastifyRequest<{ Params: { token: string } }>) => {
    ctx.rateLimit(`review-write:${req.ip}`, 30, MINUTE);
    const key = clientKey(req);
    if (!key) throw bad();
    return { key, o: await open(req.params.token) };
  };

  const publicRound = (link: LinkRow, r: ReviewRoundView | null, key: string | null): ReviewPublicRound | null => {
    if (!r) return null;
    const mine = key ? reviews.notesOf(r.id, key) : new Set<string>();
    const { sentBy: _sentBy, viewedAt: _viewedAt, ...rest } = r;
    return {
      ...rest,
      files: r.files.map((f) => ({
        ...f, url: `/r-media/${link.id}/${r.id}/${encodeURIComponent(f.name)}?s=${signer.sign(link, r.id, f.name)}`,
      })),
      notes: r.notes.map((n) => ({ ...n, mine: mine.has(n.id) })),
    };
  };

  type TokenReq = { Params: { token: string } };
  type NoteReq = { Params: { token: string; note: string } };

  app.get<TokenReq>('/api/review/:token', async (req): Promise<ReviewPublicState> => {
    ctx.rateLimit(`review-read:${req.ip}`, 120, MINUTE);
    const o = await open(req.params.token);
    const key = clientKey(req);
    if (key && o.round && reviews.markViewed(o.round.id, key)) {
      audit(req, o, t().review.clientLabel, 'review.opened', { round: o.round.number });
    }
    return {
      link: { id: o.link.id, status: o.link.status === 'read-only' ? 'read-only' : 'open', locale: o.link.locale },
      project: { name: o.projectName },
      creative: { title: o.title },
      round: publicRound(o.link, o.round, key),
      previous: publicRound(o.link, reviews.previousRound(o.link.id), key),
    };
  });

  app.post<TokenReq>('/api/review/:token/notes', async (req): Promise<ReviewNoteView & { mine: true }> => {
    const { key, o } = await writer(req);
    const body = parseBody(reviewNoteAddSchema, req.body);
    const round = UUID.test(body.round) ? reviews.roundOfLink(o.link.id, body.round) : null;
    if (!round) throw gone();
    const note = reviews.addNote(round.id, { file: body.file, t: body.t, x: body.x, y: body.y, text: body.text, author: body.author, clientKey: key });
    audit(req, o, note.author, 'review.note.added', { round: round.number, note: note.id });
    tell(o, 'note');
    return { ...note, mine: true };
  });

  /** A note of this link (another link's, or none: the same 404). */
  const noteOf = (o: Opened, noteId: string) => {
    const info = reviews.noteInfo(noteId);
    if (!info || info.linkId !== o.link.id) throw gone();
    return info;
  };

  app.patch<NoteReq>('/api/review/:token/notes/:note', async (req): Promise<ReviewNoteView & { mine: true }> => {
    const { key, o } = await writer(req);
    const info = noteOf(o, req.params.note);
    const { text } = parseBody(reviewNoteChangeSchema, req.body);
    const note = reviews.changeNote(req.params.note, key, text);
    audit(req, o, info.author, 'review.note.changed', { round: info.round, note: note.id });
    tell(o, 'note');
    return { ...note, mine: true };
  });

  app.delete<NoteReq>('/api/review/:token/notes/:note', async (req) => {
    const { key, o } = await writer(req);
    const info = noteOf(o, req.params.note);
    reviews.removeNote(req.params.note, key);
    audit(req, o, info.author, 'review.note.removed', { round: info.round, note: req.params.note });
    tell(o, 'note');
    return { ok: true };
  });

  app.post<TokenReq>('/api/review/:token/send', async (req) => {
    const { o } = await writer(req);
    const body = parseBody(reviewSendSchema, req.body);
    const round = UUID.test(body.round) ? reviews.roundOfLink(o.link.id, body.round) : null;
    if (!round) throw gone();
    reviews.send(round.id, { decision: body.decision, message: body.message, author: body.author });
    audit(req, o, body.author, 'review.sent', { round: round.number, decision: body.decision });
    tell(o, 'sent');
    return { ok: true };
  });

  // ---- media ----

  type MediaReq = { Params: { link: string; round: string; file: string }; Querystring: { s?: string } };
  app.get<MediaReq>('/r-media/:link/:round/:file', async (req, reply): Promise<FastifyReply> => {
    ctx.rateLimit(`review-media:${req.ip}`, 600, MINUTE);
    const { link: linkId, round: roundId, file } = req.params;
    const link = UUID.test(linkId) && UUID.test(roundId) ? reviews.linkById(linkId) : null;
    if (!link || link.status === 'disabled' || !SLUG_RE.test(link.project)) throw gone();
    // Only a file of that round of that link: anything else is not there.
    const round = reviews.roundOfLink(link.id, roundId);
    if (!round || !round.files.some((f) => f.name === file) || !isCreativeFolderShape(round.creative)) throw gone();
    if (!signer.verify(link, round.id, file, typeof req.query.s === 'string' ? req.query.s : undefined)) {
      throw new PlatformError(403, 'review-media-expired', t().platform.reviewMediaExpired);
    }
    try { ctx.workspaces.get(link.workspace_id); } catch { throw gone(); }
    await host.get(link.workspace_id);
    // Confined under the workspace's projects folder: no symlink anywhere from the project down to the copy.
    const sent = await sendReviewMedia(reply, join(deps.dataDir, 'workspaces', link.workspace_id, 'projects'),
      `${link.project}/creatives/${round.creative}/outputs/review/${round.id}/${file}`);
    if (sent === false) throw gone();
    return sent;
  });

}
