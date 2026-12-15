import type { WorkspaceView } from '@motion-studio/shared';
import { useState, type FormEvent } from 'react';
import { useT } from '../../i18n.tsx';
import { Head } from '../../screens/common.tsx';
import { Button, Input, Spinner } from '../../ui/index.ts';
import { Section, useErrorText } from '../common.tsx';
import { call, nav, useSession } from '../session.ts';
import { useList } from './shared.ts';

/** «Workspace»: the section's head over today's content. */
export function WorkspacesSection() {
  const a = useT().web.platform.admin;
  return <><Head title={a.nav.workspaces} sub={a.subs.workspaces} /><WorkspacesBody /></>;
}

function WorkspacesBody() {
  const p = useT().web.platform;
  const errorText = useErrorText();
  const { list, error, reload, setError } = useList<WorkspaceView>('/api/admin/workspaces');
  const { refresh } = useSession();
  const [created, setCreated] = useState('');
  const [names, setNames] = useState<Record<string, string>>({});
  const act = async (run: () => Promise<unknown>) => {
    try { await run(); setError(null); } catch (err) { setError(err); }
    reload();
  };
  const create = async (e: FormEvent) => {
    e.preventDefault();
    await act(() => call('POST', '/api/admin/workspaces', { name: created.trim() }));
    setCreated('');
    // The account's workspaces (switcher, `/`) include the new one.
    refresh();
  };
  return (
    <Section title={p.admin.workspaces}>
      {error ? <p role="alert" className="ms-platform-error">{errorText(error)}</p> : null}
      {list === null ? (error ? null : <Spinner size={16} />) : (
        <ul className="ms-pf-list">
          {list.map((w) => {
            const name = names[w.id] ?? w.name;
            return (
              <li key={w.id}>
                <Input aria-label={p.admin.workspaceName({ name: w.name })} value={name} onChange={(e) => setNames((n) => ({ ...n, [w.id]: e.target.value }))} />
                <Button disabled={!name.trim() || name.trim() === w.name} onClick={() => void act(() => call('PUT', `/api/admin/workspaces/${encodeURIComponent(w.id)}`, { name: name.trim() }))}>{p.admin.rename({ name: w.name })}</Button>
                <Button variant="ghost" onClick={() => nav.assign(`/w/${w.id}/#/settings/members`)}>{p.admin.openMembers({ name: w.name })}</Button>
              </li>
            );
          })}
        </ul>
      )}
      <form className="ms-pf-form" onSubmit={(e) => void create(e)}>
        <label>{p.admin.newWorkspace}<Input required value={created} onChange={(e) => setCreated(e.target.value)} /></label>
        <Button type="submit" variant="ink">{p.admin.createWorkspace}</Button>
      </form>
    </Section>
  );
}
