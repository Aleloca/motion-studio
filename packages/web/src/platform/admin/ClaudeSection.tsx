import type { ClaudeAccountKind, ClaudeAccountView, WorkspaceClaudeAccount, WorkspaceView } from '@motion-studio/shared';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useT } from '../../i18n.tsx';
import { Head } from '../../screens/common.tsx';
import { Button, Input, Pill, Select, Spinner, type SelectOption } from '../../ui/index.ts';
import { ClaudeStatus, Section, useConfirm, useErrorText, WithCode } from '../common.tsx';
import { call, PlatformError } from '../session.ts';
import { useList } from './shared.ts';

/** «Account Claude»: the section's head over today's content. */
export function ClaudeSection() {
  const a = useT().web.platform.admin;
  return <><Head title={a.nav.claude} sub={a.subs.claude} /><ClaudeAccountsBody /></>;
}

/**
 * The server's Claude accounts (the only place they are created or changed): add with a token verified by the server,
 * rename, replace the token, delete (confirmed), and each workspace's accounts in their order of use. A token typed here is
 * sent once and the field is emptied; the server never sends it back.
 */
function ClaudeAccountsBody() {
  const p = useT().web.platform.admin.claude;
  const errorText = useErrorText();
  const confirm = useConfirm();
  const accounts = useList<ClaudeAccountView>('/api/admin/claude-accounts');
  const workspaces = useList<WorkspaceView>('/api/admin/workspaces');
  const [assigned, setAssigned] = useState<Record<string, WorkspaceClaudeAccount[]>>({});
  const [label, setLabel] = useState('');
  const [kind, setKind] = useState<ClaudeAccountKind>('oauth-token');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [names, setNames] = useState<Record<string, string>>({});
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const wsList = workspaces.list;
  const loadAssigned = useCallback(() => {
    for (const w of wsList ?? []) {
      call<WorkspaceClaudeAccount[]>('GET', `/api/w/${encodeURIComponent(w.id)}/claude-accounts`)
        .then((l) => setAssigned((a) => ({ ...a, [w.id]: Array.isArray(l) ? l : [] }))).catch(() => {});
    }
  }, [wsList]);
  useEffect(loadAssigned, [loadAssigned]);
  // A refused token comes with the server's reason (in the server's language); anything else is explained here.
  const explain = (err: unknown) => (err instanceof PlatformError && err.code === 'claude-token-invalid' ? err.message : errorText(err));
  const act = async (run: () => Promise<unknown>): Promise<boolean> => {
    setError(null); setSaved(false);
    let ok = false;
    try { await run(); ok = true; setSaved(true); } catch (err) { setError(explain(err)); }
    accounts.reload();
    return ok;
  };
  const add = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const secret = token;
    setToken('');
    if (await act(() => call('POST', '/api/admin/claude-accounts', { label: label.trim(), kind, secret }))) setLabel('');
    setBusy(false);
  };
  const rename = (a: ClaudeAccountView) => void act(async () => {
    await call('PATCH', `/api/admin/claude-accounts/${encodeURIComponent(a.id)}`, { label: (names[a.id] ?? a.label).trim() });
    setNames(({ [a.id]: _gone, ...rest }) => rest);
    loadAssigned();
  });
  const replace = (a: ClaudeAccountView) => {
    const secret = tokens[a.id] ?? '';
    setTokens(({ [a.id]: _gone, ...rest }) => rest);
    void act(() => call('PATCH', `/api/admin/claude-accounts/${encodeURIComponent(a.id)}`, { secret }));
  };
  const remove = (a: ClaudeAccountView) => confirm.ask(p.removeConfirm({ name: a.label }), () => void act(async () => {
    await call('DELETE', `/api/admin/claude-accounts/${encodeURIComponent(a.id)}`);
    loadAssigned();
  }));
  const assign = (w: WorkspaceView, ids: string[]) => void act(async () => {
    const list = await call<WorkspaceClaudeAccount[]>('PUT', `/api/admin/workspaces/${encodeURIComponent(w.id)}/claude-accounts`, { accountIds: ids });
    setAssigned((a) => ({ ...a, [w.id]: list }));
    setPicks((x) => ({ ...x, [w.id]: '' }));
  });
  const kinds: SelectOption<ClaudeAccountKind>[] = [{ value: 'oauth-token', label: p.kinds['oauth-token'] }, { value: 'api-key', label: p.kinds['api-key'] }];
  return (
    <Section title={p.title}>
      {confirm.node}
      <p className="ms-platform-note">{p.intro}</p>
      {accounts.list === null ? (accounts.error ? <p role="alert" className="ms-platform-error">{errorText(accounts.error)}</p> : <Spinner size={16} />)
        : accounts.list.length === 0 ? <p className="ms-platform-note">{p.empty}</p> : (
          <ul className="ms-pf-list">
            {accounts.list.map((a) => {
              const name = names[a.id] ?? a.label;
              return (
                <li key={a.id}>
                  <strong>{a.label}</strong>
                  <Pill>{p.kinds[a.kind]}</Pill>
                  <ClaudeStatus status={a.status} limitedUntil={a.limitedUntil} lastError={a.lastError} />
                  {a.running > 0 ? <span className="ms-platform-note">{p.running({ count: a.running })}</span> : null}
                  <Input aria-label={p.nameOf({ name: a.label })} value={name} onChange={(e) => setNames((n) => ({ ...n, [a.id]: e.target.value }))} />
                  <Button disabled={!name.trim() || name.trim() === a.label} onClick={() => rename(a)}>{p.rename({ name: a.label })}</Button>
                  <Input
                    type="password" autoComplete="new-password" spellCheck={false} aria-label={p.newToken({ name: a.label })}
                    value={tokens[a.id] ?? ''} onChange={(e) => setTokens((x) => ({ ...x, [a.id]: e.target.value }))}
                  />
                  <Button disabled={!(tokens[a.id] ?? '').trim()} onClick={() => replace(a)}>{p.replaceToken({ name: a.label })}</Button>
                  <Button variant="danger" onClick={() => remove(a)}>{p.remove({ name: a.label })}</Button>
                </li>
              );
            })}
          </ul>
        )}
      <form className="ms-pf-form" onSubmit={(e) => void add(e)}>
        <label>{p.name}<Input required value={label} onChange={(e) => setLabel(e.target.value)} /></label>
        <div className="ms-pf-field"><span>{p.kind}</span><Select label={p.kind} value={kind} options={kinds} onChange={(v) => setKind(v)} /></div>
        <label>{p.token}<Input type="password" autoComplete="new-password" spellCheck={false} required value={token} onChange={(e) => setToken(e.target.value)} /></label>
        <p className="ms-platform-note"><WithCode text={p.tokenHint} /></p>
        <Button type="submit" variant="ink" loading={busy}>{busy ? p.checking : p.add}</Button>
      </form>
      {(wsList ?? []).length > 0 && (accounts.list ?? []).length > 0 ? (
        <>
          <h3>{p.assignTitle}</h3>
          <p className="ms-platform-note">{p.assignHint}</p>
          <ul className="ms-pf-list">
            {(wsList ?? []).map((w) => {
              const mine = assigned[w.id] ?? [];
              const ids = mine.map((x) => x.id);
              const free = (accounts.list ?? []).filter((a) => !ids.includes(a.id));
              const pick = picks[w.id] ?? '';
              return (
                <li key={w.id}>
                  <strong>{w.name}</strong>
                  {mine.length === 0 ? <span className="ms-platform-note">{p.noneAssigned}</span> : (
                    <ol>
                      {mine.map((x, i) => (
                        <li key={x.id}>
                          <span>{x.label}</span>
                          {i > 0 ? <Button variant="ghost" onClick={() => assign(w, [...ids.slice(0, i - 1), x.id, ids[i - 1]!, ...ids.slice(i + 1)])}>{p.moveUp({ account: x.label, workspace: w.name })}</Button> : null}
                          <Button variant="ghost" onClick={() => assign(w, ids.filter((id) => id !== x.id))}>{p.unassign({ account: x.label, workspace: w.name })}</Button>
                        </li>
                      ))}
                    </ol>
                  )}
                  {free.length > 0 ? (
                    <>
                      <Select label={p.addTo({ workspace: w.name })} value={pick} options={[{ value: '', label: p.chooseAccount }, ...free.map((a) => ({ value: a.id, label: a.label }))]} onChange={(v) => setPicks((x) => ({ ...x, [w.id]: v }))} />
                      <Button disabled={!pick} onClick={() => assign(w, [...ids, pick])}>{p.assign({ workspace: w.name })}</Button>
                    </>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </>
      ) : null}
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
      {saved && !error ? <p role="status">{p.saved}</p> : null}
    </Section>
  );
}
