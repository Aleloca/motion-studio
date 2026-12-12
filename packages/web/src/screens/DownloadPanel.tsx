// Server phase 6: an export's files, staged on the server for 24 h, downloaded from there. Several files with a zip: «Scarica
// lo zip» (its size); otherwise «Scarica» on each file (a hidden `<a download>`: never fetched into a Blob, the files may be
// gigabytes). Over the zip limit the files are offered one by one, and the panel says why (a version's «Scarica» opens this
// list in a dialog then: `downloadWhole`, `DownloadListHost`). In the desktop shell (its
// `saveFiles`) «Salva in una cartella…» comes first: the shell saves every file into a folder the user picks, then «Apri la
// cartella». A download that has expired (24 h, or 404 `download-expired` from the server) says to export again.
import type { ExportDownload } from '@motion-studio/shared';
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { api } from '../api.ts';
import { desktop } from '../desktop.ts';
import { downloadFileUrl, downloadZipUrl, saveFilesRequest, startDownload } from '../download.ts';
import { formatNumber, useLocale, useT } from '../i18n.tsx';
import { Button, Icon, Modal, toast } from '../ui/index.ts';
import { formatBytes } from './assets/model.ts';
import { message } from './common.tsx';

export interface DownloadPanelProps {
  slug: string;
  download: ExportDownload;
  /** The folder the desktop shell proposes (`~/Downloads/<name>`): the export's name, as its zip's. */
  suggestedFolderName: string;
  /** More buttons after the download ones (the dialog's «Fatto»). */
  children?: ReactNode;
}

/** A refusal of an expired download: the API's code, or (the desktop shell's `saveFiles`, over IPC) its text. */
const isExpired = (e: unknown) => (e as { code?: unknown } | null)?.code === 'download-expired' || /download-expired/.test(String((e as { message?: unknown } | null)?.message ?? ''));

