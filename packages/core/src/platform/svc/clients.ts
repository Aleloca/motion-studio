import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { PlatformActor } from '@motion-studio/shared';
import { seal, unseal } from '../crypto.ts';

/** The first characters of every service key. */
export const SVC_KEY_PREFIX = 'mss_';
const KEY_PREFIX_LEN = 12;
const KEY_BYTES = 32;
/** A rotated key keeps working this long, so the platform that holds it can switch without a gap. */
export const SVC_ROTATION_GRACE_MS = 24 * 60 * 60 * 1000;

export interface ServiceClientRow {
  id: string;
  workspaceId: string;
  name: string;
  keyPrefix: string;
  webhookUrl: string | null;
  createdBy: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

interface Raw {
  id: string; workspace_id: string; name: string; key_prefix: string; key_hash: string; prev_key_hash: string | null;
  prev_key_until: number | null; webhook_url: string | null; webhook_secret_enc: string | null; created_by: string;
  created_at: number; last_used_at: number | null; revoked_at: number | null;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
const hashKey = (key: string): Buffer => createHash('sha256').update(key).digest();
const newKey = (): string => SVC_KEY_PREFIX + randomBytes(KEY_BYTES).toString('base64url');
const sameHash = (a: Buffer, hex: string): boolean => {
  const b = Buffer.from(hex, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
};

const toRow = (r: Raw): ServiceClientRow => ({
  id: r.id, workspaceId: r.workspace_id, name: r.name, keyPrefix: r.key_prefix, webhookUrl: r.webhook_url, createdBy: r.created_by,
  createdAt: iso(r.created_at)!, lastUsedAt: iso(r.last_used_at), revokedAt: iso(r.revoked_at),
});

/**
 * The platforms (Trion, ...) that call the service API with their own key (`mss_...`). Keys are stored as a sha256 hash and
 * shown once; the webhook secret is sealed under the server's secret key and shown once. Nothing here is ever logged.
 */
export class ServiceClients {
  constructor(
    private readonly db: DatabaseSync,
    private readonly secretKey: Buffer,
    private readonly now: () => number = Date.now,
    private readonly onChanged: () => void = () => {},
  ) {}

  create(ws: string, name: string, by: string, webhookUrl: string | null): { client: ServiceClientRow; key: string; webhookSecret: string } {
    const id = randomUUID();
    const key = newKey();
    const webhookSecret = randomBytes(KEY_BYTES).toString('base64url');
    this.db.prepare(
      `INSERT INTO service_clients (id, workspace_id, name, key_prefix, key_hash, webhook_url, webhook_secret_enc, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, ws, name, key.slice(0, KEY_PREFIX_LEN), hashKey(key).toString('hex'), webhookUrl, seal(this.secretKey, webhookSecret), by, this.now());
    this.onChanged();
    return { client: this.get(id)!, key, webhookSecret };
  }

  rotateKey(id: string): { key: string } {
    const row = this.raw(id);
    if (!row || row.revoked_at !== null) throw new Error('No such service client');
    const key = newKey();
    this.db.prepare(
      'UPDATE service_clients SET key_prefix = ?, key_hash = ?, prev_key_hash = ?, prev_key_until = ? WHERE id = ?',
    ).run(key.slice(0, KEY_PREFIX_LEN), hashKey(key).toString('hex'), row.key_hash, this.now() + SVC_ROTATION_GRACE_MS, id);
    this.onChanged();
    return { key };
  }

  rotateWebhookSecret(id: string): { webhookSecret: string } {
    const row = this.raw(id);
    if (!row || row.revoked_at !== null) throw new Error('No such service client');
    const webhookSecret = randomBytes(KEY_BYTES).toString('base64url');
    this.db.prepare('UPDATE service_clients SET webhook_secret_enc = ? WHERE id = ?').run(seal(this.secretKey, webhookSecret), id);
    this.onChanged();
    return { webhookSecret };
  }

  setWebhookUrl(id: string, url: string | null): void {
    this.db.prepare('UPDATE service_clients SET webhook_url = ? WHERE id = ?').run(url, id);
    this.onChanged();
  }

  /** Immediate: the old key of a rotation stops working too. */
  revoke(id: string): void {
    this.db.prepare('UPDATE service_clients SET revoked_at = ?, prev_key_hash = NULL, prev_key_until = NULL WHERE id = ? AND revoked_at IS NULL').run(this.now(), id);
    this.onChanged();
  }

  /** The client a key belongs to; null for an unknown, revoked or expired (rotated out) key. Compares in constant time. */
  authenticate(key: string): ServiceClientRow | null {
    if (!key.startsWith(SVC_KEY_PREFIX) || key.length > 200) return null;
    const h = hashKey(key);
    const now = this.now();
    // The index finds the candidate; the final decision is the constant-time comparison.
    const rows = this.db.prepare(
      'SELECT * FROM service_clients WHERE revoked_at IS NULL AND (key_hash = ? OR (prev_key_hash = ? AND prev_key_until > ?))',
    ).all(h.toString('hex'), h.toString('hex'), now) as unknown as Raw[];
    const r = rows.find((c) => sameHash(h, c.key_hash) || (c.prev_key_hash !== null && c.prev_key_until !== null && c.prev_key_until > now && sameHash(h, c.prev_key_hash)));
    if (!r) return null;
    this.db.prepare('UPDATE service_clients SET last_used_at = ? WHERE id = ?').run(now, r.id);
    return toRow({ ...r, last_used_at: now });
  }

  webhookSecret(id: string): string | null {
    const r = this.raw(id);
    return r?.webhook_secret_enc ? unseal(this.secretKey, r.webhook_secret_enc) : null;
  }

  list(ws: string): ServiceClientRow[] {
    return (this.db.prepare('SELECT * FROM service_clients WHERE workspace_id = ? ORDER BY created_at, id').all(ws) as unknown as Raw[]).map(toRow);
  }

  get(id: string): ServiceClientRow | null {
    const r = this.raw(id);
    return r ? toRow(r) : null;
  }

  private raw(id: string): Raw | undefined {
    return this.db.prepare('SELECT * FROM service_clients WHERE id = ?').get(id) as unknown as Raw | undefined;
  }
}

/** The actor a service client's requests act as: a member, named by the client in every audit row. */
export function clientActor(c: ServiceClientRow): PlatformActor {
  return { userId: `client:${c.id}`, label: c.name, role: 'member', via: 'service', tokenName: c.name };
}
