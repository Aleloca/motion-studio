/**
 * Remote MCP (spec §5.1): the only platform routes a tool's in-process call may reach, for admins too. Exactly the routes
 * the tools use: no administration route (members, budgets, Claude accounts, the server's), and nothing that starts the
 * server's Claude (`/turns`, `/messages`, `/variants/run`, `/brand/analyze`, `/brief-session`).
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

const compiled = MCP_ROUTES.map((r) => ({ method: r.method, segments: r.path.split('/').slice(1) }));

/** Whether a tool's in-process call may reach `method path` (a platform path; a query string is ignored). */
export function mcpMayReach(method: string, path: string): boolean {
  const raw = path.split('?', 1)[0]!.split('/');
  if (raw.shift() !== '' || raw.some(badSegment)) return false;
  // Compared decoded, as the router matches (an encoded `/` stays inside its segment).
  const segments = raw.map((s) => decodeURIComponent(s));
  return compiled.some((r) => {
    if (r.method !== method) return false;
    const rest = r.segments.at(-1) === '*';
    const fixed = rest ? r.segments.slice(0, -1) : r.segments;
    if (rest ? segments.length <= fixed.length : segments.length !== fixed.length) return false;
    return fixed.every((p, i) => p.startsWith(':') || p === segments[i]);
  });
}
