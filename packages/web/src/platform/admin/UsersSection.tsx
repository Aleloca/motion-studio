import type { UserView, WorkspaceView } from '@motion-studio/shared';
import { useState } from 'react';
import { useT } from '../../i18n.tsx';
import { Head } from '../../screens/common.tsx';
import { Button, Pill, Select, Spinner, Toggle } from '../../ui/index.ts';
import { InviteForm, Section, useConfirm, useErrorText, useRoleOptions } from '../common.tsx';
import { call } from '../session.ts';
import { useList } from './shared.ts';

/** «Utenti»: the section's head over today's content. */
export function UsersSection() {
  const a = useT().web.platform.admin;
  return <><Head title={a.nav.users} sub={a.subs.users} /><UsersBody /></>;
}

function UsersBody() {
  const p = useT().web.platform;
  const errorText = useErrorText();
  const roles = useRoleOptions();
  const confirm = useConfirm();
  const users = useList<UserView>('/api/admin/users');
  const workspaces = useList<WorkspaceView>('/api/admin/workspaces');
  const [makeAdmin, setMakeAdmin] = useState(false);
  const [workspaceId, setWorkspaceId] = useState('');
  const [role, setRole] = useState<'admin' | 'member' | 'viewer'>('member');
  const act = async (run: () => Promise<unknown>) => {
    try { await run(); users.setError(null); } catch (err) { users.setError(err); }
    users.reload();
  };
  const update = (u: UserView, patch: { disabled?: boolean; isAdmin?: boolean }) => act(() => call('PUT', `/api/admin/users/${encodeURIComponent(u.id)}`, patch));
  const wsOptions = [{ value: '', label: p.admin.noWorkspace }, ...(workspaces.list ?? []).map((w) => ({ value: w.id, label: w.name }))];
  return (
    <Section title={p.admin.users}>
      {confirm.node}
      {users.error ? <p role="alert" className="ms-platform-error">{errorText(users.error)}</p> : null}
      {users.list === null ? (users.error ? null : <Spinner size={16} />) : (
        <table className="ms-pf-table">
          <thead><tr><th>{p.members.name}</th><th>{p.members.email}</th><th /></tr></thead>
          <tbody>
            {users.list.map((u) => (
              <tr key={u.id}>
                <td>{u.name}{u.isAdmin ? <> <Pill>{p.admin.admin}</Pill></> : null}{u.disabled ? <> <Pill>{p.admin.disabledBadge}</Pill></> : null}</td>
                <td>{u.email}</td>
                <td className="ms-pf-actions">
                  <Button variant="ghost" onClick={() => (u.disabled ? void update(u, { disabled: false }) : confirm.ask(p.confirm.disableUser({ name: u.name }), () => void update(u, { disabled: true })))}>{u.disabled ? p.admin.enable({ name: u.name }) : p.admin.disable({ name: u.name })}</Button>
                  <Button variant="ghost" onClick={() => (u.isAdmin ? confirm.ask(p.confirm.revokeAdmin({ name: u.name }), () => void update(u, { isAdmin: false })) : void update(u, { isAdmin: true }))}>{u.isAdmin ? p.admin.revokeAdmin({ name: u.name }) : p.admin.grantAdmin({ name: u.name })}</Button>
                  {u.totpEnabled ? <Button variant="ghost" onClick={() => confirm.ask(p.confirm.resetTotp({ name: u.name }), () => void act(() => call('POST', `/api/admin/users/${encodeURIComponent(u.id)}/reset-totp`)))}>{p.admin.resetTotp({ name: u.name })}</Button> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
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
    </Section>
  );
}
