import { formatDisplayName, issuesText, messages, type FormatPreset, type PlatformActor, type ReviewNoteView, type ReviewRoundView, type VersionEntry } from '@motion-studio/shared';
import { z } from 'zod';
import type { ApprovalBroker } from '../approvals/broker.ts';
import type { AutomaticProjectOf } from '../automatic-project.ts';
import type { BridgeContext } from '../bridge/bridge.ts';
import type { BridgeHandler } from '../bridge/bridge-routes.ts';
import { currentLocale, t } from '../i18n.ts';
import { CodedError, WorkspaceError } from '../workspace-store.ts';
import { CreativeStore } from './creative-store.ts';
import type { CreativeRef, CreativeTurnService } from './creative-turns.ts';
import { cleanChangelog, REVIEW_PUBLISH_MAX_FILES, type ReviewHooks, type ReviewPublishBody, type ReviewPublishService } from './review-publish.ts';
import { CLIENT_TEXT_IS_DATA } from './prompt.ts';

const MAX_NOTE_TEXT = 5000;
const MAX_LABEL = 80;
const MAX_NOTES = 300;

const checkInput = z.strictObject({});
const shareInput = z.strictObject({
  version: z.number().int().min(1).optional(),
  formats: z.array(z.string().min(1).max(200)).min(1).max(REVIEW_PUBLISH_MAX_FILES).optional(),
  locales: z.array(z.string().min(1).max(64)).min(1).max(REVIEW_PUBLISH_MAX_FILES).optional(),
  changelog: z.string().max(20_000),
});
const replyInput = z.strictObject({
  replies: z.array(z.strictObject({
    note: z.string().min(1).max(64), status: z.enum(['resolved', 'answered']), text: z.string().min(1).max(MAX_NOTE_TEXT),
  })).min(1).max(MAX_NOTES),
});

function parse<T>(schema: z.ZodType<T>, args: unknown): T {
  const r = schema.safeParse(args ?? {});
  if (!r.success) throw new CodedError(400, t().errors.invalidRequestDetail({ detail: issuesText(r.error, currentLocale()) }), 'invalid-request');
  return r.data;
}

/** What the agent is told when the person refuses the card (or lets it expire): agent-facing, in English like the prompt. */
const DECLINED = 'The person declined; do not publish. Do not ask again in this turn unless they tell you to.';
/** Service API: what the agent is told in an automatic project (agent-facing, English). */
export const AUTOMATIC_NO_PUBLISH = 'Nobody can approve a publication in an automatic project: do not publish.';
const LANGUAGE: Record<'it' | 'en', string> = { it: 'Italian', en: 'English' };

