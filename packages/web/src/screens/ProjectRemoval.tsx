// Archive and delete of a whole project from the projects screen: the card's "…" menu, the confirmation of the delete (it
// names the project and says it disappears for everyone; a refusal of the server, such as a running job, shows inside it)
// and the archived projects list ("Progetti archiviati") with Restore and Delete.
import type { ProjectListItem } from '@motion-studio/shared';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api.ts';
import { relativeTime, useLocale, useT } from '../i18n.tsx';
import { useWorkspaceRole } from '../platform/role.tsx';
import { Button, Empty, Icon, Modal, NavItem, Popover, toast } from '../ui/index.ts';
import { message } from './common.tsx';
import './variants/variants.css';

type Readable = Extract<ProjectListItem, { ok: true }>;

/** Archive: a workspace admin, a server admin, or the single-user app (no role). Delete: admins only. Members and viewers: neither. */
export function useProjectPowers(): { archive: boolean; remove: boolean } {
  const role = useWorkspaceRole();
  const admin = role === 'admin' || role === 'server-admin';
  return { archive: admin || role === null, remove: admin };
}

interface Removal {
  busy: boolean;
  archive(): void;
  restore(): void;
  askDelete(): void;
  /** The delete confirmation: render it outside any popover. */
  dialog: ReactNode;
}

function useProjectRemoval(slug: string, name: string, onChanged: () => void): Removal {
  const r = useT().web.projects.removal;
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const restore = async () => {
    try {
      await api.unarchiveProject(slug);
      toast.show(r.restored({ name }), { tone: 'ok' });
      onChanged();
    } catch (e) {
      toast.show(r.restoreFailed({ detail: message(e) }), { tone: 'neutral' });
    }
  };
  const archive = async () => {
    try {
      await api.archiveProject(slug);
      toast.show(r.archived({ name }), { tone: 'ok', action: { label: r.restore, run: () => { void restore(); } } });
      onChanged();
    } catch (e) {
      toast.show(r.archiveFailed({ detail: message(e) }), { tone: 'neutral' });
    }
  };
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteProject(slug);
      setAsking(false);
      toast.show(r.deleted({ name }), { tone: 'ok' });
      onChanged();
    } catch (e) {
      setError(message(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const close = () => { if (!busy) { setAsking(false); setError(null); } };
  const dialog = (
    <Modal open={asking} onClose={close} label={r.deleteTitle({ name })} width={460} dismissible={!busy}>
      <div className="ms-vdlg" data-testid="project-delete-dialog">
        <h2>{r.deleteTitle({ name })}</h2>
        <p className="ms-vdlg-hint">{r.deleteBody}</p>
        {error ? <p role="alert" className="ms-vdlg-err">{error}</p> : null}
        <div className="ms-vdlg-actions">
          <Button type="button" variant="ghost" onClick={close} disabled={busy}>{r.cancel}</Button>
          <Button type="button" variant="danger" loading={busy} onClick={() => void remove()}>{r.deleteConfirm}</Button>
        </div>
      </div>
    </Modal>
  );
  return {
    busy, dialog,
    archive: () => { void archive(); },
    restore: () => { void restore(); },
    askDelete: () => { setError(null); setAsking(true); },
  };
}

/** The "…" button of a project card with its menu; nothing for someone who may neither archive nor delete. */
export function ProjectMenu({ slug, name, onChanged }: { slug: string; name: string; onChanged(): void }) {
  const r = useT().web.projects.removal;
  const powers = useProjectPowers();
  const removal = useProjectRemoval(slug, name, onChanged);
  const [open, setOpen] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  if (!powers.archive && !powers.remove) return null;
  const close = () => setOpen(false);
  return (
    <>
      <span className="ms-pcard-menu" {...(open ? { 'data-open': '' } : {})}>
        <Button
          ref={more} variant="outline" size="sm" icon aria-label={r.menu({ name })} aria-haspopup="menu" aria-expanded={open}
          onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen((o) => !o); }}
        >
          <Icon name="more" size={14} />
        </Button>
      </span>
      <Popover open={open} onClose={close} anchor={more} placement="bottom-end" width={220}>
        <div role="menu" aria-label={r.menu({ name })}>
          {powers.archive ? <NavItem data-row="" role="menuitem" icon="folder" onClick={() => { close(); removal.archive(); }}>{r.archive}</NavItem> : null}
          {powers.remove ? <NavItem data-row="" role="menuitem" icon="trash" onClick={() => { close(); removal.askDelete(); }}>{r.delete}</NavItem> : null}
        </div>
      </Popover>
      {removal.dialog}
    </>
  );
}

/** The archived projects: members see the rows only; the actions follow `useProjectPowers`. */
export function ArchivedProjects({ items, onBack, onChanged }: { items: Readable[]; onBack(): void; onChanged(): void }) {
  const r = useT().web.projects.removal;
  return (
    <div className="ms-projects ms-parchived">
      <section className="ms-projects-list">
        <div className="ms-projects-head">
          <Button variant="ghost" size="sm" onClick={onBack}><Icon name="back" size={13} />{r.back}</Button>
          <h1>{r.archivedTitle}</h1>
        </div>
        {items.length === 0 ? <Empty icon="check" title={r.archivedEmpty} /> : (
          <ul className="ms-parchived-list" aria-label={r.archivedTitle}>
            {items.map((it) => <ArchivedRow key={it.slug} item={it} onChanged={onChanged} />)}
          </ul>
        )}
      </section>
    </div>
  );
}

function ArchivedRow({ item, onChanged }: { item: Readable; onChanged(): void }) {
  const r = useT().web.projects.removal;
  const locale = useLocale();
  const powers = useProjectPowers();
  const removal = useProjectRemoval(item.slug, item.project.name, onChanged);
  const at = item.project.archivedAt;
  return (
    <li className="ms-card ms-parchived-row">
      <div className="ms-parchived-text">
        <b>{item.project.name}</b>
        {at ? <span className="ms-faint">{r.archivedOn({ when: relativeTime(locale, at) })}</span> : null}
      </div>
      {powers.archive ? <Button size="sm" variant="outline" onClick={removal.restore}><Icon name="undo" size={13} />{r.restore}</Button> : null}
      {powers.remove ? <Button size="sm" variant="ghost" onClick={removal.askDelete}><Icon name="trash" size={13} />{r.delete}</Button> : null}
      {removal.dialog}
    </li>
  );
}
