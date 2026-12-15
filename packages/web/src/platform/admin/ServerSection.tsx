import type { AgentServerStatus, StorageStatus, WhisperAdminView } from '@motion-studio/shared';
import { useCallback, useEffect, useState } from 'react';
import { formatNumber, useLocale, useT } from '../../i18n.tsx';
import { formatBytes } from '../../screens/assets/model.ts';
import { Head } from '../../screens/common.tsx';
import { Button, Pill, ProgressBar, Spinner } from '../../ui/index.ts';
import { Section, useConfirm, useErrorText } from '../common.tsx';
import { call } from '../session.ts';

/** «Stato del server»: the agents, the storage with its backups and Whisper, stacked. */
export function ServerSection() {
  const a = useT().web.platform.admin;
  return (
    <>
      <Head title={a.nav.server} sub={a.subs.server} />
      <AgentsSection />
      <StorageSection />
      <WhisperSection />
    </>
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
