// Server phase 6, Task 4: an export is a download. The dialog has no destination any more; once the job is done it lists the
// files with «Scarica lo zip» (several files, a zip) or «Scarica» per file, «Salva in una cartella…» first in the desktop
// shell (its `saveFiles`), and says when the download has expired. The export toast offers «Scarica» (the dialog reopens on
// the result); a version's «Scarica» replaces «Mostra nel Finder».
import { DEFAULT_FORMATS, messages, type ExportDownload, type JobSummary, type VersionEntry } from '@motion-studio/shared';
import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createElement, useSyncExternalStore, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n.tsx';
import { RoleProvider } from '../src/platform/role.tsx';
import type { FormatState } from '../src/screens/versionModel.ts';

const exportJob = (over: Partial<JobSummary> = {}): JobSummary => ({ id: 'e1', key: 'export:/w:acme:c1:abcd0123', kind: 'export', label: 'Export · Summer launch', state: 'running', createdAt: '2026-10-08T10:00:00.000Z', ...over });
class ApiError extends Error { constructor(public status: number, msg: string, public code?: string) { super(msg); } }
const api = {
  fileUrl: (s: string, c: string, rel: string) => `/f/${s}/${c}/${rel}`,
  exportPicksJob: vi.fn(async (_s: string, _c: string, _body: unknown) => ({ job: exportJob({ state: 'queued' }) })),
  cancelJob: vi.fn(async () => ({ cancelled: true })),
  updateSettings: vi.fn(),
  getDownload: vi.fn(async (_s: string, id: string) => ({ id, files: [], expiresAt: Date.now() + 3_600_000, zipBytes: null as number | null })),
};
vi.mock('../src/api.ts', () => ({ api, ApiError, apiBase: () => '/api' }));
const { ExportDialog } = await import('../src/screens/ExportDialog.tsx');
const { VersionTimeline } = await import('../src/screens/FormatVersions.tsx');
const { DownloadListHost, downloadWhole } = await import('../src/screens/DownloadPanel.tsx');
const { useExportNotice } = await import('../src/shell/useAttention.ts');
const { __resetToasts, getToasts } = await import('../src/ui/toast.tsx');

let liveJobs: Record<string, JobSummary> = {};
const listeners = new Set<() => void>();
const setJob = (j: JobSummary) => act(() => { liveJobs = { ...liveJobs, [j.id]: j }; for (const l of listeners) l(); });
const useJobs = () => useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => liveJobs);
function Live(p: Omit<Parameters<typeof ExportDialog>[0], 'jobs'>) { return <ExportDialog {...p} jobs={useJobs()} />; }

const POST = 'instagram-post-1x1';
const out = (format: string, ext: string) => ({ format, file: `${format}.${ext}`, width: 1080, height: 1080, durationSec: null, verified: true, preview: null });
const ver = (n: number, outputs: VersionEntry['outputs']): VersionEntry =>
  ({ n, commit: 'c', sessionId: 's', status: 'complete', createdAt: '2026-10-08T10:00:00.000Z', request: '', outputs, problems: [], tools: [], renderCommand: null, basedOn: null });
const states: Record<string, FormatState> = {
  [POST]: { id: POST, history: [1], star: { version: 1, manual: false, newer: null, follows: null }, defaultVersion: 1, exportVersion: 1, starFileMissing: false, linkable: [], follows: null },
};
const DL = 'a1b2c3d4e5f60718';
const download = (files: string[], zipBytes: number | null): ExportDownload => ({ id: DL, files, zipBytes, expiresAt: Date.now() + 86_400_000 });

const open = () => render(
  <I18nProvider locale="it">
    <Live open onClose={() => {}} slug="acme" creative="c1" title="Summer launch" snapshot={{ versions: [ver(1, [out(POST, 'png')])], states }} presets={DEFAULT_FORMATS} pattern="{title}-{format}" />
  </I18nProvider>,
);
/** Runs the export and ends its job with `dl`. */
async function exportAndFinish(dl: ExportDownload) {
  const dialog = screen.getByRole('dialog');
  await userEvent.click(within(dialog).getByRole('button', { name: /^Esporta 1 file$/ }));
  await waitFor(() => expect(api.exportPicksJob).toHaveBeenCalled());
  setJob(exportJob({ state: 'succeeded', export: { stage: 'done', pct: 100, files: dl.files, download: dl } }));
  return dialog;
}

let clicked: Array<{ href: string; download: string }> = [];
beforeEach(() => {
  liveJobs = {};
  clicked = [];
  api.exportPicksJob.mockClear();
  api.getDownload.mockClear();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { clicked.push({ href: this.getAttribute('href') ?? '', download: this.getAttribute('download') ?? '' }); });
});
afterEach(() => {
  vi.restoreAllMocks();
  __resetToasts();
  delete (window as unknown as { motionStudio?: unknown }).motionStudio;
});

