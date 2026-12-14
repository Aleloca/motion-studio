import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { lockScopeOf, type JobSummary, type ReviewLinkView, type ReviewRoundView } from '@motion-studio/shared';
import { z } from 'zod';
import { ApiError } from '../client.ts';
import type { RegisterTool } from '../index.ts';
import { existingKeeper } from '../lock-keeper.ts';
import { linkedProject, projectPath } from './projects.ts';
import { waitForJob, workspacePath } from './services.ts';

const enc = encodeURIComponent;

/** The review routes of a creative's group (a variant is reviewed on its creative's link). */
const reviewPath = (link: { workspaceId: string; project: string }, creative: string) => `${workspacePath(link)}/review/${enc(link.project)}/${enc(lockScopeOf(creative))}`;

/** The formats of a version in this folder (`creatives/<c>/outputs/v<N>/compositions/<format>/`). */
async function localFormats(root: string, creative: string, version: number): Promise<string[]> {
  const dir = join(root, 'creatives', creative, 'outputs', `v${version}`, 'compositions');
  return (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

const openNotes = (round: ReviewRoundView) => round.notes.filter((n) => n.status === 'open').length;

export function registerReviewTools(registerTool: RegisterTool): void {
  registerTool(
    'check_feedback',
    {
      title: 'Read the client\'s feedback',
      description: 'The client\'s feedback on a creative\'s review link (notes, decisions, replies so far), as the server\'s agent reads it. Apply it, then reply to each note.',
      inputSchema: { creative: z.string().describe('the creative\'s slug'), project_dir: z.string().optional() },
    },
    async ({ creative, project_dir }) => {
      const { root, link, api } = await linkedProject(project_dir);
      existingKeeper(root)?.touched();
      return (await api.request<{ text: string }>('GET', `${reviewPath(link, creative)}/feedback`)).text;
    },
  );

  registerTool(
    'share_with_client',
    {
      title: 'Publish a version on the client review link',
      description:
        'Publish a version of a creative (renders what is missing) as a new round on its client review link. Without confirm it only answers what would be published; ask the user, and call again with confirm: true only if they agree. The link must exist already (create it in the app).',
      inputSchema: {
        creative: z.string(), version: z.number().int().min(1), changelog: z.string().max(20_000).describe('what changed since the last round, for the client'),
        formats: z.array(z.string()).min(1).optional().describe('formats to show; default: the formats of that version in this folder'),
        locales: z.array(z.string()).min(1).optional().describe('languages to show; default: the primary language'),
        confirm: z.boolean().optional().describe('true only after the user agreed to publish'), project_dir: z.string().optional(),
      },
    },
    async ({ creative, version, changelog, formats, locales, confirm, project_dir }) => {
      const { root, link, api } = await linkedProject(project_dir);
      existingKeeper(root)?.touched();
      const picked = formats ?? (await localFormats(root, creative, version));
      if (!picked.length) throw new Error(`No formats known for ${creative} v${version} in this folder: pass formats (run pull first if the version was made on the server).`);
      const what = [`${creative} v${version}`, `formats: ${picked.join(', ')}`, `languages: ${locales?.join(', ') ?? 'the primary one'}`, `changelog: ${changelog}`];
      if (!confirm) return [`Not published yet. This would publish to the client's review link:`, ...what.map((l) => `- ${l}`), 'Ask the user; if they agree, call again with confirm: true.'].join('\n');
      let job: JobSummary;
      try {
        job = await api.request<JobSummary>('POST', `${projectPath(link)}/creatives/${enc(creative)}/review/publish`, { version, formats: picked, changelog, ...(locales ? { locales } : {}) });
      } catch (e) {
        if (e instanceof ApiError && e.code === 'review-no-link') throw new Error(`${e.message} Create the review link in the app (the Client tab of the creative), then try again.`);
        throw e;
      }
      await waitForJob(api, link, job.id);
      const view = await api.request<ReviewLinkView | null>('GET', reviewPath(link, creative));
      const round = view?.rounds[0];
      if (!round) return `Published ${creative} v${version}, but the server shows no round: check the Client tab in the app.`;
      return [`Published round ${round.number} (${creative} v${round.version}) on the client link${view ? `: ${view.url}` : ''}`, `Files: ${round.files.map((f) => f.key).join(', ')}`, `Changelog: ${round.changelog}`, 'The client has not been told: share the link with them.'].join('\n');
    },
  );

  registerTool(
    'reply',
    {
      title: 'Answer the client\'s notes',
      description: 'Answer notes of a creative\'s review round (get the ids from check_feedback): `resolved` when the note is dealt with in a new version, `answered` for a reply without a change. One call answers several notes.',
      inputSchema: {
        creative: z.string(),
        replies: z.array(z.object({ note: z.string().min(1), status: z.enum(['resolved', 'answered']), text: z.string().min(1) })).min(1),
        project_dir: z.string().optional(),
      },
    },
    async ({ creative, replies, project_dir }) => {
      const { root, link, api } = await linkedProject(project_dir);
      existingKeeper(root)?.touched();
      let round: ReviewRoundView | undefined;
      const done: string[] = [];
      for (const r of replies) {
        try {
          round = await api.request<ReviewRoundView>('POST', `${reviewPath(link, creative)}/notes/${enc(r.note)}/replies`, { status: r.status, text: r.text });
        } catch (e) {
          if (!done.length || !(e instanceof Error)) throw e;
          throw new Error(`Answered ${done.length} note(s) (${done.join(', ')}), then note ${r.note} failed: ${e.message}`);
        }
        done.push(r.note);
      }
      const open = round ? openNotes(round) : 0;
      return `Answered ${done.length} note(s). ${open ? `${open} note(s) are still open in round ${round!.number}.` : 'No notes are open in this round.'}`;
    },
  );
}
