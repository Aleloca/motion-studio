import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type SvcKind = 'project' | 'asset' | 'creative' | 'job';

/** One object a service client owns: its opaque public id, and where it lives inside Motion Studio. */
export interface SvcObject {
  publicId: string;
  clientId: string;
  kind: SvcKind;
  externalRef: string | null;
  workspaceId: string;
  projectSlug: string;
  internalId: string;
  purgedAt: string | null;
  /** When the client made it (ISO). */
  createdAt: string;
  /** What the object says of itself beside its ids (a creative's kind and format, a job's creative); null: nothing. */
  meta: Record<string, unknown> | null;
}

/** What `add` takes: the object without what the table sets itself. */
export type NewSvcObject = Omit<SvcObject, 'publicId' | 'purgedAt' | 'createdAt' | 'meta'> & { meta?: Record<string, unknown> };

interface Raw {
  public_id: string; client_id: string; kind: SvcKind; external_ref: string | null; workspace_id: string;
  project_slug: string | null; internal_id: string; created_at: number; purged_at: number | null; meta: string | null;
}

const metaOf = (raw: string | null): Record<string, unknown> | null => {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch { return null; }
};

const toObject = (r: Raw): SvcObject => ({
  publicId: r.public_id, clientId: r.client_id, kind: r.kind, externalRef: r.external_ref, workspaceId: r.workspace_id,
  projectSlug: r.project_slug ?? '', internalId: r.internal_id, purgedAt: r.purged_at === null ? null : new Date(r.purged_at).toISOString(),
  createdAt: new Date(r.created_at).toISOString(), meta: metaOf(r.meta),
});

const KIND_LETTER: Record<SvcKind, string> = { project: 'p', asset: 'a', creative: 'c', job: 'j' };
/** `p_`, `a_`, `c_` or `j_` and 22 random base64url characters (132 bits): never a slug, a path or a guessable number. */
const newPublicId = (kind: SvcKind): string => `${KIND_LETTER[kind]}_${randomBytes(17).toString('base64url').slice(0, 22)}`;

/**
 * The ownership table (spec §1): what each service client made. Every façade route resolves the client's ids here first,
 * so another client's id, a purged object, or a workspace's own slug never resolves (the route answers 404).
 */
