import { lockScopeOf, reviewRoundTakesReplies, type ServerMessage } from '@motion-studio/shared';
import type { ReviewHooks } from '../creatives/review-publish.ts';
import { t } from '../i18n.ts';
import type { AuditLog } from './audit.ts';
import { PlatformError } from './guards.ts';
import type { ReviewStore } from './review-store.ts';
import type { StorageService } from './storage/storage-service.ts';

export interface ReviewHooksDeps {
  reviews: ReviewStore;
  /** The bucket mirror; null when storage is off (nothing to wait for). */
  storage: Pick<StorageService, 'syncUnitNow'> | null;
  audit: AuditLog;
  broadcast(ws: string, m: ServerMessage): void;
  /** Where a failure after the round is recorded goes (the audit, the socket): the round stands. Default: console.error. */
  logError?: (err: unknown) => void;
  /**
   * Final review A-I1: called after every recorded change (a round, replies). Review data lives only in the platform
   * database: the host asks for a database backup soon (decision 2065), like workspaces and members.
   */
  onChanged?: () => void;
}

const noLink = () => new PlatformError(409, 'review-no-link', t().platform.reviewNoLink);
const closed = () => new PlatformError(409, 'review-round-closed', t().platform.reviewRoundClosed);
const bad = () => new PlatformError(400, 'invalid-request', t().platform.invalidRequest);

/**
 * Server phase 5: the review seam of workspace `ws` (`ServerDeps.review`), on the platform's review store. One link per
 * creative group: a creative's link is its scope's (`lockScopeOf`, so a variant `foo~b` shares `foo`'s), and the rounds name
 * the variant they show. Every change is audited (by link id and round number, never by token) and broadcast to the
 * workspace's sockets as `{ type: 'review', project, scope, event }`.
 */
export function reviewHooksFor(ws: string, deps: ReviewHooksDeps): ReviewHooks {
  const { reviews, audit } = deps;
  const linkOf = (project: string, creative: string) => reviews.linkOf(ws, project, lockScopeOf(creative));
  const tell = (project: string, scope: string, event: 'published' | 'replied') => deps.broadcast(ws, { type: 'review', project, scope, event });
  /** After a recorded change: never fails the change (the backup is only asked for). */
  const changed = () => { try { deps.onChanged?.(); } catch (err) { (deps.logError ?? console.error)(err); } };
  return {
    hasLink: (project, creative) => linkOf(project, creative) !== null,

    publish: async ({ id, project, creative, version, files, changelog, actor }) => {
      const link = linkOf(project, creative);
      if (!link) throw noLink();
      const round = reviews.addRound(link.id, { id, creative, version, files, changelog, by: actor });
      changed();
      // Recorded: from here on nothing may fail the publication (its copies would be removed under a live round).
      try {
        audit.append({
          actorType: 'user', actorId: actor.userId, actorLabel: actor.label, workspaceId: ws, action: 'review.published',
          target: `${project}/${link.scope}`, details: { link: link.id, round: round.number, creative, version, files: files.length },
        });
        tell(project, link.scope, 'published');
      } catch (err) {
        (deps.logError ?? console.error)(err);
      }
      return round;
    },

    persist: async (projectDir) => {
      if (!deps.storage) return true;
      try { return await deps.storage.syncUnitNow(projectDir); } catch { return false; }
    },

    feedback: (project, creative) => {
      const link = linkOf(project, creative);
      const round = link ? reviews.currentRound(link.id) : null;
      if (!link || !round) return null;
      return { link: { status: link.status, locale: link.locale }, round, previous: reviews.previousRound(link.id) };
    },

    userName: (userId) => reviews.userName(userId),

    linkLocale: (project, creative) => linkOf(project, creative)?.locale ?? null,

    reply: (project, creative, actor, replies) => {
      const link = linkOf(project, creative);
      if (!link) throw noLink();
      if (replies.length === 0) throw bad();
      // Task 4 ruling: any round of this link the client sent (sent or imported), also after a newer round was published (the
      // agent answers the notes once the new version is out). Final review A-M2/B-I2: also an `open` round that is no longer
      // the newest (superseded before the client sent it: they said it another way). Only the newest `open` round is refused:
      // the client is still writing there. A note of another link is refused the same way. One round per call (its audit
      // names it).
      const infos = replies.map((r) => reviews.noteInfo(r.note));
      const first = infos[0];
      if (!first || !infos.every((i) => i && i.linkId === link.id && i.roundId === first.roundId)) throw closed();
      const round = reviews.roundOfLink(link.id, first.roundId);
      if (!round || !reviewRoundTakesReplies(round, reviews.currentRound(link.id)?.id ?? null)) throw closed();
      reviews.replyAll(replies.map((r) => ({ noteId: r.note, input: { status: r.status, text: r.text, authorType: actor.type, authorLabel: actor.label } })));
      changed();
      try {
        audit.append({
          actorType: actor.type, actorId: actor.userId ?? null, actorLabel: actor.label, workspaceId: ws, action: 'review.replied',
          target: `${project}/${link.scope}`, details: { link: link.id, round: round.number, replies: replies.length },
        });
        tell(project, link.scope, 'replied');
      } catch (err) {
        (deps.logError ?? console.error)(err);
      }
      return reviews.roundOfLink(link.id, round.id)!;
    },
  };
}
