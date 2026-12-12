import type { ImportResult } from '@motion-studio/shared';
import { useRef, useState } from 'react';
import { desktop } from '../desktop.ts';
import { useT } from '../i18n.tsx';
import { Button, Icon } from '../ui/index.ts';
import { apiBase, workspaceId } from './base.ts';

/**
 * "Import a project" (server phase 3): a zip of a project folder made with the local app, uploaded to
 * `POST /api/w/:id/projects/import`. The Projects screen shows it to members and administrators next to "New project";
 * `onImported` refreshes the list. What came in is said in words: the name (a copy when the slug was taken), the linked
 * codebases that were cleared, and whether the bucket already has it. In the desktop shell (its `importProjectFolder`, server
 * phase 6) «Importa una cartella» comes beside it: the shell zips the folder and uploads it itself; the result reads the same.
 */
export function ImportProject({ onImported }: { onImported(result: ImportResult): void }) {
  const p = useT().web.projects;
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<ImportResult | null>(null);
  const [folderBusy, setFolderBusy] = useState(false);
  const bridge = desktop();
  const ws = workspaceId();
  const fromFolder = bridge?.importProjectFolder && ws ? bridge : null;

  const finished = (result: ImportResult) => {
    setDone(result);
    onImported(result);
  };

  const upload = async (file: File) => {
    setBusy(true); setError(null); setDone(null);
    try {
      const form = new FormData();
      form.append('file', file);
      // No content-type: the browser adds the multipart boundary itself.
      const res = await fetch(`${apiBase()}/projects/import`, { method: 'POST', credentials: 'same-origin', body: form });
      const data = await res.json().catch(() => ({})) as Partial<ImportResult> & { error?: unknown };
      // A proxy's own 413 is not JSON: say it in words.
      if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : res.status === 413 ? p.importTooLarge : `HTTP ${res.status}`);
      finished(data as ImportResult);
    } catch (e) {
      setError(p.importFailed({ detail: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  };

  const importFolder = async () => {
    if (!fromFolder?.importProjectFolder || !ws) return;
    setFolderBusy(true); setError(null); setDone(null);
    try {
      const r = await fromFolder.importProjectFolder({ workspaceId: ws });
      if (!r) return;
      if (!('error' in r)) finished(r);
      else if (r.error === 'not-a-project') setError(p.importFolderNotProject);
      else if (r.error === 'too-large') setError(p.importFolderTooLarge);
      else if (r.error === 'too-many-files') setError(p.importFolderTooManyFiles);
      else setError(p.importFailed({ detail: r.message }));
    } catch (e) {
      setError(p.importFailed({ detail: e instanceof Error ? e.message : String(e) }));
    } finally {
      setFolderBusy(false);
    }
  };

  return (
    <>
      <input
        ref={input} type="file" accept=".zip,application/zip" hidden data-testid="import-project-file"
        onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); }}
      />
      <Button variant="outline" loading={busy} disabled={folderBusy} title={p.importHint} onClick={() => input.current?.click()}>
        <Icon name="upload" size={13} strokeWidth={1.8} />{busy ? p.importing : p.importProject}
      </Button>
      {fromFolder ? (
        <Button variant="outline" loading={folderBusy} disabled={busy} title={p.importFolderHint} onClick={() => void importFolder()}>
          <Icon name="folder" size={13} strokeWidth={1.8} />{folderBusy ? p.importing : p.importFolder}
        </Button>
      ) : null}
      {done ? (
        <p className="ms-pimport-note" role="status">
          {done.renamed ? p.importedAs({ name: done.name }) : p.imported({ name: done.name })}
          {done.droppedCodebases > 0 ? ` ${p.importDropped({ n: done.droppedCodebases })}` : ''}
          {done.stored ? '' : ` ${p.importNotStored}`}
        </p>
      ) : null}
      {error ? <p className="ms-pimport-note ms-pimport-error" role="alert">{error}</p> : null}
    </>
  );
}
