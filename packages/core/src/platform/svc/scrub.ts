import type { DatabaseSync } from 'node:sqlite';

/**
 * Service API (spec §7, true deletion): the platform's records of a purged object keep ids, never a name a client gave.
 * A project's slug comes from its name and a creative's from its brief, and an asset's file name may be the client's own:
 * once purged, each is replaced by the object's public id in the audit log (target and details), the agent runs and the
 * usage rows of the workspace. Idempotent: a purge resumed after a restart runs it again and finds nothing left.
 */
export interface PurgedName {
  /** The slug or file name to remove. */
  name: string;
  /** The public id that takes its place. */
  publicId: string;
}

/**
 * A name stands alone: not part of a longer slug or file name (`a-1` in `a-10`, `pic.png` in `pic.png.bak`). A slug has
 * no dot, so a dot beside it ends it: a download link joins `<workspace>.<slug>.<id>`.
 */
function pattern(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const word = name.includes('.') ? '[A-Za-z0-9._-]' : '[A-Za-z0-9_-]';
  return new RegExp(`(?<!${word})${escaped}(?!${word})`, 'g');
}

function replaceAll(text: string, names: Array<{ re: RegExp; publicId: string }>): string {
  let out = text;
  for (const n of names) out = out.replace(n.re, n.publicId);
  return out;
}

/**
 * Replaces each name by its public id in the workspace's records of the project `project` (its slug, as the records
 * know it): the audit lines whose target is the project or one of its creatives, or whose details name it; its agent
 * runs; its usage rows; with `clientId`, that client's webhook events that name the project. Rows of other projects
 * are never touched, even when they hold the same name. `commands`: the audit's agent tool lines of the whole project,
 * or of the creative named, lose their `command`, which may quote the brief's text.
 */
export function scrubPurgedNames(
  db: DatabaseSync, ws: string, project: string, names: PurgedName[], commands?: { creative?: string }, clientId?: string,
): void {
  const live = names.filter((n) => n.name.length > 0 && n.name !== n.publicId);
  if (!live.length) return;
  const res = live.map((n) => ({ re: pattern(n.name), publicId: n.publicId }));
  const projectRe = new RegExp(pattern(project).source);
  const fix = (v: string | null) => (v === null ? null : replaceAll(v, res));

  const tx = () => {
    const audit = (db.prepare(
      'SELECT id, action, target, details_json FROM audit_log WHERE workspace_id = ? AND (target = ? OR target LIKE ? OR details_json LIKE ?)',
    ).all(ws, project, `${project}/%`, `%${project}%`) as Array<{ id: number; action: string; target: string | null; details_json: string | null }>)
      .filter((r) => r.target === project || (r.target ?? '').startsWith(`${project}/`) || (r.details_json !== null && projectRe.test(r.details_json)));
    const setAudit = db.prepare('UPDATE audit_log SET target = ?, details_json = ? WHERE id = ?');
    const commandPrefix = commands ? (commands.creative !== undefined ? `${project}/${commands.creative}` : project) : null;
    for (const r of audit) {
      let details = r.details_json;
      // The agent's commands under the purged project or creative: dropped whole, before the names are replaced.
      if (commandPrefix !== null && r.action === 'agent.tool' && details !== null && (r.target === commandPrefix || (r.target ?? '').startsWith(`${commandPrefix}/`))) {
        try {
          const d = JSON.parse(details) as Record<string, unknown>;
          delete d.command;
          details = JSON.stringify(d);
        } catch { details = null; }
      }
      setAudit.run(fix(r.target), fix(details), r.id);
    }
    const runs = db.prepare('SELECT id, project, creative, error FROM agent_runs WHERE workspace_id = ? AND project = ?')
      .all(ws, project) as Array<{ id: number | string; project: string | null; creative: string | null; error: string | null }>;
    const setRun = db.prepare('UPDATE agent_runs SET project = ?, creative = ?, error = ? WHERE id = ?');
    for (const r of runs) setRun.run(fix(r.project), fix(r.creative), fix(r.error), r.id);
    const usage = db.prepare('SELECT id, project FROM workspace_usage WHERE workspace_id = ? AND project = ?')
      .all(ws, project) as Array<{ id: number | string; project: string | null }>;
    const setUsage = db.prepare('UPDATE workspace_usage SET project = ? WHERE id = ?');
    for (const r of usage) setUsage.run(fix(r.project), r.id);
    // The client's webhook events that name the project (an export's download links): the same ids.
    if (clientId !== undefined) {
      const events = db.prepare('SELECT event_id, body FROM svc_outbox WHERE client_id = ? AND body LIKE ?')
        .all(clientId, `%${project}%`) as Array<{ event_id: string; body: string }>;
      const setEvent = db.prepare('UPDATE svc_outbox SET body = ? WHERE event_id = ?');
      for (const e of events) setEvent.run(replaceAll(e.body, res), e.event_id);
    }
  };

  db.exec('BEGIN IMMEDIATE');
  try { tx(); db.exec('COMMIT'); } catch (err) { db.exec('ROLLBACK'); throw err; }
}
