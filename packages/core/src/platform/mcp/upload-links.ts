import { randomToken, sha256 } from '../crypto.ts';
import type { PlatformDb } from '../db.ts';

/** How long an upload link takes files (spec §5.7). */
export const UPLOAD_LINK_TTL_MS = 15 * 60_000;
/** The most files one link takes, over all its uploads (the upload route's own cap is per request). */
export const UPLOAD_LINK_MAX_FILES = 50;
/** How long a link's record (what it received, for `upload_status`) is kept after it ended. */
export const UPLOAD_LINK_KEEP_AFTER_MS = 24 * 3600_000;
const KEEP_AFTER_MS = UPLOAD_LINK_KEEP_AFTER_MS;

export type UploadScope = 'library' | 'reference';

/** A file an upload link received: its name in the library, its size and its project path. */
export interface ReceivedFile { name: string; size: number; path: string }

export interface UploadLink {
  userId: string;
  connectionId: string;
  workspaceId: string;
  project: string;
  scope: UploadScope;
  expiresAt: number;
  files: ReceivedFile[];
}

interface Row {
  token_hash: string; user_id: string; connection_id: string; workspace_id: string; project: string; scope: UploadScope;
  expires_at: number; created_at: number; files_json: string;
}

const toLink = (r: Row): UploadLink => ({
  userId: r.user_id, connectionId: r.connection_id, workspaceId: r.workspace_id, project: r.project, scope: r.scope,
  expiresAt: r.expires_at, files: JSON.parse(r.files_json) as ReceivedFile[],
});

/**
 * Remote MCP (spec §5.7): the upload links' records. A link is a 256-bit token (`randomToken`) of which only the sha256 is
 * kept; it belongs to one person, through one connector connection (revoked with it), one project and one scope.
 */
export class UploadLinks {
  constructor(private readonly store: PlatformDb, private readonly now: () => number = Date.now) {}

  create(o: { userId: string; connectionId: string; workspaceId: string; project: string; scope: UploadScope }): { token: string; expiresAt: number } {
    const at = this.now();
    // Records ended more than a day ago go.
    this.store.db.prepare('DELETE FROM upload_links WHERE expires_at < ?').run(at - KEEP_AFTER_MS);
    const token = randomToken();
    const expiresAt = at + UPLOAD_LINK_TTL_MS;
    this.store.db.prepare(
      `INSERT INTO upload_links (token_hash, user_id, connection_id, workspace_id, project, scope, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(sha256(token), o.userId, o.connectionId, o.workspaceId, o.project, o.scope, expiresAt, at);
    return { token, expiresAt };
  }

  /** The link of `token`, live or ended (`expiresAt` says), or null. */
  find(token: string): UploadLink | null {
    const r = this.store.db.prepare('SELECT * FROM upload_links WHERE token_hash = ?').get(sha256(token)) as Row | undefined;
    return r ? toLink(r) : null;
  }

  /** Whether the link has ended (its 15 minutes are over). */
  ended(link: UploadLink): boolean {
    return link.expiresAt <= this.now();
  }

  /** Adds what an upload through the link stored (synchronous: two uploads at once never lose each other's files). */
  record(token: string, files: ReceivedFile[]): void {
    const hash = sha256(token);
    const r = this.store.db.prepare('SELECT files_json FROM upload_links WHERE token_hash = ?').get(hash) as { files_json: string } | undefined;
    if (!r) return;
    const all = [...(JSON.parse(r.files_json) as ReceivedFile[]), ...files];
    this.store.db.prepare('UPDATE upload_links SET files_json = ? WHERE token_hash = ?').run(JSON.stringify(all), hash);
  }
}
