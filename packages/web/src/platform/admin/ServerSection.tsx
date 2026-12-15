import type { WhisperAdminView } from '@motion-studio/shared';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { formatNumber, useLocale, useT } from '../../i18n.tsx';
import { formatBytes } from '../../screens/assets/model.ts';
import { Head, Row } from '../../screens/common.tsx';
import { Button, Card, Pill, ProgressBar, Spinner } from '../../ui/index.ts';
import { useConfirm, useErrorText } from '../common.tsx';
import { call } from '../session.ts';
import { useServerStatus } from './serverStatus.tsx';

/**
 * «Stato del server»: Agenti and Archivio e backup in the main column, Trascrizione beside them (one column below
 * 1180 px, as every `.ms-set-cols`). The agents' and storage's status are the ones the nav's dot reads.
 */
export function ServerSection() {
  const a = useT().web.platform.admin;
  const { reloadAgents, reloadStorage } = useServerStatus();
  // Opening the section reads the status again; the storage is read again every 30 s while it is open.
  useEffect(() => {
    void reloadAgents();
    void reloadStorage();
    const timer = setInterval(() => { void reloadStorage(); }, 30_000);
    return () => clearInterval(timer);
  }, [reloadAgents, reloadStorage]);
  return (
    <>
      <Head title={a.nav.server} sub={a.subs.server} />
      <div className="ms-set-cols">
        <div className="ms-set-col">
          <AgentsCard />
          <StorageCard />
        </div>
        <div className="ms-set-col">
          <WhisperCard />
        </div>
      </div>
    </>
  );
}

/** A card named by its head (a region, so its content is found by its title). */
function StatusCard({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <Card className="ms-set-card" data-enter role="region" aria-labelledby={id}>
      <div className="ms-set-cardhead"><b id={id}>{title}</b></div>
      {children}
    </Card>
  );
}

/** Pending changes older than this get the amber notice. */
const STALE_AFTER_MS = 10 * 60_000;

/** Server phase 4, Task 6: the installed Claude Code and whether agent runs can be isolated (no run starts without it). */
function AgentsCard() {
  const p = useT().web.platform.admin.agents;
  const errorText = useErrorText();
  const { agents } = useServerStatus();
  const status = agents.value;
  return (
    <StatusCard title={p.title}>
      {status === null ? (agents.error ? null : <div className="ms-set-pad"><Spinner size={16} /></div>) : (
        <>
          <Row title={p.claudeRow} sub={status.claudeVersion ?? p.noClaude} />
          <Row title={p.isolationRow} sub={status.isolation.available ? <span role="status">{p.isolationOn}</span> : undefined}>
            <Pill tone={status.isolation.available ? 'ok' : 'warn'} dot>{status.isolation.available ? p.isolationActive : p.isolationUnavailable}</Pill>
          </Row>
          {status.isolation.available ? null : (
            <div className="ms-set-pad"><p role="alert" className="ms-pf-notice ms-pf-notice-red">{p.isolationOff({ reason: status.isolation.reason })}</p></div>
          )}
        </>
      )}
      {agents.error ? <div className="ms-set-pad"><p role="alert" className="ms-platform-error">{errorText(agents.error)}</p></div> : null}
    </StatusCard>
  );
}

