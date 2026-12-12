import { useId, useRef, useState, type FormEvent } from 'react';
import { useT } from '../../i18n.tsx';
import { Button, Input } from '../../ui/index.ts';
import '../../components/codebase.css';
import { message } from '../common.tsx';
import { CodebasePicker } from '../../platform/CodebasePicker.tsx';

/**
 * Adds a codebase as a brand source (Phase 14): a folder picked among the server's, an optional note and the read-only
 * hint. A refusal of the core (overlap, root, missing…) arrives already localized and is shown under the field.
 * `suggestions` and `autoFocus` are left over from the typed path field and no longer used.
 */
export function CodebaseSourceForm({ taken, submitLabel, onSubmit }: {
  suggestions: string[]; taken: string[]; submitLabel: string; autoFocus?: boolean; onSubmit(path: string, note: string): Promise<void>;
}) {
  const t = useT();
  const c = t.web.brand.codebase;
  const [path, setPath] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false); // a double click or Enter while the first submit runs adds nothing twice
  const errorId = useId();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (running.current) return;
    const p = path.trim();
    if (!p) { setError(c.needPath); return; }
    running.current = true; setBusy(true); setError(null);
    try { await onSubmit(p, note.trim()); setPath(''); setNote(''); }
    catch (err) { setError(message(err)); }
    finally { running.current = false; setBusy(false); }
  };
  return (
    <form className="ms-cbl" onSubmit={(e) => void submit(e)}>
      <CodebasePicker selected={path} taken={taken} onPick={(folder) => { setPath(folder); setError(null); }} />
      <Input className="ms-cbl-input" aria-label={c.noteAria} placeholder={c.notePlaceholder} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
      <p className="ms-cbl-hint">{c.hint}</p>
      {error ? <p id={errorId} role="alert" className="ms-cbl-error">{error}</p> : null}
      <Button type="submit" variant="ink" size="sm" className="ms-bstart" loading={busy} disabled={!path.trim()}>{submitLabel}</Button>
    </form>
  );
}
