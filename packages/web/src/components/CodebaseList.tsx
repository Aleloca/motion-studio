import type { LinkedCodebase } from '@motion-studio/shared';
import type { CodebaseCheck } from '../api.ts';
import { useT } from '../i18n.tsx';
import { Button, Icon, Input, Pill } from '../ui/index.ts';
import { CodebasePicker } from '../platform/CodebasePicker.tsx';
import './codebase.css';

/** Linked code folders inside a form (New creative, Brief): read-only folders the agent can read, picked among the server's. */
export function CodebaseList({ value, checks, onChange, disabled }: { value: LinkedCodebase[]; checks?: CodebaseCheck[]; onChange: (next: LinkedCodebase[]) => void; disabled?: boolean }) {
  const c = useT().web.codebase;
  return (
    <div className="ms-cbl">
      <p className="ms-cbl-hint">{c.hint}</p>
      {value.map((cb, i) => (
        <div key={cb.path} className="ms-cbl-item">
          <span className="ms-cbl-icon" aria-hidden="true"><Icon name="code" size={13} /></span>
          <span className="ms-cbl-path">{cb.path}</span>
          {checks?.find((x) => x.path === cb.path)?.exists === false ? <Pill tone="warn">{c.notFound}</Pill> : null}
          <Input className="ms-cbl-note" aria-label={c.noteFor({ path: cb.path })} value={cb.note ?? ''} disabled={disabled}
            onChange={(e) => onChange(value.map((x, k) => (k === i ? { path: x.path, ...(e.target.value ? { note: e.target.value } : {}) } : x)))} />
          <Button size="sm" variant="ghost" icon disabled={disabled} aria-label={c.remove({ path: cb.path })} title={c.remove({ path: cb.path })}
            onClick={() => onChange(value.filter((_, k) => k !== i))}><Icon name="close" size={11} /></Button>
        </div>
      ))}
      <CodebasePicker disabled={disabled} taken={value.map((x) => x.path)} onPick={(folder, name) => onChange([...value, { path: folder, note: name }])} />
    </div>
  );
}
