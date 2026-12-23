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
}

interface Raw {
  public_id: string; client_id: string; kind: SvcKind; external_ref: string | null; workspace_id: string;
  project_slug: string | null; internal_id: string; created_at: number; purged_at: number | null;
}

const toObject = (r: Raw): SvcObject => ({
  publicId: r.public_id, clientId: r.client_id, kind: r.kind, externalRef: r.external_ref, workspaceId: r.workspace_id,
  projectSlug: r.project_slug ?? '', internalId: r.internal_id, purgedAt: r.purged_at === null ? null : new Date(r.purged_at).toISOString(),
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
  add(o: Omit<SvcObject, 'publicId' | 'purgedAt'>): SvcObject {
    const publicId = newPublicId(o.kind);
    this.db.prepare(
      `INSERT INTO service_objects (public_id, client_id, kind, external_ref, workspace_id, project_slug, internal_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(publicId, o.clientId, o.kind, o.externalRef, o.workspaceId, o.projectSlug, o.internalId, this.now());
    return { ...o, publicId, purgedAt: null };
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

  listForProject(clientId: string, projectSlug: string): SvcObject[] {
    return (this.db.prepare(
      'SELECT * FROM service_objects WHERE client_id = ? AND project_slug = ? AND purged_at IS NULL ORDER BY created_at, public_id',
    ).all(clientId, projectSlug) as unknown as Raw[]).map(toObject);
  }

  markPurged(publicId: string): void {
    this.db.prepare('UPDATE service_objects SET purged_at = ? WHERE public_id = ? AND purged_at IS NULL').run(this.now(), publicId);
  }

  private one(where: string, ...args: string[]): SvcObject | null {
    const r = this.db.prepare(`SELECT * FROM service_objects WHERE ${where} AND purged_at IS NULL LIMIT 1`).get(...args) as unknown as Raw | undefined;
    return r ? toObject(r) : null;
  }
}