export class ServiceObjects {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number = Date.now) {}

  /** Throws on a second object of the same client, kind and external ref (the table's unique key). */
  add(o: NewSvcObject): SvcObject {
    const publicId = newPublicId(o.kind);
    const at = this.now();
    const { meta, ...rest } = o;
    this.db.prepare(
      `INSERT INTO service_objects (public_id, client_id, kind, external_ref, workspace_id, project_slug, internal_id, created_at, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(publicId, o.clientId, o.kind, o.externalRef, o.workspaceId, o.projectSlug, o.internalId, at, meta ? JSON.stringify(meta) : null);
    return { ...rest, publicId, purgedAt: null, createdAt: new Date(at).toISOString(), meta: meta ?? null };
  }

  /** The client's own live object of that kind; null for another client's, a purged one, or an unknown id. */
  get(clientId: string, kind: SvcKind, publicId: string): SvcObject | null {
    return this.one('public_id = ? AND client_id = ? AND kind = ?', publicId, clientId, kind);
  }

  byRef(clientId: string, kind: SvcKind, externalRef: string): SvcObject | null {
    return this.one('client_id = ? AND kind = ? AND external_ref = ?', clientId, kind, externalRef);
  }

  /** The live object behind an internal id (a job settling, a file purged): whichever client owns it. */
  byInternal(kind: SvcKind, workspaceId: string, projectSlug: string, internalId: string): SvcObject | null {
    return this.one('kind = ? AND workspace_id = ? AND project_slug = ? AND internal_id = ?', kind, workspaceId, projectSlug, internalId);
  }

  /** The live job object of a core job of the workspace (job ids are unique in a workspace): whichever client owns it. */
  jobByInternal(workspaceId: string, jobId: string): SvcObject | null {
    return this.one('kind = ? AND workspace_id = ? AND internal_id = ?', 'job', workspaceId, jobId);
  }

  listForProject(clientId: string, projectSlug: string): SvcObject[] {
    return (this.db.prepare(
      'SELECT * FROM service_objects WHERE client_id = ? AND project_slug = ? AND purged_at IS NULL ORDER BY created_at, public_id',
    ).all(clientId, projectSlug) as unknown as Raw[]).map(toObject);
  }

  /** Every live object of that kind the client made, oldest first. */
  listForClient(clientId: string, kind: SvcKind): SvcObject[] {
    return (this.db.prepare(
      'SELECT * FROM service_objects WHERE client_id = ? AND kind = ? AND purged_at IS NULL ORDER BY created_at, public_id',
    ).all(clientId, kind) as unknown as Raw[]).map(toObject);
  }

  /** Adds `patch` to a live object's meta (its keys replace the same keys); false when the object is not live. */
  mergeMeta(publicId: string, patch: Record<string, unknown>): boolean {
    const r = this.db.prepare('SELECT meta FROM service_objects WHERE public_id = ? AND purged_at IS NULL').get(publicId) as { meta: string | null } | undefined;
    if (!r) return false;
    const meta = { ...(metaOf(r.meta) ?? {}), ...patch };
    return Number(this.db.prepare('UPDATE service_objects SET meta = ? WHERE public_id = ? AND purged_at IS NULL').run(JSON.stringify(meta), publicId).changes) > 0;
  }

  markPurged(publicId: string): void {
    this.db.prepare('UPDATE service_objects SET purged_at = ? WHERE public_id = ? AND purged_at IS NULL').run(this.now(), publicId);
  }

  /**
   * The client's object of that kind, purged or live (null for another client's or an unknown id): a purged one answers
   * `purged`, never `not-found`.
   */
  getAny(clientId: string, kind: SvcKind, publicId: string): SvcObject | null {
    return this.oneAny('public_id = ? AND client_id = ? AND kind = ?', publicId, clientId, kind);
  }

  /** The client's object with that external ref, purged or live: a purged object's ref stays taken. */
  byRefAny(clientId: string, kind: SvcKind, externalRef: string): SvcObject | null {
    return this.oneAny('client_id = ? AND kind = ? AND external_ref = ?', clientId, kind, externalRef);
  }

  /** Any object by its public id, purged or live (the purges' own bookkeeping). */
  byPublicId(publicId: string): SvcObject | null {
    return this.oneAny('public_id = ?', publicId);
  }

  /**
   * Marks purged, in one step, the objects `publicIds` (those still live) and runs `then` only when at least one was
   * live: a purge's ownership rows and its event are written together, once.
   */
  markPurgedThen(publicIds: readonly string[], then: () => void): boolean {
    this.db.exec('BEGIN');
    try {
      let changed = 0;
      // The internal id (an asset's file name, a creative's slug) goes too: a purged row keeps no name a client gave.
      for (const id of publicIds) changed += Number(this.db.prepare("UPDATE service_objects SET purged_at = ?, internal_id = 'purged:' || public_id WHERE public_id = ? AND purged_at IS NULL").run(this.now(), id).changes);
      if (changed > 0) then();
      this.db.exec('COMMIT');
      return changed > 0;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Every live object of a project of the workspace (whichever client's), the purges' own job rows left out. */
  liveOfProject(workspaceId: string, projectSlug: string): SvcObject[] {
    return (this.db.prepare(
      `SELECT * FROM service_objects WHERE workspace_id = ? AND project_slug = ? AND purged_at IS NULL
       AND (meta IS NULL OR json_extract(meta, '$.purge') IS NULL) ORDER BY created_at, public_id`,
    ).all(workspaceId, projectSlug) as unknown as Raw[]).map(toObject);
  }

  private one(where: string, ...args: string[]): SvcObject | null {
    const r = this.db.prepare(`SELECT * FROM service_objects WHERE ${where} AND purged_at IS NULL LIMIT 1`).get(...args) as unknown as Raw | undefined;
    return r ? toObject(r) : null;
  }

  /** The live row first, else the latest purged one. */
  private oneAny(where: string, ...args: string[]): SvcObject | null {
    const r = this.db.prepare(`SELECT * FROM service_objects WHERE ${where} ORDER BY purged_at IS NOT NULL, purged_at DESC LIMIT 1`).get(...args) as unknown as Raw | undefined;
    return r ? toObject(r) : null;
  }
}
