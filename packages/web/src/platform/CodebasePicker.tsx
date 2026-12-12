import { useT } from '../i18n.tsx';
import { Chip, Spinner } from '../ui/index.ts';
import { useCodebases } from './CodebasesScreen.tsx';

/**
 * A form links the workspace's own codebases instead of typing a folder: the ready ones are listed by
 * name and a click hands back the folder path the server accepts. `taken` paths are already linked; `selected` marks one;
 * `describedBy`: the id of the form's error about the pick.
 */
export function CodebasePicker({ onPick, taken = [], selected, disabled, describedBy }: {
  onPick(folder: string, name: string): void;
  taken?: string[];
  selected?: string;
  disabled?: boolean;
  describedBy?: string;
}) {
  const p = useT().web.platform.picker;
  const { codebases, error } = useCodebases();
  const ready = (codebases ?? []).filter((c) => c.status === 'ready' && c.folder);
  return (
    <div className="ms-cbl" role="group" aria-label={p.label} aria-describedby={describedBy}>
      {codebases === null ? (error ? <p role="alert" className="ms-cbl-error">{p.failed}</p> : <Spinner size={14} />) : ready.length === 0 ? <p className="ms-cbl-hint">{p.empty}</p> : (
        <div className="ms-bcb-sugg">
          {ready.map((c) => (
            <Chip key={c.id} icon="folder" on={selected === c.folder} disabled={disabled || taken.includes(c.folder!)} title={c.folder!} onClick={() => onPick(c.folder!, c.name)}>{c.name}</Chip>
          ))}
        </div>
      )}
    </div>
  );
}
