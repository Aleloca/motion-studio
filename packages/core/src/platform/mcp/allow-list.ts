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
