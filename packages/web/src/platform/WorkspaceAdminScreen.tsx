import type { MemberView, WorkspaceClaudeAccount, WorkspaceRole } from '@motion-studio/shared';
import { useCallback, useEffect, useState } from 'react';
import { useT } from '../i18n.tsx';
import { Button, Select, Spinner } from '../ui/index.ts';
import { AuditTable } from './AuditTable.tsx';
import { ClaudeStatus, Denied, InviteForm, Page, Section, useCanManage, useConfirm, useErrorText, useRoleOptions } from './common.tsx';
import { apiBase } from './base.ts';
import { call } from './session.ts';

/** Hook: the members of the open workspace (workspace admin or server admin only). */
function useMembers() {
  const [members, setMembers] = useState<MemberView[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const reload = useCallback(() => {
    call<MemberView[]>('GET', `${apiBase()}/members`).then((m) => { setMembers(m); }).catch(setError);
  }, []);
  useEffect(reload, [reload]);
  return { members, error, reload, setError };
}

/** `/w/<id>/#/settings/members`: roles, removal and invitations (the link is shown to copy; no email is sent). */
export function MembersScreen() {
  return useCanManage() ? <Members /> : <Denied />;
}

function Members() {
  const p = useT().web.platform;
  const errorText = useErrorText();
  const roles = useRoleOptions();
  const { members, error, reload, setError } = useMembers();
  const base = apiBase();
  const confirm = useConfirm();

  const act = async (run: () => Promise<unknown>) => {
    try { await run(); setError(null); } catch (err) { setError(err); }
    reload();
  };
  const setRole = (m: MemberView, role: WorkspaceRole) => act(() => call('PUT', `${base}/members/${encodeURIComponent(m.userId)}`, { role }));
  const remove = (m: MemberView) => act(() => call('DELETE', `${base}/members/${encodeURIComponent(m.userId)}`));

  return (
    <Page title={p.members.title}>
      {confirm.node}
      <Section title={p.members.title}>
        {error ? <p role="alert" className="ms-platform-error">{errorText(error)}</p> : null}
        {members === null ? (error ? null : <Spinner size={16} />) : members.length === 0 ? <p className="ms-platform-note">{p.members.empty}</p> : (
          <table className="ms-pf-table">
            <thead><tr><th>{p.members.name}</th><th>{p.members.email}</th><th>{p.members.role}</th><th /></tr></thead>
            <tbody>
              {members.map((m) => (
                <tr key={m.userId}>
                  <td>{m.name}</td>
                  <td>{m.email}</td>
                  <td><Select label={p.members.roleOf({ name: m.name })} value={m.role} options={roles} onChange={(r) => void setRole(m, r)} /></td>
                  <td><Button variant="ghost" onClick={() => confirm.ask(p.confirm.removeMember({ name: m.name }), () => void remove(m))}>{p.members.remove({ name: m.name })}</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>
      <Section title={p.members.invite}>
        <InviteForm url={`${base}/invites`} withRole />
      </Section>
      <ClaudeAccountsSection />
    </Page>
  );
}

/** The workspace's Claude accounts in their order of use, read-only: only a server administrator changes them. */
function ClaudeAccountsSection() {
  const p = useT().web.platform.admin.claude;
  const errorText = useErrorText();
  const [list, setList] = useState<WorkspaceClaudeAccount[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { call<WorkspaceClaudeAccount[]>('GET', `${apiBase()}/claude-accounts`).then(setList).catch(setError); }, []);
  return (
    <Section title={p.title}>
      {error ? <p role="alert" className="ms-platform-error">{errorText(error)}</p> : list === null ? <Spinner size={16} /> : list.length === 0 ? (
        <p className="ms-platform-note">{p.workspaceEmpty}</p>
      ) : (
        <ol className="ms-pf-list">
          {list.map((a) => <li key={a.id}><strong>{a.label}</strong> <ClaudeStatus status={a.status} limitedUntil={a.limitedUntil} /></li>)}
        </ol>
      )}
      <p className="ms-platform-note">{p.readOnly}</p>
    </Section>
  );
}

/** `/w/<id>/#/settings/audit`: the workspace's audit log. */
export function WorkspaceAuditScreen() {
  return useCanManage() ? <WorkspaceAudit /> : <Denied />;
}

function WorkspaceAudit() {
  const p = useT().web.platform;
  const { members } = useMembers();
  return (
    <Page title={p.audit.title}>
      <AuditTable path={`${apiBase()}/audit`} people={(members ?? []).map((m) => ({ id: m.userId, label: m.name }))} />
    </Page>
  );
}
