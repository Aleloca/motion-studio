import { lockScopeOf, type CreativeDetail, type JobSummary, type ReviewLinkView, type ReviewRoundView } from '@motion-studio/shared';
import { z } from 'zod';
import { workspaceId } from './account.ts';
import { creativeArg, creativePath, jsonResult, projectArg, routes, wsPath, wsArg, type AtCreative } from './common.ts';
import { jobFailed, JOBS_ROUTE, stillRunning, waitForJob } from './jobs.ts';
import { McpToolError, textResult, type AddMcpTool, type McpContext } from './registry.ts';

/**
 * Remote MCP, Task 7 (spec §5.4; guide topic `review`): the client review link of a creative (a variant is reviewed on its
 * group's link). The person creates the link and shares it; a round publishes a version for the client; the client's notes
 * are read with `check_feedback` and every one is answered with `reply`, in the link's language.
 */

const R = '/api/w/:ws/review/:project/:scope';
const enc = encodeURIComponent;

/** The review routes of a creative's group. */
async function reviewPath(ctx: McpContext, a: AtCreative): Promise<string> {
  return `${await wsPath(ctx, a)}/review/${enc(a.project)}/${enc(lockScopeOf(a.creative))}`;
}

const linkView = (v: ReviewLinkView) => ({
  url: v.url, status: v.status, locale: v.locale,
  rounds: v.rounds.map((r) => ({ number: r.number, version: r.version, status: r.status, decision: r.decision, notes: r.notes.length })),
});
const openNotes = (round: ReviewRoundView) => round.notes.filter((n) => n.status === 'open').length;

