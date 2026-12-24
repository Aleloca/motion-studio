import type { WorkspaceRole } from '@motion-studio/shared';

/**
 * Server phase 1 (spec §9, §15): who may call each route of a workspace core through `/api/w/<id>/…`.
 *
 * - `viewer`: reading (GET/HEAD), except what starts work on the machine or reveals more about the keys than on/off.
 * - `member`: everything that creates, edits, generates, renders, imports, deletes, talks to the agent or answers an approval.
 * - `workspace-admin`: the workspace's settings and provider keys.
 * - `server-admin`: the machine's own setup (render engine, Whisper, its programs and models), the one process-wide
 *   language, and whatever points the core at a program of the server (a custom Whisper). Linked codebases are, inside
 *   the core behind the platform, only the workspace's own codebase store (`codebaseRoots`, phase 2), whatever the route:
 *   any other folder of the server answers 400 `codebase-not-allowed`.
 * - `blocked`: unsafe through the platform, for everyone: the agent's bridge (the agent reaches it only
 *   through the loopback-only `/w/<id>/api/bridge/<tool>`).
 *
 * Keyed on `METHOD pattern` exactly as the core registers the route (the pattern its router matched for the request,
 * never the URL). A route the table does not name is refused (`route-unclassified`); a test checks that every route a
 * real core registers is named here.
 */
export type Need = 'viewer' | 'member' | 'workspace-admin' | 'server-admin' | 'blocked';

const P = '/api/projects/:slug';
const C = `${P}/creatives/:c`;
const V = `${C}/versions/:n`;

