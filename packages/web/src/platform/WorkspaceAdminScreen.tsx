import { QUEUE_LIMIT_MAX } from '@motion-studio/shared';
import type { MemberView, WorkspaceClaudeAccount, WorkspaceQueueLimitsView, WorkspaceRole } from '@motion-studio/shared';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useT } from '../i18n.tsx';
import { Button, Input, Select, Spinner } from '../ui/index.ts';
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
      <QueueLimitsSection />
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

/**
 * Server phase 4, Task 7 (spec §17): the workspace's own queue limits, only at or below the server's; an empty field uses
 * the server's default for workspaces.
 */
function QueueLimitsSection() {
  const q = useT().web.platform.admin.queue;
  const errorText = useErrorText();
  const [view, setView] = useState<WorkspaceQueueLimitsView | null>(null);
  const [fields, setFields] = useState({ agent: '', render: '' });
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const show = (v: WorkspaceQueueLimitsView) => { setView(v); setFields({ agent: v.agent === null ? '' : String(v.agent), render: v.render === null ? '' : String(v.render) }); };
  useEffect(() => {
    call<WorkspaceQueueLimitsView>('GET', `${apiBase()}/queue-limits`)
      .then((v) => { if (v && typeof v === 'object' && 'server' in v) show(v); })
      .catch((err) => setError(errorText(err)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!view) return error ? <Section title={q.title}><p role="alert" className="ms-platform-error">{error}</p></Section> : null;
  const parse = (text: string, max: number): number | null | undefined => {
    if (text.trim() === '') return null;
    const n = Number(text.trim());
    return Number.isInteger(n) && n >= 1 && n <= Math.min(max, QUEUE_LIMIT_MAX) ? n : undefined;
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const agent = parse(fields.agent, view.server.agent);
    const render = parse(fields.render, view.server.render);
    if (agent === undefined || render === undefined) { setError(q.invalid({ max: QUEUE_LIMIT_MAX })); setSaved(false); return; }
    try { show(await call<WorkspaceQueueLimitsView>('PUT', `${apiBase()}/queue-limits`, { agent, render })); setError(null); setSaved(true); }
    catch (err) { setError(errorText(err)); setSaved(false); }
  };
  const field = (key: 'agent' | 'render', label: string) => (
    <label>{label}<Input inputMode="numeric" placeholder={q.defaultValue({ value: Math.min(view.workspaceDefault[key], view.server[key]) })} value={fields[key]} onChange={(e) => { setFields({ ...fields, [key]: e.target.value }); setSaved(false); }} /></label>
  );
  return (
    <Section title={q.title}>
      <p className="ms-platform-note">{q.workspaceIntro({ agent: view.server.agent, render: view.server.render })}</p>
      <form className="ms-pf-form" onSubmit={(e) => void save(e)}>
        {field('agent', q.agent)}{field('render', q.render)}
        <Button type="submit" variant="ink">{q.save}</Button>
      </form>
      {saved ? <p className="ms-platform-note" role="status">{q.saved}</p> : null}
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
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
