import type { WorkspaceView } from '@motion-studio/shared';
import { useState, type FormEvent } from 'react';
import { useT } from '../../i18n.tsx';
import { Head, Row } from '../../screens/common.tsx';
import { Button, Card, Empty, Icon, Input, Modal, Spinner } from '../../ui/index.ts';
import { useErrorText } from '../common.tsx';
import { call, nav, useSession } from '../session.ts';
import { RowMenu } from './RowMenu.tsx';
import { useList } from './shared.ts';

/**
 * «Workspace»: one row per workspace with «Apri membri» and a "⋯" menu (rename, in a dialog); «Nuovo workspace» in the
 * head (and in the empty card) creates one in a dialog.
 */
export function WorkspacesSection() {
  const t = useT();
  const a = t.web.platform.admin;
  const errorText = useErrorText();
  const { list, error, reload } = useList<WorkspaceView>('/api/admin/workspaces');
  const { refresh } = useSession();
  const [creating, setCreating] = useState(false);
  // The workspace being renamed stays set while its dialog closes (the exit animation still shows it).
  const [renaming, setRenaming] = useState<WorkspaceView | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const newButton = <Button variant="ink" onClick={() => setCreating(true)}><Icon name="plus" size={14} />{a.newWorkspaceButton}</Button>;
  const create = async (name: string) => {
    await call('POST', '/api/admin/workspaces', { name });
    setCreating(false);
    reload();
    // The account's workspaces (switcher, `/`) include the new one.
    refresh();
  };
  const rename = async (w: WorkspaceView, name: string) => {
    await call('PUT', `/api/admin/workspaces/${encodeURIComponent(w.id)}`, { name });
    setRenameOpen(false);
    reload();
  };
  return (
    <>
      <Head title={a.nav.workspaces} sub={a.subs.workspaces}>{newButton}</Head>
      {error ? <p role="alert" className="ms-platform-error">{errorText(error)}</p> : null}
      {list === null ? (error ? null : <Spinner size={16} />) : (
        <Card className="ms-set-card" data-enter>
          {list.length === 0 ? <Empty icon="folder" title={a.noWorkspaces} sub={a.noWorkspacesSub} action={newButton} /> : list.map((w) => (
            <Row key={w.id} title={w.name}>
              <Button variant="outline" size="sm" aria-label={a.openMembers({ name: w.name })} onClick={() => nav.assign(`/w/${w.id}/#/settings/members`)}>{a.openMembersShort}</Button>
              <RowMenu name={w.name} items={[{ label: a.renameItem, ariaLabel: a.renameItemFor({ name: w.name }), onSelect: () => { setRenaming(w); setRenameOpen(true); } }]} />
            </Row>
          ))}
        </Card>
      )}
      <Modal open={creating} onClose={() => setCreating(false)} label={a.newWorkspaceButton} width={420}>
        <NameDialog title={a.newWorkspaceButton} inputLabel={a.newWorkspace} initial="" submit={a.createWorkspace} onSubmit={create} onCancel={() => setCreating(false)} />
      </Modal>
      <Modal open={renameOpen && renaming !== null} onClose={() => setRenameOpen(false)} label={renaming ? a.rename({ name: renaming.name }) : a.renameItem} width={420}>
        {renaming ? (
          <NameDialog
            title={a.rename({ name: renaming.name })}
            inputLabel={a.workspaceName({ name: renaming.name })}
            initial={renaming.name}
            submit={t.common.save}
            submitLabel={a.rename({ name: renaming.name })}
            onSubmit={(name) => rename(renaming, name)}
            key={renaming.id}
            onCancel={() => setRenameOpen(false)}
          />
        ) : null}
      </Modal>
    </>
  );
}

/** A dialog with one name field: the server's refusal is shown in it, and what was typed stays. */
function NameDialog({ title, inputLabel, initial, submit, submitLabel, onSubmit, onCancel }: {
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
