/**
 * Remote MCP (spec §5.1): the only platform routes a tool's in-process call may reach, for admins too. Exactly the routes
 * the tools use: no administration route (members, budgets, Claude accounts, the server's), and nothing that asks the
 * server's Claude for work (`/turns`, `/messages`, `/variants/run`, `/brand/analyze`, `/brief-session`), with one exception,
 * at the user's request: a video's analysis (`/video-analyses`, its three POST routes).
 *
 * One line per route: `:name` is one path segment, a final `*` the rest of the path (one segment or more). A task that adds
 * tools appends the routes they call here, with a test.
 */

export type McpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface McpRoute {
  method: McpMethod;
  /** The platform path, e.g. `/api/w/:ws/projects`. */
  path: string;
}

export const MCP_ROUTES: readonly McpRoute[] = [
  // Task 3: the account tools.
  { method: 'GET', path: '/api/auth/me' }, // whoami, list_projects
  { method: 'GET', path: '/api/w/:ws/projects' }, // list_projects
  { method: 'POST', path: '/api/w/:ws/projects' }, // create_project (Task 7)
  // Task 4: the draft tools (spec §5.5), on a creative's draft and on the brand's.
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/draft' }, // open_draft
  { method: 'DELETE', path: '/api/w/:ws/projects/:slug/creatives/:c/draft' }, // discard_draft
  { method: 'GET', path: '/api/w/:ws/projects/:slug/creatives/:c/draft/files' }, // list_files
  { method: 'GET', path: '/api/w/:ws/projects/:slug/creatives/:c/draft/file' }, // read_file
  { method: 'PUT', path: '/api/w/:ws/projects/:slug/creatives/:c/draft/file' }, // write_file
  { method: 'PATCH', path: '/api/w/:ws/projects/:slug/creatives/:c/draft/file' }, // edit_file
  { method: 'DELETE', path: '/api/w/:ws/projects/:slug/creatives/:c/draft/file' }, // delete_file
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/draft/copy-asset' }, // copy_from_assets
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/draft/validate' }, // validate_draft
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/draft/rebase' }, // rebase_draft
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/draft/save' }, // save_draft
  { method: 'POST', path: '/api/w/:ws/projects/:slug/brand/draft' }, // open_brand_draft
  { method: 'DELETE', path: '/api/w/:ws/projects/:slug/brand/draft' }, // discard_draft
  { method: 'GET', path: '/api/w/:ws/projects/:slug/brand/draft/files' }, // list_files
  { method: 'GET', path: '/api/w/:ws/projects/:slug/brand/draft/file' }, // read_file
  { method: 'PUT', path: '/api/w/:ws/projects/:slug/brand/draft/file' }, // write_file
  { method: 'PATCH', path: '/api/w/:ws/projects/:slug/brand/draft/file' }, // edit_file
  { method: 'DELETE', path: '/api/w/:ws/projects/:slug/brand/draft/file' }, // delete_file
  { method: 'POST', path: '/api/w/:ws/projects/:slug/brand/draft/copy-asset' }, // copy_from_assets
  { method: 'POST', path: '/api/w/:ws/projects/:slug/brand/draft/validate' }, // validate_draft
  { method: 'POST', path: '/api/w/:ws/projects/:slug/brand/draft/rebase' }, // rebase_draft
  { method: 'POST', path: '/api/w/:ws/projects/:slug/brand/draft/save' }, // save_draft
  // Task 5: preview links (spec §5.6).
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/draft/preview-session' }, // preview_draft
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/versions/:n/preview-session' }, // preview_version
  // Task 6: files from the person's computer and from the web (spec §5.7).
  { method: 'POST', path: '/api/w/:ws/projects/:slug/upload-links' }, // upload_link
  { method: 'GET', path: '/api/w/:ws/projects/:slug/upload-links/:token' }, // upload_status
  { method: 'POST', path: '/api/w/:ws/projects/:slug/assets' }, // the upload link's POST (/u/<token>), as the person
  { method: 'POST', path: '/api/w/:ws/projects/:slug/assets/import-url' }, // import_from_url
  // Task 7: the project work (spec §5.4, §5.8, §5.9). Projects.
  { method: 'GET', path: '/api/w/:ws/projects/:slug' }, // get_project
  { method: 'PUT', path: '/api/w/:ws/projects/:slug' }, // update_project
  { method: 'GET', path: '/api/w/:ws/projects/:slug/integrity' }, // get_integrity
  { method: 'POST', path: '/api/w/:ws/projects/:slug/integrity/accept' }, // accept_integrity
  { method: 'GET', path: '/api/w/:ws/recent-creatives' }, // recent_creatives
  // Creatives (never `/turns`, `/messages`, `/variants/run`: the server's agent stays out).
  { method: 'GET', path: '/api/w/:ws/projects/:slug/creatives' }, // list_creatives
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives' }, // create_creative (always `generate: false`)
  { method: 'GET', path: '/api/w/:ws/projects/:slug/creatives/:c' }, // get_creative, update_creative, list_versions, export, share_with_client
  { method: 'PUT', path: '/api/w/:ws/projects/:slug/creatives/:c' }, // update_creative
  { method: 'DELETE', path: '/api/w/:ws/projects/:slug/creatives/:c' }, // delete_creative
  { method: 'PUT', path: '/api/w/:ws/projects/:slug/creatives/:c/links' }, // set_format_links
  { method: 'PUT', path: '/api/w/:ws/projects/:slug/creatives/:c/export-picks' }, // set_export_picks
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/archive' }, // archive_creative
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/unarchive' }, // unarchive_creative
  // Formats.
  { method: 'GET', path: '/api/w/:ws/formats' }, // list_formats
  { method: 'POST', path: '/api/w/:ws/formats/custom' }, // create_custom_format
  { method: 'PUT', path: '/api/w/:ws/formats/custom/:id' }, // update_custom_format
  { method: 'DELETE', path: '/api/w/:ws/formats/custom/:id' }, // delete_custom_format
  // Variants.
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/variants' }, // create_variant
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/variants/:l/discard' }, // discard_variant
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/variants/:l/restore' }, // restore_variant
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/variants/:l/use-for-all' }, // use_variant_for_all
  { method: 'PUT', path: '/api/w/:ws/projects/:slug/creatives/:c/variants/picks/:formatId' }, // set_variant_pick
  { method: 'PUT', path: '/api/w/:ws/projects/:slug/creatives/:c/variants/layout' }, // set_variant_layout
  { method: 'PUT', path: '/api/w/:ws/projects/:slug/creatives/:c/variants/:l/direction' }, // set_variant_direction
  // Versions.
  { method: 'GET', path: '/api/w/:ws/projects/:slug/creatives/:c/versions/:n/compositions/:format' }, // read_version
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/versions/:n/restore' }, // restore_version
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/versions/:n/duplicate-format' }, // duplicate_format
  // Library.
  { method: 'GET', path: '/api/w/:ws/projects/:slug/assets' }, // list_assets, read_asset, the paid services
  { method: 'GET', path: '/api/w/:ws/projects/:slug/references' }, // list_assets
  { method: 'GET', path: '/api/w/:ws/projects/:slug/files/*' }, // read_asset
  { method: 'PATCH', path: '/api/w/:ws/projects/:slug/assets/item/*' }, // update_asset
  { method: 'DELETE', path: '/api/w/:ws/projects/:slug/assets/item/*' }, // delete_asset
  { method: 'PATCH', path: '/api/w/:ws/projects/:slug/references/item/*' }, // update_asset (a reference)
  { method: 'DELETE', path: '/api/w/:ws/projects/:slug/references/item/*' }, // delete_asset (a reference)
  { method: 'POST', path: '/api/w/:ws/projects/:slug/assets/register' }, // register_assets
  // A video's analysis, by the server's Claude (the one exception above).
  { method: 'GET', path: '/api/w/:ws/projects/:slug/video-analyses/view' }, // analyze_video, get_video_analysis
  { method: 'POST', path: '/api/w/:ws/projects/:slug/video-analyses' }, // analyze_video (always `askPaid: true`)
  { method: 'POST', path: '/api/w/:ws/projects/:slug/video-analyses/confirm-long' }, // analyze_video (the person's density)
  { method: 'POST', path: '/api/w/:ws/projects/:slug/video-analyses/transcription-choice' }, // analyze_video (the person's method)
  // Brand (its changes go through the brand draft, Task 4).
  { method: 'GET', path: '/api/w/:ws/projects/:slug/brand' }, // get_brand
  { method: 'POST', path: '/api/w/:ws/projects/:slug/brand/fonts/google' }, // fonts_fetch
  // Services: the paid ones keep the estimate → the person's OK → `confirmedUsd` protocol and the budget gate.
  { method: 'POST', path: '/api/w/:ws/projects/:slug/generate' }, // generate_image, generate_video, tts, sound_effect, music
  { method: 'GET', path: '/api/w/:ws/voices' }, // list_voices
  { method: 'POST', path: '/api/w/:ws/projects/:slug/stock/search' }, // stock_search
  { method: 'POST', path: '/api/w/:ws/projects/:slug/stock/download' }, // stock_download
  // Subtitles.
  { method: 'GET', path: '/api/w/:ws/projects/:slug/creatives/:c/subtitles' }, // start_subtitles, get_subtitles
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/subtitles' }, // start_subtitles
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/subtitles/transcription-choice' }, // start_subtitles (the person's method)
  { method: 'GET', path: '/api/w/:ws/projects/:slug/creatives/:c/subtitles/:lang' }, // get_subtitles
  { method: 'PUT', path: '/api/w/:ws/projects/:slug/creatives/:c/subtitles/:lang' }, // update_subtitles
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/subtitles/:lang/timing-checked' }, // mark_subtitles_timing_checked
  // Exports (their files come back as signed links, `/d/…`).
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/export' }, // export (background: true)
  { method: 'GET', path: '/api/w/:ws/projects/:slug/downloads/:id' }, // export, wait_job: the person's own check before signing links
  // Review.
  { method: 'GET', path: '/api/w/:ws/review/:project/:scope' }, // share_with_client
  { method: 'GET', path: '/api/w/:ws/review/:project/:scope/feedback' }, // check_feedback
  { method: 'POST', path: '/api/w/:ws/review/:project/:scope/link' }, // create_review_link
  { method: 'PATCH', path: '/api/w/:ws/review/:project/:scope/link' }, // set_review_link_status
  { method: 'POST', path: '/api/w/:ws/review/:project/:scope/link/regenerate' }, // regenerate_review_link
  { method: 'POST', path: '/api/w/:ws/review/:project/:scope/notes/:note/replies' }, // reply
  { method: 'POST', path: '/api/w/:ws/projects/:slug/creatives/:c/review/publish' }, // share_with_client
  // Locks.
  { method: 'GET', path: '/api/w/:ws/locks' }, // list_locks
  { method: 'POST', path: '/api/w/:ws/locks' }, // lock
  { method: 'DELETE', path: '/api/w/:ws/locks' }, // unlock
  { method: 'POST', path: '/api/w/:ws/locks/takeover' }, // request_takeover
  { method: 'POST', path: '/api/w/:ws/locks/takeover/answer' }, // answer_takeover
  // Jobs.
  { method: 'GET', path: '/api/w/:ws/jobs' }, // wait_job, and every tool that waits for its job
  { method: 'POST', path: '/api/w/:ws/jobs/:id/cancel' }, // cancel_job, start_subtitles
  // Read-outs (the budget is read only: its caps stay with the workspace admins, in the app).
  { method: 'GET', path: '/api/w/:ws/budget' }, // get_budget
  { method: 'GET', path: '/api/w/:ws/usage' }, // get_usage
  { method: 'GET', path: '/api/w/:ws/render-engine' }, // render_engine_status
];

