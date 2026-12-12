import type { ExportDownload } from '@motion-studio/shared';
import { apiBase } from './platform/base.ts';

/** How long a saved Blob's object URL lives: the browser has started the download well before. */
const REVOKE_MS = 60_000;

/** Saves `blob` as the file `name` (the API's routes need the UI token: their files are fetched, then handed over as a Blob). */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_MS);
}

/**
 * Server phase 6: an export's download (`GET …/projects/:slug/downloads/:id`). A file's name is a relative POSIX path (a store
 * pack's subfolders), sent URL-encoded as one path segment.
 */
const downloadBase = (slug: string, id: string) => `${apiBase()}/projects/${encodeURIComponent(slug)}/downloads/${encodeURIComponent(id)}`;
export const downloadFileUrl = (slug: string, id: string, name: string): string => `${downloadBase(slug, id)}/files/${encodeURIComponent(name)}`;
export const downloadZipUrl = (slug: string, id: string): string => `${downloadBase(slug, id)}/zip`;

/**
 * Starts the browser's download of `href` (a same-origin API route that answers an attachment) with a hidden `<a download>`:
 * never fetched into a Blob, the files may be gigabytes.
 */
export function startDownload(href: string): void {
  const a = document.createElement('a');
  a.href = href;
  a.setAttribute('download', '');
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** The desktop shell's `saveFiles` argument for a download: every file by its absolute same-origin URL and its name. */
export function saveFilesRequest(slug: string, d: ExportDownload, suggestedFolderName: string): { files: { url: string; name: string }[]; suggestedFolderName: string } {
  return { files: d.files.map((name) => ({ url: `${location.origin}${downloadFileUrl(slug, d.id, name)}`, name })), suggestedFolderName };
}
