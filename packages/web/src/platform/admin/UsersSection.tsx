import type { UserView, WorkspaceView } from '@motion-studio/shared';
import { useState } from 'react';
import { useT } from '../../i18n.tsx';
import { Head, Row } from '../../screens/common.tsx';
import { Button, Card, Icon, Modal, Pill, Select, Spinner, Toggle } from '../../ui/index.ts';
import { InviteForm, useConfirm, useErrorText, useRoleOptions } from '../common.tsx';
import { call } from '../session.ts';
import { RowMenu, type RowMenuItem } from './RowMenu.tsx';
import { useList } from './shared.ts';

/**
 * «Utenti»: one row per user (name, email, pills) with its actions in a "⋯" menu; «Invita» in the head opens the
 * invitation in a dialog.
 */
export function UsersSection() {
  const p = useT().web.platform;
  const a = p.admin;
  const errorText = useErrorText();
  const confirm = useConfirm();
  const users = useList<UserView>('/api/admin/users');
  const [inviting, setInviting] = useState(false);
  const act = async (run: () => Promise<unknown>) => {
    try { await run(); users.setError(null); } catch (err) { users.setError(err); }
    users.reload();
  };
  const update = (u: UserView, patch: { disabled?: boolean; isAdmin?: boolean }) => act(() => call('PUT', `/api/admin/users/${encodeURIComponent(u.id)}`, patch));
  const itemsOf = (u: UserView): RowMenuItem[] => [
    u.disabled
      ? { label: a.enableItem, ariaLabel: a.enable({ name: u.name }), onSelect: () => void update(u, { disabled: false }) }
      : { label: a.disableItem, ariaLabel: a.disable({ name: u.name }), danger: true, onSelect: () => confirm.ask(p.confirm.disableUser({ name: u.name }), () => void update(u, { disabled: true })) },
    u.isAdmin
      ? { label: a.revokeAdminItem, ariaLabel: a.revokeAdmin({ name: u.name }), danger: true, onSelect: () => confirm.ask(p.confirm.revokeAdmin({ name: u.name }), () => void update(u, { isAdmin: false })) }
      : { label: a.grantAdminItem, ariaLabel: a.grantAdmin({ name: u.name }), onSelect: () => void update(u, { isAdmin: true }) },
    ...(u.totpEnabled
      ? [{ label: a.resetTotpItem, ariaLabel: a.resetTotp({ name: u.name }), danger: true, onSelect: () => confirm.ask(p.confirm.resetTotp({ name: u.name }), () => void act(() => call('POST', `/api/admin/users/${encodeURIComponent(u.id)}/reset-totp`))) }]
      : []),
  ];
  return (
    <>
      <Head title={a.nav.users} sub={a.subs.users}>
        <Button variant="ink" onClick={() => setInviting(true)}><Icon name="plus" size={14} />{a.invite}</Button>
      </Head>
      {confirm.node}
      {users.error ? <p role="alert" className="ms-platform-error">{errorText(users.error)}</p> : null}
      {users.list === null ? (users.error ? null : <Spinner size={16} />) : (
        <Card className="ms-set-card" data-enter>
          {users.list.map((u) => (
            <Row
              key={u.id}
              title={u.name}
              sub={(
                <span className="ms-admin-sub">
                  {u.email}
                  {u.isAdmin ? <Pill tone="accent">{a.admin}</Pill> : null}
                  {u.disabled ? <Pill tone="warn">{a.disabledBadge}</Pill> : null}
                  {u.totpEnabled ? <Pill tone="ok">{a.totpBadge}</Pill> : null}
                </span>
              )}
            >
              <RowMenu name={u.name} items={itemsOf(u)} />
            </Row>
          ))}
        </Card>
      )}
      <Modal open={inviting} onClose={() => setInviting(false)} label={a.inviteTitle} width={460}>
        <InviteDialog onClose={() => setInviting(false)} />
      </Modal>
    </>
  );
}

/**
 * The invitation, with the server's extras: make admin, and a workspace with a role. Mounted only while open. «Chiudi»
 * at the bottom right, as in the other dialogs (the link stays to copy until then).
 */
function InviteDialog({ onClose }: { onClose(): void }) {
  const t = useT();
  const p = t.web.platform;
  const roles = useRoleOptions();
  const workspaces = useList<WorkspaceView>('/api/admin/workspaces');
  const [makeAdmin, setMakeAdmin] = useState(false);
  const [workspaceId, setWorkspaceId] = useState('');
  const [role, setRole] = useState<'admin' | 'member' | 'viewer'>('member');
  const wsOptions = [{ value: '', label: p.admin.noWorkspace }, ...(workspaces.list ?? []).map((w) => ({ value: w.id, label: w.name }))];
  return (
    <div className="ms-admin-dialog">
      <h2>{p.admin.inviteTitle}</h2>
      <InviteForm
        url="/api/admin/invites"
        extra={{
          body: () => ({ ...(makeAdmin ? { isAdmin: true } : {}), ...(workspaceId ? { workspaceId, role } : {}) }),
          fields: (
            <>
              <div className="ms-pf-check"><Toggle on={makeAdmin} onChange={setMakeAdmin} label={p.admin.makeAdmin} /><span>{p.admin.makeAdmin}</span></div>
              <div className="ms-pf-field"><span>{p.admin.inviteWorkspace}</span><Select label={p.admin.inviteWorkspace} value={workspaceId} options={wsOptions} onChange={setWorkspaceId} /></div>
              {workspaceId ? <div className="ms-pf-field"><span>{p.inviteForm.role}</span><Select label={p.inviteForm.role} value={role} options={roles} onChange={(v) => setRole(v)} /></div> : null}
            </>
          ),
        }}
      />
      <div className="ms-admin-dialog-actions">
        <Button variant="ghost" onClick={onClose}>{t.common.close}</Button>
      </div>
    </div>
  );
}
