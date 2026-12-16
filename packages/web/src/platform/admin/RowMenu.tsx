import { useRef, useState } from 'react';
import { useT } from '../../i18n.tsx';
import { Button, Icon, NavItem, Popover } from '../../ui/index.ts';

export interface RowMenuItem {
  label: string;
  /** The accessible name when the visible label does not say whom it acts on. */
  ariaLabel?: string;
  danger?: boolean;
  /** Not choosable; `title` says why. */
  disabled?: boolean;
  title?: string;
  onSelect(): void;
}

/**
 * The "⋯" menu of an administration row: its rare actions as rows of a popover (the account menu's pattern). Closes on
 * a choice and on Esc; the focus goes back to the button.
 */
export function RowMenu({ name, items }: { name: string; items: RowMenuItem[] }) {
  const a = useT().web.platform.admin;
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button ref={anchor} variant="ghost" size="sm" icon className="ms-admin-more" aria-label={a.actionsFor({ name })} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Icon name="more" size={16} strokeWidth={2.2} />
      </Button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={anchor} placement="bottom-end" width={260}>
        {items.map((item) => (
          <NavItem
            key={item.label}
            data-row=""
            className={item.danger ? 'ms-admin-danger' : undefined}
            aria-label={item.ariaLabel}
            disabled={item.disabled}
            title={item.title}
            onClick={() => { setOpen(false); item.onSelect(); }}
          >
            {item.label}
          </NavItem>
        ))}
      </Popover>
    </>
  );
}