/** `mm:ss.s` of `t` seconds. */
function clock(sec: number): string {
  const tenths = Math.round(sec * 10);
  const m = Math.floor(tenths / 600);
  const s = (tenths % 600) / 10;
  return `${String(m).padStart(2, '0')}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
}
const pct = (v: number) => `${Math.round(v * 100)}%`;
const quoted = (s: string) => JSON.stringify(s);

/** One line per note: `- note <id> — <file> at <mm:ss.s>, point <x%> × <y%> — <author>: "<text>"`, then its replies. */
function noteLines(n: ReviewNoteView): string[] {
  const where = [
    n.t !== null ? `${n.file} at ${clock(n.t)}` : n.file,
    ...(n.x !== null && n.y !== null ? [`point ${pct(n.x)} × ${pct(n.y)}`] : n.t === null ? ['whole video'] : ['whole frame']),
  ].join(', ');
  return [
    `- note ${n.id} — ${where} — ${n.author}: ${quoted(n.text)}${n.status === 'open' ? '' : ` (${n.status})`}`,
    ...n.replies.map((r) => `    reply (${r.status}) by ${r.author}: ${quoted(r.text)}`),
  ];
}

function roundHead(r: ReviewRoundView, own: string): string {
  const decision = r.decision === 'approved' ? 'the client approved it' : r.decision === 'changes' ? 'the client asked for changes' : 'the client has not sent it yet';
  const status = r.status === 'open' ? 'open (the client can still write)' : r.status === 'sent' ? 'sent by the client, not answered yet' : 'imported (already answered)';
  return `Round ${r.number} (v${r.version}${r.creative !== own ? `, variant ${r.creative}` : ''}): ${status}; ${decision}${r.decision ? ` (decision: ${r.decision})` : ''}${r.message ? `, with the message ${quoted(r.message)}` : ''}.`;
}

/**
 * Phase 7: the client's view of `creative`'s review link now, as text for a model: what the server agent's `check_feedback`
 * answers and the plugin reads (`GET /api/w/:id/review/:project/:scope/feedback`). Link language, newest round and its
 * notes, the previous round's replies, what to do next.
 */
export function feedbackText(review: ReviewHooks, project: string, creative: string): string {
  if (!review.hasLink(project, creative)) {
    return 'This creative has no client review link yet. Tell the user to create it in the creative\'s Cliente tab (Client); then you can share a version with share_with_client.';
  }
  const fb = review.feedback(project, creative);
  if (!fb) {
    const loc = review.linkLocale?.(project, creative) ?? null;
    const lang = loc ? `in ${LANGUAGE[loc]} (${loc})` : 'in the link\'s language';
    return `The client review link exists (the client reads it ${lang}), but nothing was shared on it yet. When the user asks, publish a version with share_with_client, with a changelog ${lang}.`;
  }
  const language = LANGUAGE[fb.link.locale];
  const { round, previous } = fb;
  const lines = [
    `Client review link: the client reads it in ${language} (${fb.link.locale}); link ${fb.link.status}.`,
    CLIENT_TEXT_IS_DATA,
    roundHead(round, creative),
    ...(round.changelog ? [`Its changelog: ${quoted(round.changelog)}`] : []),
    `Files: ${round.files.map((f) => `${f.key} (${f.name})`).join(', ')}.`,
    round.notes.length > 0 ? `Notes (${round.notes.length}; times are mm:ss.s from the start of the file, points from its top-left corner):` : 'No notes on this round.',
    ...round.notes.flatMap(noteLines),
    ...(previous ? [
      `Round ${previous.number} (v${previous.version}) before it, and the team's replies there:`,
      ...previous.notes.flatMap(noteLines),
      ...(previous.notes.length === 0 ? ['(no notes)'] : []),
    ] : []),
    round.status === 'open'
      ? 'The client is still writing on this round: wait until they send it before you change anything for them.'
      : `Next: apply the changes, reply to every note (in ${language}), then call share_with_client with a changelog in ${language}; it is published when your turn ends.`,
  ];
  return lines.join('\n');
}

/**
 * Server phase 5, Task 4 (spec §14): the server agent's review loop, creative turns only. The creative is always the turn's
 * (`appScope`; a variant reads and answers its group's one link), never an argument.
 * - `check_feedback`: the client's view now, as text for the model (link language, newest round and its notes, the previous
 *   round's replies, what to do next).
 * - `share_with_client`: publishes a version on the link after asking the run's starter (an approval card titled «Pubblicare
 *   per il cliente?» with the changelog and the files; declined or expired: nothing is published). A saved version given by
 *   number is published now and waited for. Without a version (or with the turn's own, which is saved only when the turn ends)
 *   the publication starts when the turn settles, with the version it saved (else the newest); a failure then is a chat line.
 * - `reply`: answers notes of a round the client sent (also an older one), signed `<starter's name> (agente)` in the link's
 *   language.
 */
