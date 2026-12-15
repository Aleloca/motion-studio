import { useState, type FormEvent } from 'react';
import { useT } from '../../i18n.tsx';
import { Button, Input } from '../../ui/index.ts';
import { useErrorText } from '../common.tsx';

/** A dialog with one name field: the server's refusal is shown in it, and what was typed stays. */
export function NameDialog({ title, inputLabel, initial, submit, submitLabel, onSubmit, onCancel }: {
  title: string;
  inputLabel: string;
  initial: string;
  submit: string;
  submitLabel?: string;
  onSubmit(name: string): Promise<void>;
  onCancel(): void;
}) {
  const t = useT();
  const errorText = useErrorText();
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const trimmed = name.trim();
  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!trimmed || trimmed === initial) return;
    setBusy(true); setError(null);
    try { await onSubmit(trimmed); } catch (err) { setError(err); setBusy(false); }
  };
  return (
    <form className="ms-admin-dialog" onSubmit={(e) => void send(e)}>
      <h2>{title}</h2>
      <label className="ms-pf-field">{inputLabel}<Input required autoFocus value={name} onChange={(e) => setName(e.target.value)} /></label>
      {error ? <p role="alert" className="ms-platform-error">{errorText(error)}</p> : null}
      <div className="ms-admin-dialog-actions">
        <Button variant="ghost" onClick={onCancel} disabled={busy}>{t.common.cancel}</Button>
        <Button type="submit" variant="ink" loading={busy} disabled={!trimmed || trimmed === initial} aria-label={submitLabel}>{submit}</Button>
      </div>
    </form>
  );
}