export const ROUTE_POLICY: Record<string, Need> = {
  // ---- the core and the machine ----
  'GET /api/health': 'viewer',
  'GET /api/doctor': 'member', // the start-up checks name the server's folders and programs: not a viewer's (the UI skips them)
  'GET /api/agent/capabilities': 'viewer',
  'GET /api/workspace': 'viewer',
  'PUT /api/settings': 'workspace-admin',
  'GET /api/settings/language': 'viewer',
  'PUT /api/settings/language': 'server-admin', // one locale for the whole process
  'GET /api/events': 'viewer',
  'GET /api/preview/origin': 'viewer', // the live preview's frame origin (needed to look at a version)
  'GET /api/jobs': 'viewer',
  'POST /api/jobs/:id/cancel': 'member',
  'POST /api/jobs/:id/stop': 'member',
  'POST /api/jobs/:id/redirect': 'member',
  'POST /api/console/:job/messages': 'member',
  'POST /api/bridge/:tool': 'blocked', // the agent's callback: only through the loopback route
  'GET /api/usage': 'viewer',
  'GET /api/usage/first-generations': 'viewer',
  'GET /api/render-engine': 'viewer',
  'GET /api/render-engine/download-info': 'viewer',
  'POST /api/render-engine/download': 'server-admin', // installs Chrome for Testing on the machine
  'GET /api/transcription': 'viewer',
  'PUT /api/transcription': 'workspace-admin', // method and model of this workspace; `custom` (a program of the server) is the core's server-admin guard
  'POST /api/transcription/detect': 'server-admin', // looks for Whisper programs on the machine (runs them)
  'POST /api/transcription/probe': 'server-admin', // runs a program at an absolute path of the server
  'POST /api/transcription/models/:id/download': 'server-admin',
  'DELETE /api/transcription/models/:id': 'server-admin',

  // ---- keys and approvals ----
  'GET /api/secrets': 'viewer', // on/off per provider
  'GET /api/secrets/checks': 'workspace-admin', // what was learned about each key: more than on/off
  'PUT /api/secrets/:provider': 'workspace-admin',
  'POST /api/secrets/:provider/check': 'workspace-admin',
  'DELETE /api/secrets/:provider': 'workspace-admin',
  'GET /api/approvals': 'viewer',
  'POST /api/approvals/:id': 'member',
  'POST /api/approvals/:id/answer': 'member',

  // ---- formats, fonts, voices ----
  'GET /api/formats': 'viewer',
  'PUT /api/formats': 'member',
  'POST /api/formats/reset': 'member',
  'POST /api/formats/custom': 'member',
  'PUT /api/formats/custom/:id': 'member',
  'DELETE /api/formats/custom/:id': 'member',
  'GET /api/formats/custom/:id/usage': 'viewer',
  'GET /api/fonts/google': 'viewer',
  'GET /api/fonts/google/preview/:weight/:family': 'viewer',
  'GET /api/voices': 'viewer',
  'GET /api/voices/preview/:provider/:id': 'viewer',

  // ---- projects ----
  'GET /api/projects': 'viewer',
  'POST /api/projects': 'member',
  [`GET ${P}`]: 'viewer',
  [`PUT ${P}`]: 'member', // name, description, icon, `linkedCodebases` (only the workspace store's: codebase-not-allowed)
  [`POST ${P}/archive`]: 'workspace-admin',
  [`POST ${P}/unarchive`]: 'workspace-admin',
  [`DELETE ${P}`]: 'workspace-admin',
  [`GET ${P}/codebases`]: 'viewer',
  [`POST ${P}/turns`]: 'member',
  [`GET ${P}/integrity`]: 'viewer',
  [`POST ${P}/integrity/accept`]: 'member',
  [`GET ${P}/permissions`]: 'viewer',
  [`DELETE ${P}/permissions`]: 'member', // forgets a remembered agent permission (only ever stricter)
  [`POST ${P}/generate`]: 'member',
  [`POST ${P}/stock/search`]: 'member', // phase 7: the plugin's stock search (free, the workspace's keys)
  [`POST ${P}/stock/download`]: 'member', // phase 7: into the project's library, then committed
  'GET /api/recent-creatives': 'viewer',

  // ---- brand ----
  [`GET ${P}/brand`]: 'viewer',
  [`PUT ${P}/brand/kit`]: 'member',
  [`PUT ${P}/brand/guidelines`]: 'member',
  [`POST ${P}/brand/sources`]: 'member', // a website or a library image; a `codebase` source is refused behind the platform
  [`DELETE ${P}/brand/sources/:id`]: 'member',
  [`POST ${P}/brand/analyze`]: 'member',
  [`POST ${P}/brand/proposals/:id/apply`]: 'member',
  [`GET ${P}/brand/proposals/:id/activity`]: 'viewer',
  [`POST ${P}/brand/proposals/:id/discard`]: 'member',
  [`POST ${P}/brand/fonts/google`]: 'member',

  // ---- library ----
  [`GET ${P}/assets`]: 'viewer',
  [`POST ${P}/assets`]: 'member',
  [`POST ${P}/assets/register`]: 'member', // files already in the project's library
  [`POST ${P}/assets/import-url`]: 'member', // remote MCP: a file already online, fetched safely into the library
  [`POST ${P}/assets/describe`]: 'member',
  [`GET ${P}/assets/item/*`]: 'viewer',
  [`PATCH ${P}/assets/item/*`]: 'member',
  [`DELETE ${P}/assets/item/*`]: 'member',
  [`GET ${P}/references`]: 'viewer',
  [`POST ${P}/references`]: 'member',
  [`PATCH ${P}/references/item/*`]: 'member',
  [`DELETE ${P}/references/item/*`]: 'member',
  [`GET ${P}/files/*`]: 'viewer',

  // ---- brief sessions ----
  [`GET ${P}/brief-session`]: 'viewer',
  [`POST ${P}/brief-session`]: 'member',
  [`GET ${P}/brief-session/:id/conversation`]: 'viewer',
  [`POST ${P}/brief-session/:id/messages`]: 'member',
  [`PUT ${P}/brief-session/:id/form`]: 'member',
  [`PUT ${P}/brief-session/:id/context`]: 'member',
  [`DELETE ${P}/brief-session/:id/queue/:clientId`]: 'member',
  [`DELETE ${P}/brief-session/:id`]: 'member',

  // ---- video analyses ----
  [`GET ${P}/video-analyses`]: 'viewer',
  [`GET ${P}/video-analyses/view`]: 'viewer',
  [`POST ${P}/video-analyses`]: 'member',
  [`POST ${P}/video-analyses/confirm-long`]: 'member',
  [`POST ${P}/video-analyses/transcription-choice`]: 'member',
  [`POST ${P}/video-analyses/transcription-recheck`]: 'member',
  [`PUT ${P}/video-analyses/body`]: 'member',
  [`DELETE ${P}/video-analyses`]: 'member',

  // ---- creatives ----
  [`GET ${P}/creatives`]: 'viewer',
  [`POST ${P}/creatives`]: 'member',
  [`POST ${P}/creatives/store-pack`]: 'member',
  [`GET ${C}`]: 'viewer',
  [`PUT ${C}`]: 'member',
  [`DELETE ${C}`]: 'member',
  [`PUT ${C}/export-picks`]: 'member',
  // Phase 6: the export downloads (24 h). Members only, as the exports that make them (R5: viewers not yet).
  [`GET ${P}/downloads/:id`]: 'member',
  [`GET ${P}/downloads/:id/files/:name`]: 'member',
  [`GET ${P}/downloads/:id/zip`]: 'member',
  [`PUT ${C}/links`]: 'member',
  [`GET ${C}/removal`]: 'viewer',
  [`POST ${C}/archive`]: 'member',
  [`POST ${C}/unarchive`]: 'member',
  [`POST ${C}/variants`]: 'member',
  [`POST ${C}/variants/:l/discard`]: 'member',
  [`POST ${C}/variants/:l/restore`]: 'member',
  [`POST ${C}/variants/:l/use-for-all`]: 'member',
  [`PUT ${C}/variants/picks/:formatId`]: 'member',
  [`PUT ${C}/variants/layout`]: 'member',
  [`PUT ${C}/variants/:l/direction`]: 'member',
  [`POST ${C}/variants/run`]: 'member',
  [`GET ${C}/conversation`]: 'viewer',
  [`POST ${C}/turns`]: 'member',
  // Service API (spec §4, §6): one turn's job, outcome and cost; the costs of jobs of the project.
  [`GET ${C}/jobs/:id`]: 'viewer',
  [`GET ${P}/job-costs`]: 'viewer',
  [`POST ${C}/messages`]: 'member',
  [`DELETE ${C}/queue/:clientId`]: 'member',
  [`PUT ${C}/queue/:clientId`]: 'member',
  [`PUT ${C}/queue`]: 'member',
  [`POST ${C}/queue/run-next`]: 'member',
  [`POST ${C}/export`]: 'member', // phase 6: into a new download of the server (`destination` ignored)
  [`GET ${C}/export-group`]: 'viewer',
  [`POST ${C}/export-group`]: 'member', // phase 6: into a new download
  [`POST ${C}/export/prepare`]: 'member', // renders what an export needs, writes nowhere else
  [`POST ${C}/review/publish`]: 'member', // phase 5: renders and copies for the client review link (`outputs/review/`)
  [`POST ${C}/editor/stage`]: 'member',
  [`GET ${C}/editor/svg`]: 'viewer',
  [`POST ${C}/edits`]: 'member',
  [`GET ${C}/storyboard-files/:n/:folder/:hash/:file`]: 'viewer',
  [`GET ${C}/pin-frames/:n`]: 'viewer',
  [`GET ${C}/pin-frame-files/:n/:file`]: 'viewer',
  [`GET ${C}/files/*`]: 'viewer',
  [`GET ${C}/store-pack/group-files`]: 'viewer',
  [`POST ${C}/store-pack/export-group`]: 'member', // phase 6: into a new download
  [`GET ${C}/analysis-wait`]: 'viewer',
  [`POST ${C}/analysis-wait/skip`]: 'member',
  [`GET ${C}/subtitles`]: 'viewer',
  [`POST ${C}/subtitles`]: 'member',
  [`POST ${C}/subtitles/transcription-choice`]: 'member',
  [`POST ${C}/subtitles/transcription-recheck`]: 'member',
  [`POST ${C}/subtitles/languages`]: 'member',
  [`GET ${C}/subtitles/waveform`]: 'viewer',
  [`GET ${C}/subtitles/:lang`]: 'viewer',
  [`PUT ${C}/subtitles/:lang`]: 'member',
  [`POST ${C}/subtitles/:lang/timing-checked`]: 'member',
  [`POST ${C}/subtitles/:lang/retranslate`]: 'member',
  [`DELETE ${C}/subtitles/:lang`]: 'member',
  [`GET ${C}/subtitles/:lang/file.srt`]: 'viewer',
  [`GET ${C}/subtitles/:lang/file.vtt`]: 'viewer',

  // ---- versions ----
  [`POST ${V}/restore`]: 'member',
  [`POST ${V}/render`]: 'member',
  [`POST ${V}/export`]: 'member', // phase 6: into a new download
  [`POST ${V}/preview-session`]: 'member', // starts a live preview process
  [`DELETE ${V}/preview-session/:token`]: 'member',
  [`GET ${V}/compositions/:format`]: 'viewer',
  [`GET ${V}/compositions.zip`]: 'viewer', // phase 7: the version's compositions for a plugin clone or pull (outputs/ is gitignored)
  [`POST ${V}/duplicate-format`]: 'member',
  [`GET ${V}/storyboards/:format`]: 'viewer', // made on first view (a cache of what the version already is)
  [`POST ${V}/formats/:f/use-as-brand-logo`]: 'member',
  [`POST ${V}/store-pack/export`]: 'member', // phase 6: into a new download
  [`POST ${V}/localize`]: 'member',
  [`POST ${V}/localizations/:locale/:instanceId/preview-assets`]: 'member',
  [`GET ${V}/localizations`]: 'viewer',
  [`GET ${V}/localizations/:locale/:instanceId`]: 'viewer',
  [`PUT ${V}/localizations/:locale/:instanceId`]: 'member',

  // ---- remote MCP drafts (spec §5.5): a person's own, private even from viewers' reads ----
  ...draftRoutes(`${C}/draft`),
  [`POST ${C}/draft/preview-session`]: 'member', // spec §5.6: a live preview of one's own draft
  ...draftRoutes(`${P}/brand/draft`),
};