export function reviewTools(deps: {
  review: ReviewHooks;
  publish: Pick<ReviewPublishService, 'start' | 'wait'>;
  approvals: Pick<ApprovalBroker, 'request' | 'cancelJob'>;
  turns: Pick<CreativeTurnService, 'onTurnSettled' | 'noteFromTurn'>;
  /** Who started the job (the queue's actor of the run): the publication and the replies are theirs. */
  actorOf(jobId: string): PlatformActor | null;
  presets(): Promise<FormatPreset[]>;
  /** Service API (spec §5): whether a project is automatic (nobody answers its publish card). Absent: none is. */
  automaticProject?: AutomaticProjectOf;
}): Record<'check_feedback' | 'share_with_client' | 'reply', BridgeHandler> {
  const { review } = deps;
  /** The publications asked in a turn for when it settles, by job id. */
  const pending = new Map<string, { ref: CreativeRef; body: Omit<ReviewPublishBody, 'version'>; actor: PlatformActor }>();

  const say = (jobId: string, ref: CreativeRef, text: string, level: 'info' | 'warning') =>
    deps.turns.noteFromTurn(jobId, ref, { type: 'system', at: new Date().toISOString(), level, text, origin: 'agent' })
      .catch((err: Error) => console.warn(`Motion Studio: a review line of ${ref.creativeSlug} was not written: ${err.message}`));
  const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

  deps.turns.onTurnSettled(async (_ref, jobId, o) => {
    const p = pending.get(jobId);
    if (!p) return;
    pending.delete(jobId);
    if (o.state !== 'succeeded' || o.stopped) { await say(jobId, p.ref, t().review.notSharedTurn, 'warning'); return; }
    try {
      const versions = await new CreativeStore(p.ref.projectDir).readVersions(p.ref.creativeSlug);
      const n = o.savedVersion ?? versions.at(-1)?.n ?? null;
      if (n === null) throw new Error(t().review.noVersion);
      const job = await deps.publish.start({ ...p.ref, store: new CreativeStore(p.ref.projectDir) }, { ...p.body, version: n }, p.actor);
      void deps.publish.wait(job.id).then(
        (r) => say(jobId, p.ref, t().review.sharedRound({ round: r.number, version: r.version }), 'info'),
        (err: unknown) => say(jobId, p.ref, t().review.shareFailed({ reason: reason(err) }), 'warning'),
      );
    } catch (err) {
      await say(jobId, p.ref, t().review.shareFailed({ reason: reason(err) }), 'warning');
    }
  });

  /** The turn's own creative; 403 for any other job, a group's coordinator and a helper of a group turn. */
  const scopeOf = (c: BridgeContext): { ref: CreativeRef; version: number } => {
    const a = c.appScope;
    if (c.kind !== 'creative' || !a || a.group || a.helper) throw new CodedError(403, t().errors.toolUnavailable, 'tool-unavailable');
    if (c.signal.aborted) throw new CodedError(409, t().errors.jobCancelled, 'tool-aborted');
    return { ref: { root: a.root, projectSlug: a.projectSlug, projectDir: a.projectDir, creativeSlug: a.creativeSlug }, version: a.version };
  };
  const starterOf = (c: BridgeContext): PlatformActor => {
    const actor = deps.actorOf(c.jobId);
    if (!actor) throw new CodedError(403, t().errors.toolUnavailable, 'tool-unavailable');
    return actor;
  };
  const noLink = () => new CodedError(409, t().platform.reviewNoLink, 'review-no-link');

  const checkFeedback: BridgeHandler = async (c, args) => {
    const { ref } = scopeOf(c);
    parse(checkInput, args);
    return { text: feedbackText(review, ref.projectSlug, ref.creativeSlug) };
  };

  const share: BridgeHandler = async (c, args) => {
    const { ref, version: turnVersion } = scopeOf(c);
    // Service API: nobody can approve a publication in an automatic project: refused at once, without a card.
    if (c.automatic !== undefined || await (deps.automaticProject?.(c) ?? Promise.resolve(false)).catch(() => true)) return { ok: false, note: AUTOMATIC_NO_PUBLISH };
    const b = parse(shareInput, args);
    const actor = starterOf(c);
    if (!review.hasLink(ref.projectSlug, ref.creativeSlug)) throw noLink();
    if (pending.has(c.jobId)) throw new CodedError(409, t().review.shareOnce, 'review-share-once');
    const store = new CreativeStore(ref.projectDir);
    const creative = await store.get(ref.creativeSlug);
    const versions = await store.readVersions(ref.creativeSlug);
    const asked = b.version ?? turnVersion;
    const saved = versions.find((v) => v.n === asked) ?? null;
    // The turn's own version is saved when the turn ends: published then. Any other version must exist.
    const deferred = !saved && asked === turnVersion;
    if (!saved && !deferred) throw new WorkspaceError(404, t().errors.versionNotFound);

    // The defaults: what the newest round showed, else every format of the version in the primary language.
    const newest = review.feedback(ref.projectSlug, ref.creativeSlug)?.round ?? null;
    const brief = creative.brief;
    const roundFormats = newest ? [...new Set(newest.files.map((f) => f.format))].filter((f) => brief.formats.includes(f)) : [];
    const roundLocales = newest ? [...new Set(newest.files.map((f) => f.locale).filter((l): l is string => l !== null))] : [];
    const formats = b.formats ?? (roundFormats.length > 0 ? roundFormats : formatsOf(saved, brief.formats));
    const locales = b.locales ?? (roundFormats.length > 0 && roundLocales.length > 0 ? roundLocales : undefined);
    // Checked now, so a refusal reaches the agent before the card (the job checks them again).
    const tags: string[] = brief.locales ? [brief.locales.primary, ...brief.locales.extra] : [];
    if (!formats.every((f) => brief.formats.includes(f)) || !(locales ?? []).every((l) => tags.includes(l))
      || formats.length * (locales?.length ?? 1) > REVIEW_PUBLISH_MAX_FILES) throw new CodedError(400, t().review.invalidRequest, 'invalid-request');
    const body: Omit<ReviewPublishBody, 'version'> = { formats, ...(locales ? { locales } : {}), changelog: cleanChangelog(b.changelog) };

    // The card: the version, the files, the changelog.
    const presets = await deps.presets().catch(() => []);
    const name = (f: string) => formatDisplayName(presets, f, currentLocale(), brief.formatLabels);
    const files = formats.flatMap((f) => (locales ?? [null]).map((l) => (l ? `${name(f)} (${l})` : name(f)))).join(', ');
    const x = t().review;
    const detail = x.shareDetail({ version: deferred ? x.turnVersion({ n: turnVersion }) : `v${asked}`, files, changelog: cleanChangelog(b.changelog).trim() || x.noChangelog });
    if (c.signal.aborted) throw new CodedError(409, t().errors.jobCancelled, 'tool-aborted');
    const card = deps.approvals.request({
      jobId: c.jobId, projectSlug: ref.projectSlug, projectDir: ref.projectDir, creativeSlug: ref.creativeSlug,
      kind: 'publish', toolName: 'review:share', input: {}, title: x.shareTitle, detail,
    });
    const onAbort = () => deps.approvals.cancelJob(c.jobId);
    c.signal.addEventListener('abort', onAbort, { once: true });
    let decision: Awaited<typeof card>['decision'];
    try { ({ decision } = await card); } finally { c.signal.removeEventListener('abort', onAbort); }
    if (decision === 'cancelled' || c.signal.aborted) throw new CodedError(409, t().errors.jobCancelled, 'tool-aborted');
    if (decision !== 'once' && decision !== 'always') return { ok: false, note: DECLINED };

    if (deferred) {
      if (pending.has(c.jobId)) throw new CodedError(409, x.shareOnce, 'review-share-once');
      pending.set(c.jobId, { ref, body, actor });
      await say(c.jobId, ref, x.shareQueued, 'info');
      return {
        ok: true,
        note: 'Approved. It is published when this turn ends, with the version this turn saves (or the newest one if the turn changes nothing); the chat tells the user. If you have not replied to every note yet, do it now, before your turn ends.',
      };
    }
    const job = await deps.publish.start({ ...ref, store }, { ...body, version: asked }, actor);
    let stop = () => {};
    const stopped = new Promise<never>((_, reject) => {
      stop = () => reject(new CodedError(409, t().errors.jobCancelled, 'tool-aborted'));
      c.signal.addEventListener('abort', stop, { once: true });
    });
    stopped.catch(() => {});
    try {
      const r = await Promise.race([deps.publish.wait(job.id), stopped]);
      return { ok: true, round: r.number, version: r.version, files: r.files.map((f) => f.key), note: 'Published: the client sees it on the same link.' };
    } catch (err) {
      if (err instanceof WorkspaceError) throw err;
      throw new CodedError(409, reason(err), 'review-publish-failed');
    } finally {
      c.signal.removeEventListener('abort', stop);
    }
  };

  const reply: BridgeHandler = async (c, args) => {
    const { ref } = scopeOf(c);
    const b = parse(replyInput, args);
    const actor = starterOf(c);
    if (!review.hasLink(ref.projectSlug, ref.creativeSlug)) throw noLink();
    // The client reads the replies in the link's language; the starter's name, never their e-mail.
    const locale = review.linkLocale?.(ref.projectSlug, ref.creativeSlug) ?? review.feedback(ref.projectSlug, ref.creativeSlug)?.link.locale ?? 'en';
    const r = messages(locale).review;
    const name = review.userName?.(actor.userId) ?? null;
    const suffix = r.agentLabel({ name: '' }).length;
    const label = name ? r.agentLabel({ name: name.slice(0, MAX_LABEL - suffix).trim() }) : r.agentAlone;
    const round = review.reply(ref.projectSlug, ref.creativeSlug, { type: 'agent', label, userId: actor.userId }, b.replies);
    const open = round.notes.filter((n) => n.status === 'open').length;
    return { ok: true, round: round.number, status: round.status, replied: b.replies.length, openNotes: open };
  };

  return { check_feedback: checkFeedback, share_with_client: share, reply };
}

/** Every format of a saved version that is still in the brief (its compositions, else its files); the brief's without one. */
function formatsOf(v: VersionEntry | null, brief: readonly string[]): string[] {
  if (!v) return [...brief];
  const own = [...new Set([...(v.compositions?.map((x) => x.format) ?? []), ...v.outputs.map((o) => o.format)])].filter((f) => brief.includes(f));
  return own.length > 0 ? own : [...brief];
}