/**
 * A segment the router would not take as a plain name: empty (`//`, a trailing `/`), a dot segment (also encoded), or one
 * that does not decode. Such a path is never reached, whatever the pattern.
 */
function badSegment(raw: string): boolean {
  if (raw === '') return true;
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { return true; }
  return decoded === '.' || decoded === '..';
}

/** A route's key, `METHOD path` (as a tool's `routes` names it). */
export const routeKey = (r: McpRoute): string => `${r.method} ${r.path}`;

/** The route a key names (`METHOD path`). */
export function routeOf(key: string): McpRoute {
  const space = key.indexOf(' ');
  return { method: key.slice(0, space) as McpMethod, path: key.slice(space + 1) };
}

type Compiled = { method: string; segments: string[] };
const compile = (r: McpRoute): Compiled => ({ method: r.method, segments: r.path.split('/').slice(1) });
const compiled = MCP_ROUTES.map(compile);

/** The path's segments as the router reads them (decoded), or null when it would never be reached. */
function segmentsOf(path: string): string[] | null {
  const raw = path.split('?', 1)[0]!.split('/');
  if (raw.shift() !== '' || raw.some(badSegment)) return null;
  // Compared decoded, as the router matches (an encoded `/` stays inside its segment).
  return raw.map((s) => decodeURIComponent(s));
}

function matches(r: Compiled, method: string, segments: string[]): boolean {
  if (r.method !== method) return false;
  const rest = r.segments.at(-1) === '*';
  const fixed = rest ? r.segments.slice(0, -1) : r.segments;
  if (rest ? segments.length <= fixed.length : segments.length !== fixed.length) return false;
  return fixed.every((p, i) => p.startsWith(':') || p === segments[i]);
}

/** Whether a tool's in-process call may reach `method path` (a platform path; a query string is ignored). */
export function mcpMayReach(method: string, path: string): boolean {
  const segments = segmentsOf(path);
  return segments !== null && compiled.some((r) => matches(r, method, segments));
}

/** Whether `method path` (a platform path, with its query) is one of `routes` (keys, `METHOD pattern`). */
export function routeIn(routes: readonly string[], method: string, path: string): boolean {
  const segments = segmentsOf(path);
  return segments !== null && routes.some((k) => matches(compile(routeOf(k)), method, segments));
}
