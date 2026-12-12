/**
 * Where the workspace's API lives: `/api/w/<id>` when the page path is `/w/<id>/…`, plain `/api` outside a workspace
 * (e.g. a test with no workspace path). Platform routes (`/api/auth`, `/api/account`, `/api/admin`) do not go through it.
 */
export function apiBase(): string {
  const id = workspaceId();
  return id ? `/api/w/${id}` : '/api';
}

/** The workspace of the page (`/w/<id>/…`, lowercase), or null outside a workspace page. */
export function workspaceId(): string | null {
  return /^\/w\/([0-9a-f-]{36})(?:\/|$)/i.exec(location.pathname)?.[1]?.toLowerCase() ?? null;
}
