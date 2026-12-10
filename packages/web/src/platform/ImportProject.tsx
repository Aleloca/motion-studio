import type { ImportResult } from '@motion-studio/shared';
import { useRef, useState } from 'react';
import { useT } from '../i18n.tsx';
import { Button, Icon } from '../ui/index.ts';
import { apiBase } from './base.ts';

/**
 * "Import a project" (server phase 3): a zip of a project folder made with the local app, uploaded to
 * `POST /api/w/:id/projects/import`. The Projects screen shows it to members and administrators next to "New project";
 * `onImported` refreshes the list. What came in is said in words: the name (a copy when the slug was taken), the linked
 * codebases that were cleared, and whether the bucket already has it.
 */
export function ImportProject({ onImported }: { onImported(result: ImportResult): void }) {
  const p = useT().web.projects;
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<ImportResult | null>(null);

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
      const result = data as ImportResult;
      setDone(result);
      onImported(result);
    } catch (e) {
      setError(p.importFailed({ detail: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  };

  return (
    <>
      <input
        ref={input} type="file" accept=".zip,application/zip" hidden data-testid="import-project-file"
        onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); }}
      />
      <Button variant="outline" loading={busy} title={p.importHint} onClick={() => input.current?.click()}>
        <Icon name="upload" size={13} strokeWidth={1.8} />{busy ? p.importing : p.importProject}
      </Button>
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