/** The draft routes under `base` (a creative's, or the brand's): all `member`, the reads too (a draft is its person's alone). */
function draftRoutes(base: string): Record<string, Need> {
  return {
    [`POST ${base}`]: 'member',
    [`DELETE ${base}`]: 'member',
    [`GET ${base}/files`]: 'member',
    [`GET ${base}/file`]: 'member',
    [`PUT ${base}/file`]: 'member',
    [`PATCH ${base}/file`]: 'member',
    [`DELETE ${base}/file`]: 'member',
    [`POST ${base}/copy-asset`]: 'member',
    [`POST ${base}/validate`]: 'member',
    [`POST ${base}/rebase`]: 'member',
    [`POST ${base}/save`]: 'member',
  };
}

/** What a route needs: HEAD follows its GET (Fastify adds one for every GET). Undefined: not classified. */
export function needFor(method: string, pattern: string): Need | undefined {
  const m = method.toUpperCase();
  const own = (k: string) => (Object.hasOwn(ROUTE_POLICY, k) ? ROUTE_POLICY[k] : undefined);
  return own(`${m} ${pattern}`) ?? (m === 'HEAD' ? own(`GET ${pattern}`) : undefined);
}

const RANK: Record<WorkspaceRole | 'server-admin', number> = { viewer: 0, member: 1, admin: 2, 'server-admin': 3 };
const NEEDED: Record<Exclude<Need, 'blocked'>, number> = { viewer: 0, member: 1, 'workspace-admin': 2, 'server-admin': 3 };

/** server-admin ⊃ workspace admin ⊃ member ⊃ viewer; `blocked` allows nobody. */
export function allows(role: WorkspaceRole | 'server-admin', need: Need): boolean {
  return need !== 'blocked' && RANK[role] >= NEEDED[need];
}
