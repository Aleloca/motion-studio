/**
 * Where the workspace's API lives: `/api` for the single-user core, `/api/w/<id>` on the platform, where the page path is
 * `/w/<id>/…`. Platform routes (`/api/auth`, `/api/account`, `/api/admin`) do not go through it.
 */
export function apiBase(): string {
  const id = workspaceId();
  return id ? `/api/w/${id}` : '/api';
}

/** The workspace of the page (`/w/<id>/…` on the platform, lowercase), or null in the single-user app. */
export function workspaceId(): string | null {
  return /^\/w\/([0-9a-f-]{36})(?:\/|$)/i.exec(location.pathname)?.[1]?.toLowerCase() ?? null;
}
