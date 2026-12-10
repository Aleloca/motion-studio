import type { ServerSettings, StorageStatus, UserView, WhisperAdminView, WorkspaceView } from '@motion-studio/shared';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatNumber, useLocale, useT } from '../i18n.tsx';
import { go } from '../shell/ShellContext.tsx';
import { formatBytes } from '../screens/assets/model.ts';
import { Button, Input, Pill, ProgressBar, Select, Spinner, Toggle } from '../ui/index.ts';
import { AuditTable } from './AuditTable.tsx';
import { Denied, InviteForm, Page, Section, useConfirm, useErrorText, useRoleOptions } from './common.tsx';
import { call, nav, usePathname, useSession, workspaceIdOfPath } from './session.ts';

/** Reloads a list from `url`; `null` until the first answer. */
function useList<T>(url: string) {
  const [list, setList] = useState<T[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const reload = useCallback(() => { call<T[]>('GET', url).then((l) => { setList(l); }).catch(setError); }, [url]);
  useEffect(reload, [reload]);
  return { list, error, reload, setError };
}

/** Outside a workspace (`/admin`) the audit log is `#/audit` and the administration `#/`; inside one, `#/admin/audit` and `#/admin`. */
function useAdminLinks(): { admin: string; audit: string } {
  return workspaceIdOfPath(usePathname()) === null ? { admin: '#/', audit: '#/audit' } : { admin: '#/admin', audit: '#/admin/audit' };
}

/** `/admin` or `#/admin` (server admins): users, workspaces and server settings. */
export function ServerAdminScreen() {
  return useSession().me?.user.isAdmin ? <ServerAdmin /> : <Denied />;
}

function ServerAdmin() {
  const p = useT().web.platform;
  const links = useAdminLinks();
  return (
    <Page title={p.admin.title}>
      <UsersSection />
      <WorkspacesSection />
      <SettingsSection />
      <StorageSection />
      <WhisperSection />
      <p><a href={links.audit}>{p.admin.auditLink}</a></p>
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

/** Whisper on the server: the program found on its PATH and the models shared by every workspace (install runs in the background). */
/** Pending changes older than this get the amber notice. */
const STALE_AFTER_MS = 10 * 60_000;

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
  const links = useAdminLinks();
  return (
    <Page title={p.audit.title}>
      <p><a href={links.admin} onClick={(e) => { e.preventDefault(); go(links.admin); }}>{p.admin.title}</a></p>
      <AuditTable path="/api/admin/audit" people={(users.list ?? []).map((u) => ({ id: u.id, label: u.name }))} workspaces={(workspaces.list ?? []).map((w) => ({ id: w.id, label: w.name }))} />
    </Page>
  );
}