/** The bucket mirror and the database backups: is everything reaching the bucket, and what fails. */
function StorageCard() {
  const p = useT().web.platform.admin.storage;
  const locale = useLocale();
  const errorText = useErrorText();
  const { storage, reloadStorage } = useServerStatus();
  const status = storage.value;
  const [backupError, setBackupError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const failingId = useId();
  const backup = async () => {
    setBusy(true); setDone(false); setBackupError(null);
    try { await call('POST', '/api/admin/storage/backup'); setDone(true); }
    catch (err) { setBackupError(errorText(err, { 'storage-held': p.held, 'storage-off': p.off })); }
    finally { setBusy(false); }
    await reloadStorage(true);
  };
  const time = (at: number) => new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' }).format(at);
  const codeText = (code: string) => (p.codes as Record<string, string>)[code] ?? p.unknownCode;
  const stale = status !== null && status.oldestUnsyncedAt !== null && Date.now() - status.oldestUnsyncedAt > STALE_AFTER_MS;
  const failure = storage.error ? errorText(storage.error) : backupError;
  return (
    <StatusCard title={p.title}>
      {status === null ? (storage.error ? null : <div className="ms-set-pad"><Spinner size={16} /></div>) : !status.configured ? (
        <div className="ms-set-pad"><p role="alert" className="ms-pf-notice ms-pf-notice-red">{p.off}</p></div>
      ) : (
        <>
          {status.held || stale ? (
            <div className="ms-set-pad ms-set-stack">
              {status.held ? <p role="alert" className="ms-pf-notice ms-pf-notice-red">{p.held}</p> : null}
              {stale ? <p role="status" className="ms-pf-notice ms-pf-notice-amber">{p.stale({ time: time(status.oldestUnsyncedAt!) })}</p> : null}
            </div>
          ) : null}
          <Row title={p.endpoint} sub={status.endpoint ?? ''} />
          <Row title={p.bucket} sub={status.bucket ?? ''} />
          <Row title={p.units} sub={p.counts({ synced: status.synced, pending: status.pending, failing: status.failing })} />
          <Row
            title={p.lastSync}
            sub={(
              <>
                {status.lastSyncAt === null ? p.never : time(status.lastSyncAt)}
                {status.lastError ? <span className="ms-set-status ms-pf-detail">{p.lastError({ text: status.lastError })}</span> : null}
              </>
            )}
          />
          <Row
            title={p.lastBackup}
            sub={(
              <>
                {status.lastBackup ? p.backupWhen({ time: time(status.lastBackup.at), size: formatBytes(status.lastBackup.size, (n) => formatNumber(locale, n)) }) : p.noBackup}
                {status.backupError ? <span className="ms-set-status ms-pf-detail">{p.backupError({ text: status.backupError })}</span> : null}
              </>
            )}
          >
            <Button size="sm" disabled={busy || status.held} onClick={() => void backup()}>{busy ? p.backingUp : p.backupNow}</Button>
          </Row>
          {status.failingUnits.length > 0 ? (
            <div className="ms-set-pad ms-set-stack">
              <b id={failingId}>{p.failingTitle}</b>
              <ul className="ms-pf-list ms-pf-storage-units" aria-labelledby={failingId}>
                {status.failingUnits.map((f) => (
                  <li key={f.unit}>
                    <span><strong>{f.unit}</strong>: {codeText(f.code)}</span>
                    <span className="ms-pf-detail">{p.technical({ text: f.message })}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      )}
      {failure || done ? (
        <div className="ms-set-pad">
          {failure ? <p role="alert" className="ms-platform-error">{failure}</p> : <p role="status" className="ms-set-saved">{p.backupDone}</p>}
        </div>
      ) : null}
    </StatusCard>
  );
}

/** Whisper on the server: the program found on its PATH and the models shared by every workspace (install runs in the background). */
function WhisperCard() {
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
    <StatusCard title={p.title}>
      {view === null ? (error ? null : <div className="ms-set-pad"><Spinner size={16} /></div>) : (
        <>
          <Row title={p.programRow} sub={view.program ? p.program({ path: view.program.path, version: view.program.version ?? '' }) : p.noProgram} />
          {view.models.map((m) => {
            const name = p.modelNames[m.id];
            const install = view.install?.model === m.id ? view.install : null;
            return (
              <Row
                key={m.id}
                title={name}
                sub={(
                  <>
                    <span className="ms-admin-sub">
                      <span>{size(m.sizeBytes)}</span>
                      <Pill tone={m.installed ? 'ok' : 'neutral'}>{m.installed ? p.installed : p.notInstalled}</Pill>
                    </span>
                    {install?.state === 'running' ? (
                      <div role="status" className="ms-admin-install">
                        <span>{p.installing({ name, done: size(install.bytes), total: size(install.total) })}</span>
                        <ProgressBar value={install.total ? (install.bytes / install.total) * 100 : 0} />
                      </div>
                    ) : null}
                    {install?.state === 'failed' && !m.installed ? <span role="alert" className="ms-set-status ms-platform-error">{p.installFailed({ name })}</span> : null}
                  </>
                )}
              >
                {install?.state === 'running' ? null : m.installed ? (
                  <Button size="sm" variant="danger" aria-label={p.remove({ name })} onClick={() => confirm.ask(p.removeConfirm({ name }), () => { void act('DELETE', m.id); })}>{p.removeShort}</Button>
                ) : (
                  <Button size="sm" aria-label={p.install({ name })} onClick={() => { void act('POST', m.id); }}>{p.installShort}</Button>
                )}
              </Row>
            );
          })}
        </>
      )}
      {error ? <div className="ms-set-pad"><p role="alert" className="ms-platform-error">{error}</p></div> : null}
      {confirm.node}
    </StatusCard>
  );
}