export function registerReviewTools(add: AddMcpTool): void {
  const at = { workspace: wsArg, project: projectArg, creative: creativeArg };

  add({
    name: 'create_review_link',
    description: 'Creates the client review link of a creative, in the client\'s language (it or en). Motion Studio never tells the client: give the link to the person to share.',
    routes: routes(`POST ${R}/link`),
    input: { ...at, locale: z.enum(['it', 'en']).describe('the client page\'s language: every reply to the client is in it') },
    run: async (ctx, a: AtCreative & { locale: 'it' | 'en' }) => {
      const v = await ctx.call<ReviewLinkView>('POST', `${await reviewPath(ctx, a)}/link`, { locale: a.locale });
      return jsonResult(`The review link of ${a.creative}: ${v.url}. Publish a version on it with share_with_client.`, linkView(v));
    },
  });

  add({
    name: 'set_review_link_status',
    description: 'Opens a review link (`open`: the client may comment), makes it read only, or disables it (the page no longer opens).',
    routes: routes(`PATCH ${R}/link`),
    input: { ...at, status: z.enum(['open', 'read-only', 'disabled']) },
    run: async (ctx, a: AtCreative & { status: 'open' | 'read-only' | 'disabled' }) => {
      const v = await ctx.call<ReviewLinkView>('PATCH', `${await reviewPath(ctx, a)}/link`, { status: a.status });
      return jsonResult(`The review link is ${a.status} now.`, linkView(v));
    },
  });

  add({
    name: 'regenerate_review_link',
    description: 'Gives the review link a new address: the old one stops working at once (for a link shared by mistake). Ask the person first.',
    routes: routes(`POST ${R}/link/regenerate`),
    input: at,
    run: async (ctx, a: AtCreative) => {
      const v = await ctx.call<ReviewLinkView>('POST', `${await reviewPath(ctx, a)}/link/regenerate`);
      return jsonResult(`The review link's new address: ${v.url}. The old one no longer works.`, linkView(v));
    },
  });

  add({
    name: 'share_with_client',
    description: 'Publishes a version of a creative (rendering what is missing) as a new round on its client review link, with a changelog in the link\'s language. '
      + 'Without confirm it only answers what would be published; show it to the person, and call again with confirm: true only if they agree.',
    routes: routes(`GET /api/w/:ws/projects/:slug/creatives/:c`, `POST /api/w/:ws/projects/:slug/creatives/:c/review/publish`, `GET ${R}`, JOBS_ROUTE),
    input: {
      ...at, version: z.number().int().min(1), changelog: z.string().max(20_000).describe('what changed since the last round, for the client, in the link\'s language'),
      formats: z.array(z.string()).min(1).optional().describe('formats to show; default: every format of that version'),
      confirm: z.boolean().optional().describe('true only after the person agreed to publish'),
    },
    run: async (ctx, a: AtCreative & { version: number; changelog: string; formats?: string[]; confirm?: boolean }) => {
      let formats = a.formats;
      if (!formats) {
        const v = (await ctx.call<CreativeDetail>('GET', await creativePath(ctx, a))).versions.find((x) => x.n === a.version);
        if (!v) throw new McpToolError(404, 'version-not-found', `${a.creative} has no v${a.version}.`);
        formats = [...new Set([...(v.compositions ?? []).map((c) => c.format), ...v.outputs.map((o) => o.format)])];
      }
      const what = [`${a.creative} v${a.version}`, `formats: ${formats.join(', ')}`, `changelog: ${a.changelog}`];
      if (!a.confirm) return textResult(['Not published yet. This would publish to the client\'s review link:', ...what.map((l) => `- ${l}`), 'Ask the person; if they agree, call again with confirm: true.'].join('\n'));
      let job: JobSummary;
      try {
        job = await ctx.call<JobSummary>('POST', `${await creativePath(ctx, a)}/review/publish`, { version: a.version, formats, changelog: a.changelog });
      } catch (e) {
        if (e instanceof McpToolError && e.code === 'review-no-link') throw new McpToolError(e.status, e.code, `${e.message} Create it with create_review_link first.`);
        throw e;
      }
      const { done, job: now } = await waitForJob(ctx, await workspaceId(ctx, a.workspace), job.id);
      if (!done) return stillRunning(now, `The publication of ${a.creative} v${a.version}`);
      if (now.state !== 'succeeded') return jobFailed(now);
      const view = await ctx.call<ReviewLinkView | null>('GET', await reviewPath(ctx, a));
      const round = view?.rounds[0];
      if (!view || !round) return textResult(`Published ${a.creative} v${a.version}, but the server shows no round: check the Client tab in the app.`);
      return textResult([`Published round ${round.number} (${a.creative} v${round.version}) on the client link: ${view.url}`, `Files: ${round.files.map((f) => f.key).join(', ')}`,
        'The client has not been told: the person shares the link with them.'].join('\n'));
    },
  });

  add({
    name: 'check_feedback',
    description: 'The client\'s feedback on a creative\'s review link: their notes (with ids), decisions and the replies so far, and the link\'s language. Apply it in a draft, then reply to every note.',
    routes: routes(`GET ${R}/feedback`),
    input: at,
    run: async (ctx, a: AtCreative) => textResult((await ctx.call<{ text: string }>('GET', `${await reviewPath(ctx, a)}/feedback`)).text),
  });

  add({
    name: 'reply',
    description: 'Answers notes of the client (ids from check_feedback), in the review link\'s language: `resolved` when a new version deals with it, `answered` for a reply without a change. One call answers several notes.',
    routes: routes(`POST ${R}/notes/:note/replies`),
    input: { ...at, replies: z.array(z.object({ note: z.string().min(1), status: z.enum(['resolved', 'answered']), text: z.string().min(1) })).min(1) },
    run: async (ctx, a: AtCreative & { replies: Array<{ note: string; status: 'resolved' | 'answered'; text: string }> }) => {
      const base = await reviewPath(ctx, a);
      let round: ReviewRoundView | undefined;
      const done: string[] = [];
      for (const r of a.replies) {
        try {
          round = await ctx.call<ReviewRoundView>('POST', `${base}/notes/${enc(r.note)}/replies`, { status: r.status, text: r.text });
        } catch (e) {
          if (!done.length || !(e instanceof McpToolError)) throw e;
          throw new McpToolError(e.status, e.code, `Answered ${done.length} note(s) (${done.join(', ')}), then note ${r.note} failed: ${e.message}`);
        }
        done.push(r.note);
      }
      const open = round ? openNotes(round) : 0;
      return textResult(`Answered ${done.length} note(s). ${open ? `${open} note(s) are still open in round ${round!.number}.` : 'No notes are open in this round.'}`);
    },
  });
}