describe('export downloads in the dialog', () => {
  it('the dialog has no destination field and, after the job, offers the zip for several files and Scarica for one', async () => {
    open();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByLabelText('Cartella di destinazione')).toBeNull();
    expect(within(dialog).queryByText('Salva in')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Scegli…' })).toBeNull();
    await exportAndFinish(download(['summer-launch-a.png', 'summer-launch-b.png'], 2048));
    expect(api.exportPicksJob.mock.calls[0]![2]).not.toHaveProperty('destination');
    const zip = await within(dialog).findByRole('button', { name: /^Scarica lo zip \(2(,0)? KB\)$/ });
    expect(within(dialog).getByText('summer-launch-a.png')).toBeTruthy();
    expect(within(dialog).getByText('summer-launch-b.png')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: /^Scarica summer/ })).toBeNull();
    await userEvent.click(zip);
    expect(clicked).toEqual([{ href: `/api/projects/acme/downloads/${DL}/zip`, download: '' }]);
  });

  it('one file: Scarica on that file, a hidden link with download (never a Blob)', async () => {
    open();
    const dialog = await exportAndFinish(download(['summer launch.png'], 900));
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Scarica summer launch.png' }));
    expect(within(dialog).queryByRole('button', { name: /^Scarica lo zip/ })).toBeNull();
    expect(clicked).toEqual([{ href: `/api/projects/acme/downloads/${DL}/files/${encodeURIComponent('summer launch.png')}`, download: '' }]);
  });

  it('over the zip limit only per-file Scarica', async () => {
    open();
    const dialog = await exportAndFinish(download(['a.mp4', 'b.mp4'], null));
    expect(await within(dialog).findByText('Troppo grande per uno zip: scarica i file uno per uno')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: /^Scarica lo zip/ })).toBeNull();
    expect(within(dialog).getAllByRole('button', { name: /^Scarica [ab]\.mp4$/ })).toHaveLength(2);
  });

  it('with a desktop bridge exposing saveFiles, Salva in una cartella calls it with absolute same-origin urls and the export names', async () => {
    const saveFiles = vi.fn(async (_p: { files: Array<{ url: string; name: string }>; suggestedFolderName: string }) => ({ folder: '/Users/me/Downloads/summer-launch', saved: ['a.mp4', 'pack/b.png'] }));
    const openSavedFolder = vi.fn(async () => {});
    (window as unknown as { motionStudio: unknown }).motionStudio = { isDesktop: true, platform: 'darwin', saveFiles, openSavedFolder };
    open();
    const dialog = await exportAndFinish(download(['a.mp4', 'pack/b.png'], 4096));
    const save = await within(dialog).findByRole('button', { name: 'Salva in una cartella…' });
    // First among the download buttons.
    const buttons = within(dialog).getAllByRole('button').filter((b) => /^(Salva in una cartella…|Scarica)/.test(b.textContent ?? ''));
    expect(buttons[0]).toBe(save);
    await userEvent.click(save);
    const base = `${location.origin}/api/projects/acme/downloads/${DL}/files/`;
    expect(saveFiles).toHaveBeenCalledWith({
      files: [{ url: `${base}a.mp4`, name: 'a.mp4' }, { url: `${base}${encodeURIComponent('pack/b.png')}`, name: 'pack/b.png' }],
      suggestedFolderName: expect.stringMatching(/^summer-launch/),
    });
    expect(await within(dialog).findByText('Salvati 2 file in /Users/me/Downloads/summer-launch')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Apri la cartella' }));
    expect(openSavedFolder).toHaveBeenCalledWith('/Users/me/Downloads/summer-launch');
    expect(clicked).toEqual([]);
  });

  it('a saveFiles refused because the download expired shows the expired message', async () => {
    const saveFiles = vi.fn(async () => { throw new Error("Error invoking remote method 'ms:save-files': download-expired"); });
    (window as unknown as { motionStudio: unknown }).motionStudio = { isDesktop: true, platform: 'darwin', saveFiles };
    open();
    const dialog = await exportAndFinish(download(['a.mp4', 'b.mp4'], 4096));
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Salva in una cartella…' }));
    expect(await within(dialog).findByText('Il download è scaduto: esporta di nuovo')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Salva in una cartella…' })).toBeNull();
  });

  it('download-expired shows the message', async () => {
    api.getDownload.mockImplementationOnce(async () => { throw new ApiError(404, 'gone', 'download-expired'); });
    open();
    const dialog = await exportAndFinish(download(['a.mp4', 'b.mp4'], 4096));
    expect(await within(dialog).findByText('Il download è scaduto: esporta di nuovo')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: /^Scarica/ })).toBeNull();
  });
});

