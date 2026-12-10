import { useRef, useState } from 'react';
import { useT } from '../i18n.tsx';
import { Icon, NavItem, Popover, Pill } from '../ui/index.ts';
import { useReadOnly } from './role.tsx';
import { navigatePath, rememberWorkspace, useSession, usePathname, workspaceIdOfPath } from './session.ts';

/** Top bar: the workspace in use, a menu with every workspace of the account, and the "Read only" badge for a viewer. Nothing outside the platform. */
export function WorkspaceSwitcher() {
  const p = useT().web.platform;
  const { me, platform } = useSession();
  const readOnly = useReadOnly();
  const path = usePathname();
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  if (!platform || !me) return null;
  const current = workspaceIdOfPath(path);
  const name = me.workspaces.find((w) => w.id === current)?.name ?? p.switcher.label;
  const pick = (id: string) => { setOpen(false); rememberWorkspace(id); navigatePath(`/w/${id}/`); };
  return (
    <>
      {readOnly ? <Pill>{p.readOnly}</Pill> : null}
      <button ref={anchor} type="button" className="ms-switcher" aria-label={p.switcher.label} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span>{name}</span><Icon name="chevron" size={12} />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={anchor} placement="bottom-end" width={240}>
        {me.workspaces.length === 0 ? <span className="ms-cap ms-pop-cap">{p.switcher.none}</span> : null}
        {me.workspaces.map((w) => (
          <NavItem key={w.id} data-row="" on={w.id === current} onClick={() => pick(w.id)}>{w.name}</NavItem>
        ))}
      </Popover>
    </>
  );
}
