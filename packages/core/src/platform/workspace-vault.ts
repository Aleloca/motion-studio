import { PROVIDER_IDS, type ProviderId, type SecretStatus } from '@motion-studio/shared';
import { cleanSecret, type SecretsVault } from '../secrets/vault.ts';
import { seal, unseal } from './crypto.ts';
import type { PlatformDb } from './db.ts';

export interface WorkspaceVaultOptions {
  /** Called after a key is saved or removed (never with the value): the platform's audit hangs here. */
  onChange?: (e: { provider: ProviderId; action: 'set' | 'removed' }) => void;
  /** Who is saving (user id) for `set_by`; read at the moment of the change. */
  setBy?: () => string | null;
  now?: () => number;
}

/**
 * The provider keys of one workspace on the server (spec §16): sealed (AES-256-GCM under `SECRET_KEY`) in the platform
 * database. It does not extend the core's `BaseVault`: the server's own environment (`OPENAI_API_KEY`...) is never read.
 */
export class WorkspaceVault implements SecretsVault {
  private readonly now: () => number;
  constructor(
    private readonly store: PlatformDb,
    private readonly key: Buffer,
    private readonly workspaceId: string,
    private readonly opts: WorkspaceVaultOptions = {},
  ) { this.now = opts.now ?? Date.now; }

  async get(p: ProviderId): Promise<string | null> {
    const row = this.store.db.prepare('SELECT value_enc FROM workspace_secrets WHERE workspace_id = ? AND provider = ?')
      .get(this.workspaceId, p) as { value_enc: string } | undefined;
    return row ? unseal(this.key, row.value_enc) : null;
  }

  async set(p: ProviderId, value: string): Promise<void> {
    const clean = cleanSecret(value, p);
    this.store.db.prepare(
      `INSERT INTO workspace_secrets (workspace_id, provider, value_enc, set_by, set_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, provider) DO UPDATE SET value_enc = excluded.value_enc, set_by = excluded.set_by, set_at = excluded.set_at`,
    ).run(this.workspaceId, p, seal(this.key, clean), this.opts.setBy?.() ?? null, this.now());
    this.opts.onChange?.({ provider: p, action: 'set' });
  }

  async delete(p: ProviderId): Promise<void> {
    const r = this.store.db.prepare('DELETE FROM workspace_secrets WHERE workspace_id = ? AND provider = ?').run(this.workspaceId, p);
    if (Number(r.changes) > 0) this.opts.onChange?.({ provider: p, action: 'removed' });
  }

  async status(): Promise<SecretStatus[]> {
    // Who saved each key, by display name (the users table), and when: never the user's id nor the value.
    const rows = this.store.db.prepare(
      `SELECT s.provider, s.set_at, u.name FROM workspace_secrets s LEFT JOIN users u ON u.id = s.set_by WHERE s.workspace_id = ?`,
    ).all(this.workspaceId) as Array<{ provider: string; set_at: number; name: string | null }>;
    const have = new Map(rows.map((r) => [r.provider, r]));
    return PROVIDER_IDS.map((provider): SecretStatus => {
      const r = have.get(provider);
      return r
        ? { provider, configured: true, source: 'workspace', setBy: r.name ?? null, setAt: Number(r.set_at) }
        : { provider, configured: false, source: null };
    });
  }
}
