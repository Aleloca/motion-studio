import type { AuditActorType, AuditEntry, AuditEntryInput } from '@motion-studio/shared';
import type { PlatformDb } from './db.ts';

const DAY = 86_400_000;

/**
 * The audit's `client` of a request: a person's own Claude through the remote MCP (`via`; `plugin` for the local plugin's
 * rows, before 0.3.0), the desktop app (Electron's user agent) or a browser.
 */
export function clientOf(userAgent: string | undefined, via?: 'plugin' | 'mcp' | 'service'): 'browser' | 'desktop' | 'plugin' | 'mcp' | 'service' {
  if (via) return via;
  return /\bElectron\//.test(userAgent ?? '') ? 'desktop' : 'browser';
}

/**
 * The remote MCP's mark an actor carries (`via: 'mcp'`, `tokenName` the connector's client name). `plugin`: an actor of
 * the local plugin, retired at 0.3.0 (no request carries it any more; older records still read).
 */
export interface PluginVia {
  via?: 'plugin' | 'mcp' | 'service';
  tokenName?: string;
}

/**
 * The actor fields of an audit row for a person's action. From the plugin: `actorType: 'plugin'`, the label
 * `<email> · <token name>` and client `plugin`. From the remote MCP the same, with the connector's client name and client
 * `mcp` (the table's actor types stay as they are: a person's Claude acting for them). Otherwise the user, with no client
 * (the rows as they always were).
 */
export function auditActorOf(a: { userId: string; label: string; ip?: string | null } & PluginVia):
  Pick<AuditEntryInput, 'actorType' | 'actorId' | 'actorLabel' | 'ip' | 'client'> {
  // A service client (a platform with its own key) is its own kind of actor: the client's name, `service` as the client.
  if (a.via === 'service') {
    return { actorType: 'client', actorId: a.userId, actorLabel: a.tokenName ?? a.label, ip: a.ip ?? null, client: 'service' };
  }
  if (a.via === 'plugin' || a.via === 'mcp') {
    return { actorType: 'plugin', actorId: a.userId, actorLabel: `${a.label} · ${a.tokenName ?? '?'}`, ip: a.ip ?? null, client: a.via };
  }
  return { actorType: 'user', actorId: a.userId, actorLabel: a.label, ip: a.ip ?? null };
}

const DEFAULT_RETENTION = 365;
const MIN_RETENTION = 30;
const RETENTION_KEY = 'audit_retention_days';

export interface AuditFilter {
  /** `null` = server-wide entries only; undefined = any workspace. */
  workspaceId?: string | null;
  actorId?: string;
  action?: string;
  target?: string;
  from?: number;
  to?: number;
  /** Id cursor: only entries with a smaller id. */
  before?: number;
  limit?: number;
}

interface Row {
  id: number; at: number; actor_type: AuditActorType; actor_id: string | null; actor_label: string; workspace_id: string | null;
  action: string; target: string | null; details_json: string | null; ip: string | null; client: string | null; cost_usd: number | null;
}

const toEntry = (r: Row): AuditEntry => ({
  id: r.id, at: r.at, actorType: r.actor_type, actorId: r.actor_id, actorLabel: r.actor_label, workspaceId: r.workspace_id,
  action: r.action, target: r.target, details: r.details_json ? JSON.parse(r.details_json) : null,
  ip: r.ip, client: r.client, costUsd: r.cost_usd,
});

function csvCell(raw: string): string {
  // Neutralise spreadsheet formulas: a cell starting with = + - @ tab or CR gets a leading single quote.
  const v = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export class AuditLog {
  constructor(private readonly store: PlatformDb, private readonly now: () => number = Date.now) {}

  append(e: AuditEntryInput): void {
    this.store.db.prepare(
      `INSERT INTO audit_log (at, actor_type, actor_id, actor_label, workspace_id, action, target, details_json, ip, client, cost_usd)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      this.now(), e.actorType, e.actorId ?? null, e.actorLabel, e.workspaceId ?? null, e.action, e.target ?? null,
      e.details ? JSON.stringify(e.details) : null, e.ip ?? null, e.client ?? null, e.costUsd ?? null,
    );
  }

  query(f: AuditFilter = {}): { entries: AuditEntry[]; nextBefore: number | null } {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (f.workspaceId === null) where.push('workspace_id IS NULL');
    else if (f.workspaceId !== undefined) { where.push('workspace_id = ?'); args.push(f.workspaceId); }
    if (f.actorId !== undefined) { where.push('actor_id = ?'); args.push(f.actorId); }
    if (f.action !== undefined) { where.push('action = ?'); args.push(f.action); }
    if (f.target !== undefined) { where.push('target = ?'); args.push(f.target); }
    if (f.from !== undefined) { where.push('at >= ?'); args.push(f.from); }
    if (f.to !== undefined) { where.push('at <= ?'); args.push(f.to); }
    if (f.before !== undefined) { where.push('id < ?'); args.push(f.before); }
    const limit = Math.min(Math.max(Math.floor(f.limit ?? 100), 1), 500);
    const rows = this.store.db.prepare(
      `SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
    ).all(...args, limit + 1) as unknown as Row[];
    const page = rows.slice(0, limit).map(toEntry);
    return { entries: page, nextBefore: rows.length > limit ? page[page.length - 1]!.id : null };
  }

  toCsv(entries: AuditEntry[]): string {
    const lines = ['at,actor,workspace,action,target,details,ip,client,cost_usd'];
    for (const e of entries) {
      lines.push([
        new Date(e.at).toISOString(), e.actorLabel, e.workspaceId ?? '', e.action, e.target ?? '',
        e.details ? JSON.stringify(e.details) : '', e.ip ?? '', e.client ?? '', e.costUsd === null ? '' : String(e.costUsd),
      ].map(csvCell).join(','));
    }
    return lines.join('\r\n') + '\r\n';
  }

  purge(olderThanDays: number): number {
    const r = this.store.db.prepare('DELETE FROM audit_log WHERE at < ?').run(this.now() - olderThanDays * DAY);
    return Number(r.changes);
  }
}

export function retentionDays(store: PlatformDb): number {
  const r = store.db.prepare('SELECT value_json FROM server_settings WHERE key = ?').get(RETENTION_KEY) as { value_json: string } | undefined;
  if (!r) return DEFAULT_RETENTION;
  const n = Number(JSON.parse(r.value_json));
  return Number.isFinite(n) ? Math.max(MIN_RETENTION, n) : DEFAULT_RETENTION;
}

export function setRetentionDays(store: PlatformDb, n: number): void {
  const v = Math.max(MIN_RETENTION, Math.floor(n));
  store.db.prepare(
    `INSERT INTO server_settings (key, value_json) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json`,
  ).run(RETENTION_KEY, JSON.stringify(v));
}