describe('the export toast and a version’s download', () => {
  const wrapper = ({ children }: { children: ReactNode }) => createElement(I18nProvider, { locale: 'it', children });
  it('the export-done toast offers Scarica and no Show in Finder', () => {
    (window as unknown as { motionStudio: unknown }).motionStudio = { isDesktop: true, platform: 'darwin' };
    const job = (state: JobSummary['state'], over: Partial<JobSummary> = {}) => ({ e1: exportJob({ key: 'export:/w:acme:lancio:0a1b2c3d', state, ...over }) });
    const h = renderHook(({ jobs }) => useExportNotice(jobs), { initialProps: { jobs: job('running') }, wrapper });
    h.rerender({ jobs: job('succeeded', { export: { stage: 'done', pct: 100, files: ['a.mp4'], download: download(['a.mp4'], 10) } }) });
    const [toast] = getToasts();
    expect(toast!.text).toBe('Export pronto: 1 file');
    expect(toast!.text).not.toContain('/');
    expect(toast!.action?.label).toBe('Scarica');
    toast!.action!.run();
    expect(location.hash).toBe('#/p/acme/c/lancio');
  });

  it('FormatVersions offers Scarica, not Show in Finder', async () => {
    const versions = [ver(1, []), ver(2, [])];
    const actions = { star: vi.fn(), resetStar: vi.fn(), pending: () => false, link: vi.fn(), unlink: vi.fn(), restart: vi.fn(), download: vi.fn() };
    render(<I18nProvider locale="it"><VersionTimeline slug="acme" creative="c" versions={versions} resumeFrom={null} open onClose={() => {}} anchor={{ current: document.body }} actions={actions} /></I18nProvider>);
    expect(screen.queryByRole('button', { name: /Mostra nel Finder|Mostra nella cartella/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Scarica' }));
    expect(actions.download).toHaveBeenCalledWith(2);
  });

  it('a version\'s download over the zip limit in a browser starts nothing by itself: a dialog lists the files, one Scarica each', async () => {
    render(<I18nProvider locale="it"><DownloadListHost /></I18nProvider>);
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(() => downloadWhole('acme', download(['a.mp4', 'b.mp4'], null), 'c-v2', messages('it').web.exportUi));
    // No automatic download of every file (a browser blocks several at once).
    expect(clicked).toEqual([]);
    const dialog = await screen.findByRole('dialog', { name: 'File da scaricare' });
    expect(within(dialog).getByText('Troppo grande per uno zip: scarica i file uno per uno')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: /^Scarica lo zip/ })).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Scarica b.mp4' }));
    expect(clicked.map((c) => c.href)).toEqual([`/api/projects/acme/downloads/${DL}/files/b.mp4`]);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Fatto' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a version\'s download in a browser: the zip when there is one, the file when there is one; in the desktop shell every file to a folder, even over the zip limit', async () => {
    render(<I18nProvider locale="it"><DownloadListHost /></I18nProvider>);
    const x = messages('it').web.exportUi;
    await act(() => downloadWhole('acme', download(['a.mp4', 'b.mp4'], 4096), 'c-v2', x));
    expect(clicked.map((c) => c.href)).toEqual([`/api/projects/acme/downloads/${DL}/zip`]);
    clicked = [];
    await act(() => downloadWhole('acme', download(['a.mp4'], null), 'c-v2', x));
    expect(clicked.map((c) => c.href)).toEqual([`/api/projects/acme/downloads/${DL}/files/a.mp4`]);
    clicked = [];
    const saveFiles = vi.fn(async (_p: { files: Array<{ url: string; name: string }>; suggestedFolderName: string }) => ({ folder: '/Users/me/Downloads/c-v2', saved: ['a.mp4', 'b.mp4'] }));
    (window as unknown as { motionStudio: unknown }).motionStudio = { isDesktop: true, platform: 'darwin', saveFiles };
    await act(() => downloadWhole('acme', download(['a.mp4', 'b.mp4'], null), 'c-v2', x));
    expect(saveFiles.mock.calls[0]![0].files.map((f) => f.name)).toEqual(['a.mp4', 'b.mp4']);
    expect(clicked).toEqual([]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a viewer has no Scarica on a version (the version export is a member\'s)', () => {
    const actions = { star: vi.fn(), resetStar: vi.fn(), pending: () => false, link: vi.fn(), unlink: vi.fn(), restart: vi.fn(), download: vi.fn() };
    render(<I18nProvider locale="it"><RoleProvider role="viewer"><VersionTimeline slug="acme" creative="c" versions={[ver(1, [])]} resumeFrom={null} open onClose={() => {}} anchor={{ current: document.body }} actions={actions} /></RoleProvider></I18nProvider>);
    expect(screen.getByRole('dialog', { name: 'Versioni' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Scarica' })).toBeNull();
  });
});