export function DownloadPanel({ slug, download, suggestedFolderName, children }: DownloadPanelProps) {
  const t = useT();
  const x = t.web.exportUi;
  const locale = useLocale();
  const bridge = desktop();
  const save = bridge?.saveFiles ? bridge : null;
  const [expired, setExpired] = useState(() => download.expiresAt <= Date.now());
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<{ folder: string; count: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // The download may be gone already (the dialog reopened on an old export, a sweep): asked once when shown.
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api.getDownload(slug, download.id)).then(() => {}, (e: unknown) => { if (live && isExpired(e)) setExpired(true); });
    return () => { live = false; };
  }, [slug, download.id]);
  /** Past its 24 h the download is gone: said instead of a link that would fail. */
  const stale = () => {
    if (Date.now() < download.expiresAt) return false;
    setExpired(true);
    return true;
  };
  const zip = download.zipBytes !== null && download.files.length > 1;
  const tooLarge = download.zipBytes === null && download.files.length > 1;
  const one = (name: string) => { if (!stale()) startDownload(downloadFileUrl(slug, download.id, name)); };
  const all = () => { if (!stale()) startDownload(downloadZipUrl(slug, download.id)); };
  const toFolder = async () => {
    if (!save?.saveFiles || stale()) return;
    setError(null);
    setSaving(true);
    try {
      const r = await save.saveFiles(saveFilesRequest(slug, download, suggestedFolderName));
      if (alive.current && r) setSaved({ folder: r.folder, count: r.saved.length });
    } catch (e) {
      if (!alive.current) return;
      if (isExpired(e)) setExpired(true); else setError(x.saveFilesFailed({ detail: message(e) }));
    } finally {
      if (alive.current) setSaving(false);
    }
  };
  const openFolder = (folder: string) => { Promise.resolve().then(() => bridge?.openSavedFolder?.(folder)).catch((e: unknown) => setError(message(e))); };

  if (expired) {
    return (
      <>
        <p role="alert" className="ms-exp-error ms-dl-expired">{x.downloadExpired}</p>
        {children ? <div className="ms-exp-done-actions">{children}</div> : null}
      </>
    );
  }
  return (
    <div className="ms-dl">
      <div className="ms-exp-done-actions">
        {save ? <Button variant="ink" loading={saving} onClick={() => void toFolder()}><Icon name="folder" size={14} />{x.saveToFolder}</Button> : null}
        {zip ? (
          <Button variant={save ? 'outline' : 'ink'} onClick={all}>
            <Icon name="download" size={14} />{x.downloadZip({ size: formatBytes(download.zipBytes!, (n) => formatNumber(locale, n)) })}
          </Button>
        ) : null}
        {children}
      </div>
      {saved ? (
        <p role="status" className="ms-dl-saved">
          <span>{x.savedTo({ count: saved.count, folder: saved.folder })}</span>
          {bridge?.openSavedFolder ? <Button size="sm" variant="ghost" onClick={() => openFolder(saved.folder)}>{x.openFolder}</Button> : null}
        </p>
      ) : null}
      {error ? <p role="alert" className="ms-exp-error">{error}</p> : null}
      {tooLarge ? <p className="ms-exp-note">{x.zipTooLarge}</p> : null}
      <ul className="ms-dl-files" aria-label={x.downloadList}>
        {download.files.map((name) => (
          <li key={name}>
            <span className="ms-dl-name">{name}</span>
            {!zip ? (
              <Button size="sm" variant="outline" aria-label={x.downloadFile({ name })} onClick={() => one(name)}>
                <Icon name="download" size={13} />{x.download}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * A download taken as a whole, where there is no panel to choose from (a version's «Scarica», FormatVersions): in the desktop
 * shell every file into a folder (`saveFiles`, «Salvati N file in …» with «Apri la cartella»); in a browser the zip when there
 * are several files and one, the file when there is one. Several files over the zip limit in a browser: the panel's per-file
 * list in a dialog (`DownloadListHost`), one click per file (a browser blocks several automatic downloads). Its errors are
 * the caller's.
 */
export async function downloadWhole(slug: string, d: ExportDownload, suggestedFolderName: string, x: ReturnType<typeof useT>['web']['exportUi']): Promise<void> {
  const bridge = desktop();
  if (bridge?.saveFiles) {
    const r = await bridge.saveFiles(saveFilesRequest(slug, d, suggestedFolderName));
    if (!r) return;
    const open = bridge.openSavedFolder ? { label: x.openFolder, run: () => { void bridge.openSavedFolder?.(r.folder).catch(() => {}); } } : undefined;
    toast.show(x.savedTo({ count: r.saved.length, folder: r.folder }), { tone: 'ok', ...(open ? { action: open } : {}) });
    return;
  }
  if (d.files.length > 1 && d.zipBytes !== null) { startDownload(downloadZipUrl(slug, d.id)); return; }
  if (d.files.length > 1) { showDownloadList({ slug, download: d, suggestedFolderName }); return; }
  for (const name of d.files) startDownload(downloadFileUrl(slug, d.id, name));
}

interface ListedDownload { slug: string; download: ExportDownload; suggestedFolderName: string }
/** The download `downloadWhole` could not take in one go (a module store: one dialog for the app, `DownloadListHost`). */
let listed: ListedDownload | null = null;
const listedListeners = new Set<() => void>();
const setListed = (next: ListedDownload | null) => { listed = next; for (const l of listedListeners) l(); };
function showDownloadList(d: ListedDownload): void { setListed(d); }

/** The dialog of a download over the zip limit taken from a version's «Scarica»: its files one by one. Mounted once (App). */
export function DownloadListHost() {
  const x = useT().web.exportUi;
  const current = useSyncExternalStore((l) => { listedListeners.add(l); return () => listedListeners.delete(l); }, () => listed);
  const close = () => setListed(null);
  return (
    <Modal open={current !== null} onClose={close} label={x.downloadList}>
      {current ? (
        <DownloadPanel key={current.download.id} slug={current.slug} download={current.download} suggestedFolderName={current.suggestedFolderName}>
          <Button variant="ghost" onClick={close}>{x.finish}</Button>
        </DownloadPanel>
      ) : null}
    </Modal>
  );
}
