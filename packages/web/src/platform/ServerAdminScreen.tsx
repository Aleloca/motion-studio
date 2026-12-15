import { QUEUE_LIMIT_MAX } from '@motion-studio/shared';
import type {
  AgentServerStatus, ClaudeAccountKind, ClaudeAccountView, QueueLimits, ServerSettings, StorageStatus, UserView, WhisperAdminView, WorkspaceClaudeAccount, WorkspaceView,
} from '@motion-studio/shared';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatNumber, useLocale, useT } from '../i18n.tsx';
import { go } from '../shell/ShellContext.tsx';
import { formatBytes } from '../screens/assets/model.ts';
import { Button, Input, Pill, ProgressBar, Select, Spinner, Toggle, type SelectOption } from '../ui/index.ts';
import { AuditTable } from './AuditTable.tsx';
import { ClaudeStatus, Denied, InviteForm, Page, Section, useConfirm, useErrorText, useRoleOptions, WithCode } from './common.tsx';
import type { AdminSection } from '../routes.ts';
import { call, nav, PlatformError, usePathname, useSession, workspaceIdOfPath } from './session.ts';

/** Reloads a list from `url`; `null` until the first answer. */
function useList<T>(url: string) {
  const [list, setList] = useState<T[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const reload = useCallback(() => { call<T[]>('GET', url).then((l) => { setList(l); }).catch(setError); }, [url]);
  useEffect(reload, [reload]);
  return { list, error, reload, setError };
}

/** Outside a workspace (`/admin`) a section is `#/<section>` (the audit log `#/audit`); inside one, `#/admin/<section>`. */
export function useAdminHref(): (s: AdminSection | 'audit') => string {
  const standalone = workspaceIdOfPath(usePathname()) === null;
  return (s) => (standalone ? `#/${s}` : `#/admin/${s}`);
}

/** `/admin` or `#/admin` (server admins): users, workspaces and server settings. */
export function ServerAdminScreen({ section: _section }: { section?: AdminSection } = {}) {
  return useSession().me?.user.isAdmin ? <ServerAdmin /> : <Denied />;
}

function ServerAdmin() {
  const p = useT().web.platform;
  const adminHref = useAdminHref();
  return (
    <Page title={p.admin.title}>
      <UsersSection />
      <WorkspacesSection />
      <ClaudeAccountsSection />
      <SettingsSection />
      <QueueLimitsSection />
      <AgentsSection />
      <StorageSection />
      <WhisperSection />
      <p><a href={adminHref('audit')}>{p.admin.auditLink}</a></p>
    </Page>
  );
}

function UsersSection() {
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

function WorkspacesSection() {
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

/**
 * The server's Claude accounts (the only place they are created or changed): add with a token verified by the server,
 * rename, replace the token, delete (confirmed), and each workspace's accounts in their order of use. A token typed here is
 * sent once and the field is emptied; the server never sends it back.
 */
function ClaudeAccountsSection() {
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

function SettingsSection() {
  const p = useT().web.platform;
  const errorText = useErrorText();
  const [settings, setSettings] = useState<ServerSettings | null>(null);
  const [days, setDays] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    call<ServerSettings>('GET', '/api/admin/settings').then((s) => { setSettings(s); setDays(String(s.auditRetentionDays)); }).catch((err) => setError(errorText(err)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const save = async (next: ServerSettings) => {
    try { setSettings(await call<ServerSettings>('PUT', '/api/admin/settings', next)); setError(null); }
    catch (err) { setError(errorText(err)); }
  };
  const saveDays = (e: FormEvent) => {
    e.preventDefault();
    const n = Number(days);
    if (!settings) return;
    if (!Number.isInteger(n) || n < 30 || n > 36500) { setError(p.admin.retentionInvalid); return; }
    void save({ ...settings, auditRetentionDays: n });
  };
  return (
    <Section title={p.admin.settings}>
      {settings === null ? (error ? null : <Spinner size={16} />) : (
        <>
          <div className="ms-pf-check">
            <Toggle on={settings.requireTotp} label={p.admin.requireTotp} onChange={(on) => void save({ ...settings, requireTotp: on })} />
            <span>{p.admin.requireTotp}</span>
          </div>
          <form className="ms-pf-form" onSubmit={saveDays}>
            <label>{p.admin.retention}<Input inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} /></label>
            <Button type="submit" variant="ink">{p.admin.saveRetention}</Button>
          </form>
        </>
      )}
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
    </Section>
  );
}

/** A limit typed in a field: a whole number from 1 to the maximum, else null. */
const limitOf = (text: string): number | null => {
  const n = Number(text.trim());
  return text.trim() !== '' && Number.isInteger(n) && n >= 1 && n <= QUEUE_LIMIT_MAX ? n : null;
};

/** Server phase 4, Task 7 (spec §17): how many agent runs and renders the server, and each workspace by default, run at once. */
function QueueLimitsSection() {
  const q = useT().web.platform.admin.queue;
  const errorText = useErrorText();
  const [fields, setFields] = useState<Record<string, string> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const show = (l: QueueLimits) => setFields({
    serverAgent: String(l.server.agent), serverRender: String(l.server.render),
    defaultAgent: String(l.workspaceDefault.agent), defaultRender: String(l.workspaceDefault.render),
  });
  useEffect(() => {
    call<QueueLimits>('GET', '/api/admin/queue-limits').then(show).catch((err) => setError(errorText(err)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!fields) return;
    const [sa, sr, da, dr] = [fields.serverAgent, fields.serverRender, fields.defaultAgent, fields.defaultRender].map((v) => limitOf(v ?? ''));
    if (sa == null || sr == null || da == null || dr == null || da > sa || dr > sr) { setError(q.invalid({ max: QUEUE_LIMIT_MAX })); setSaved(false); return; }
    try {
      show(await call<QueueLimits>('PUT', '/api/admin/queue-limits', { server: { agent: sa, render: sr }, workspaceDefault: { agent: da, render: dr } }));
      setError(null); setSaved(true);
    } catch (err) { setError(errorText(err)); setSaved(false); }
  };
  const field = (key: string, label: string) => (
    <label>{label}<Input inputMode="numeric" value={fields?.[key] ?? ''} onChange={(e) => { setFields({ ...fields, [key]: e.target.value }); setSaved(false); }} /></label>
  );
  return (
    <Section title={q.title}>
      <p className="ms-platform-note">{q.intro}</p>
      {fields === null ? (error ? null : <Spinner size={16} />) : (
        <form className="ms-pf-form" onSubmit={(e) => void save(e)}>
          <fieldset><legend>{q.server}</legend>{field('serverAgent', q.agent)}{field('serverRender', q.render)}</fieldset>
          <fieldset><legend>{q.workspaceDefault}</legend>{field('defaultAgent', q.agent)}{field('defaultRender', q.render)}</fieldset>
          <Button type="submit" variant="ink">{q.save}</Button>
        </form>
      )}
      {saved ? <p className="ms-platform-note" role="status">{q.saved}</p> : null}
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
    </Section>
  );
}

/** Pending changes older than this get the amber notice. */
const STALE_AFTER_MS = 10 * 60_000;

/** Server phase 4, Task 6: the installed Claude Code and whether agent runs can be isolated (no run starts without it). */
function AgentsSection() {
  const p = useT().web.platform.admin.agents;
  const errorText = useErrorText();
  const [status, setStatus] = useState<AgentServerStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    call<AgentServerStatus>('GET', '/api/admin/agents').then((s) => { setStatus(s); setLoadError(null); }).catch((err) => setLoadError(errorText(err)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <Section title={p.title}>
      {status === null ? (loadError ? null : <Spinner size={16} />) : (
        <>
          <p>{status.claudeVersion ? p.claudeVersion({ version: status.claudeVersion }) : p.noClaude}</p>
          {status.isolation.available
            ? <p role="status">{p.isolationOn}</p>
            : <p role="alert" className="ms-pf-notice ms-pf-notice-red">{p.isolationOff({ reason: status.isolation.reason })}</p>}
        </>
      )}
      {loadError ? <p role="alert" className="ms-platform-error">{loadError}</p> : null}
    </Section>
  );
}

/** The bucket mirror and the database backups: is everything reaching the bucket, and what fails. */
function StorageSection() {
  const p = useT().web.platform.admin.storage;
  const locale = useLocale();
  const errorText = useErrorText();
  const [status, setStatus] = useState<StorageStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const load = useCallback(() => call<StorageStatus>('GET', '/api/admin/storage').then((s) => { setStatus(s); setLoadError(null); }).catch((err) => setLoadError(errorText(err))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []);
  useEffect(() => {
    void load();
    const timer = setInterval(() => { void load(); }, 30_000);
    return () => clearInterval(timer);
  }, [load]);
  const backup = async () => {
    setBusy(true); setDone(false); setBackupError(null);
    try { await call('POST', '/api/admin/storage/backup'); setDone(true); }
    catch (err) { setBackupError(errorText(err, { 'storage-held': p.held, 'storage-off': p.off })); }
    finally { setBusy(false); }
    await load();
  };
  const time = (at: number) => new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' }).format(at);
  const codeText = (code: string) => (p.codes as Record<string, string>)[code] ?? p.unknownCode;
  const stale = status !== null && status.oldestUnsyncedAt !== null && Date.now() - status.oldestUnsyncedAt > STALE_AFTER_MS;
  return (
    <Section title={p.title}>
      {status === null ? (loadError ? null : <Spinner size={16} />) : !status.configured ? (
        <p role="alert" className="ms-pf-notice ms-pf-notice-red">{p.off}</p>
      ) : (
        <>
          {status.held ? <p role="alert" className="ms-pf-notice ms-pf-notice-red">{p.held}</p> : null}
          {stale ? <p role="status" className="ms-pf-notice ms-pf-notice-amber">{p.stale({ time: time(status.oldestUnsyncedAt!) })}</p> : null}
          <p>{p.endpoint({ value: status.endpoint ?? '' })}<br />{p.bucket({ value: status.bucket ?? '' })}</p>
          <p>{p.counts({ synced: status.synced, pending: status.pending, failing: status.failing })}</p>
          <p>{status.lastSyncAt === null ? p.neverSynced : p.lastSync({ time: time(status.lastSyncAt) })}</p>
          {status.lastError ? <p className="ms-pf-detail">{p.lastError({ text: status.lastError })}</p> : null}
          {status.failingUnits.length > 0 ? (
            <>
              <h3>{p.failingTitle}</h3>
              <ul className="ms-pf-list ms-pf-storage-units">
                {status.failingUnits.map((f) => (
                  <li key={f.unit}>
                    <span><strong>{f.unit}</strong>: {codeText(f.code)}</span>
                    <span className="ms-pf-detail">{p.technical({ text: f.message })}</span>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          <p>{status.lastBackup ? p.lastBackup({ time: time(status.lastBackup.at), size: formatBytes(status.lastBackup.size, (n) => formatNumber(locale, n)) }) : p.noBackup}</p>
          {status.backupError ? <p className="ms-pf-detail">{p.backupError({ text: status.backupError })}</p> : null}
          <div className="ms-pf-actions">
            <Button disabled={busy || status.held} onClick={() => void backup()}>{busy ? p.backingUp : p.backupNow}</Button>
          </div>
          {done ? <p role="status">{p.backupDone}</p> : null}
        </>
      )}
      {loadError ?? backupError ? <p role="alert" className="ms-platform-error">{loadError ?? backupError}</p> : null}
    </Section>
  );
}

/** Whisper on the server: the program found on its PATH and the models shared by every workspace (install runs in the background). */
function WhisperSection() {
  const p = useT().web.platform.admin.whisper;
  const locale = useLocale();
  const errorText = useErrorText();
  const confirm = useConfirm();
  const [view, setView] = useState<WhisperAdminView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const running = view?.install?.state === 'running';
  useEffect(() => {
    call<WhisperAdminView>('GET', '/api/admin/whisper').then(setView).catch((err) => setError(errorText(err)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // While an install runs, its progress is read again every couple of seconds.
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(() => { call<WhisperAdminView>('GET', '/api/admin/whisper').then(setView).catch(() => {}); }, 2000);
    return () => clearInterval(timer);
  }, [running]);
  const act = async (method: 'POST' | 'DELETE', id: string) => {
    try { setView(await call<WhisperAdminView>(method, `/api/admin/whisper/models/${id}`)); setError(null); }
    catch (err) { setError(errorText(err)); }
  };
  const size = (bytes: number) => formatBytes(bytes, (n) => formatNumber(locale, n));
  return (
    <Section title={p.title}>
      {view === null ? (error ? null : <Spinner size={16} />) : (
        <>
          <p>{view.program ? p.program({ path: view.program.path, version: view.program.version ?? '' }) : p.noProgram}</p>
          <ul className="ms-pf-list">
            {view.models.map((m) => {
              const name = p.modelNames[m.id];
              const install = view.install?.model === m.id ? view.install : null;
              return (
                <li key={m.id}>
                  <span>{name} ({size(m.sizeBytes)})</span>
                  <Pill>{m.installed ? p.installed : p.notInstalled}</Pill>
                  {install?.state === 'running' ? (
                    <span role="status">{p.installing({ name, done: size(install.bytes), total: size(install.total) })}<ProgressBar value={install.total ? (install.bytes / install.total) * 100 : 0} /></span>
                  ) : m.installed ? (
                    <Button variant="danger" aria-label={p.remove({ name })} onClick={() => confirm.ask(p.removeConfirm({ name }), () => { void act('DELETE', m.id); })}>{p.remove({ name })}</Button>
                  ) : (
                    <Button aria-label={p.install({ name })} onClick={() => { void act('POST', m.id); }}>{p.install({ name })}</Button>
                  )}
                  {install?.state === 'failed' && !m.installed ? <span role="alert" className="ms-platform-error">{p.installFailed({ name })}</span> : null}
                </li>
              );
            })}
          </ul>
        </>
      )}
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
      {confirm.node}
    </Section>
  );
}

/** `/admin#/audit` or `#/admin/audit`: the server-wide audit log, filterable by workspace too. */
export function ServerAuditScreen() {
  return useSession().me?.user.isAdmin ? <ServerAudit /> : <Denied />;
}

function ServerAudit() {
  const p = useT().web.platform;
  const users = useList<UserView>('/api/admin/users');
  const workspaces = useList<WorkspaceView>('/api/admin/workspaces');
  const adminHref = useAdminHref();
  const back = adminHref('users');
  return (
    <Page title={p.audit.title}>
      <p><a href={back} onClick={(e) => { e.preventDefault(); go(back); }}>{p.admin.title}</a></p>
      <AuditTable path="/api/admin/audit" people={(users.list ?? []).map((u) => ({ id: u.id, label: u.name }))} workspaces={(workspaces.list ?? []).map((w) => ({ id: w.id, label: w.name }))} />
    </Page>
  );
}
