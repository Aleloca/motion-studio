/**
 * Where the workspace's API lives: `/api` for the single-user core, `/api/w/<id>` on the platform, where the page path is
 * `/w/<id>/…`. Platform routes (`/api/auth`, `/api/account`, `/api/admin`) do not go through it.
 */
export function apiBase(): string {
  const id = /^\/w\/([0-9a-f-]{36})(?:\/|$)/i.exec(location.pathname)?.[1];
  return id ? `/api/w/${id.toLowerCase()}` : '/api';
}
