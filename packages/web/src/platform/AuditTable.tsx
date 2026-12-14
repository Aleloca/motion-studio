import type { AuditEntry } from '@motion-studio/shared';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { formatDateTime, useLocale, useT } from '../i18n.tsx';
import { Button, Input, Select, Spinner } from '../ui/index.ts';
import { useErrorText } from './common.tsx';
import { call } from './session.ts';

interface Person { id: string; label: string }
interface Filters { actorId: string; action: string; workspaceId: string; from: string; to: string }
const NONE: Filters = { actorId: '', action: '', workspaceId: '', from: '', to: '' };
const PAGE = 50;

/** `YYYY-MM-DD` of a date input → ms at the start (or the end) of that local day. */
const dayMs = (value: string, end: boolean): number | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), end ? 23 : 0, end ? 59 : 0, end ? 59 : 0, end ? 999 : 0).getTime() : null;
};

/** The filters as the server's query string (without the cursor). */
function query(f: Filters, extra: Record<string, string> = {}): string {
  const q = new URLSearchParams();
  if (f.actorId) q.set('actorId', f.actorId);
  if (f.action.trim()) q.set('action', f.action.trim());
  if (f.workspaceId) q.set('workspaceId', f.workspaceId);
  const from = dayMs(f.from, false); if (from !== null) q.set('from', String(from));
  const to = dayMs(f.to, true); if (to !== null) q.set('to', String(to));
  for (const [k, v] of Object.entries(extra)) q.set(k, v);
  return q.toString();
}

/**
 * Audit entries newest first with filters (person, action, from/to, optionally workspace), a cursor ("Load more" asks
 * `before=<nextBefore>`) and a CSV export that carries the same filters. `path` is the API path without `.csv`.
 */
export function AuditTable({ path, people, workspaces }: { path: string; people: Person[]; workspaces?: Person[] }) {
  const p = useT().web.platform.audit;
  const locale = useLocale();
  const errorText = useErrorText();
  const [draft, setDraft] = useState<Filters>(NONE);
  const [applied, setApplied] = useState<Filters>(NONE);
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // A late answer of an earlier filter must not replace the current list.
  const run = useRef(0);

  const load = useCallback(async (f: Filters, before: number | null) => {
    const id = ++run.current;
    setLoading(true); setError(null);
    try {
      const res = await call<{ entries: AuditEntry[]; nextBefore: number | null }>('GET', `${path}?${query(f, { limit: String(PAGE), ...(before === null ? {} : { before: String(before) }) })}`);
      if (id !== run.current) return;
      setEntries((old) => (before === null ? res.entries : [...old, ...res.entries]));
      setNext(res.nextBefore ?? null);
    } catch (err) { if (id === run.current) setError(errorText(err, {})); }
    finally { if (id === run.current) setLoading(false); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);
  useEffect(() => { void load(applied, null); }, [load, applied]);

  const apply = (e: FormEvent) => { e.preventDefault(); setApplied(draft); };
  const set = (patch: Partial<Filters>) => setDraft((d) => ({ ...d, ...patch }));
  const personOptions = [{ value: '', label: p.anyone }, ...people.map((x) => ({ value: x.id, label: x.label }))];
  const wsOptions = workspaces ? [{ value: '', label: p.anyWorkspace }, ...workspaces.map((x) => ({ value: x.id, label: x.label }))] : null;

  return (
    <div className="ms-pf-audit">
      <p className="ms-platform-note">{p.pluginNote}</p>
      <form className="ms-pf-filters" onSubmit={apply}>
        <div className="ms-pf-field"><span>{p.person}</span><Select label={p.person} value={draft.actorId} options={personOptions} onChange={(v) => set({ actorId: v })} /></div>
        {wsOptions ? <div className="ms-pf-field"><span>{p.workspace}</span><Select label={p.workspace} value={draft.workspaceId} options={wsOptions} onChange={(v) => set({ workspaceId: v })} /></div> : null}
        <label>{p.action}<Input value={draft.action} onChange={(e) => set({ action: e.target.value })} /></label>
        <label>{p.from}<Input type="date" value={draft.from} onChange={(e) => set({ from: e.target.value })} /></label>
        <label>{p.to}<Input type="date" value={draft.to} onChange={(e) => set({ to: e.target.value })} /></label>
        <Button type="submit">{p.apply}</Button>
        <a className="ms-pf-csv" href={`${path}.csv?${query(applied)}`} download>{p.exportCsv}</a>
      </form>
      {error ? <p role="alert" className="ms-platform-error">{p.failed}</p> : null}
      {entries.length > 0 ? (
        <table className="ms-pf-table">
          <thead><tr><th>{p.when}</th><th>{p.actor}</th><th>{p.actionCol}</th><th>{p.targetCol}</th></tr></thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id}>
                <td>{formatDateTime(locale, new Date(e.at).toISOString())}</td>
                <td>{e.actorLabel}</td>
                <td><code>{e.action}</code></td>
                <td>{e.target ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : loading ? null : <p className="ms-platform-note">{p.empty}</p>}
      {loading ? <Spinner size={16} /> : null}
      {next !== null && !loading ? <Button onClick={() => void load(applied, next)}>{p.loadMore}</Button> : null}
    </div>
  );
}
