// One-shot navigation intents between the shell and a screen (the prototype's `focusNew`): set before navigating,
// consumed by the screen that owns the target once it is on the page.
import { useEffect, useRef } from 'react';

let newProject = false;
const listeners = new Set<() => void>();

/** "New project" from the project switcher: the Projects page focuses and flashes its name field. */
export function requestNewProject(): void {
  newProject = true;
  for (const l of listeners) l();
}

/** Runs `onIntent` once per request, now if one is pending or when it arrives while mounted. */
export function useNewProjectIntent(onIntent: () => void): void {
  const cb = useRef(onIntent);
  cb.current = onIntent;
  useEffect(() => {
    const take = () => {
      if (!newProject) return;
      newProject = false;
      cb.current();
    };
    take();
    listeners.add(take);
    return () => { listeners.delete(take); };
  }, []);
}

// "Use in a creative" from Assets: the assets wait here, by project, until that project's New creative page takes them.
const newCreativeAssets = new Map<string, string[]>();
const assetListeners = new Set<() => void>();

/**
 * Preselects `paths` (project paths, as stored in the brief: `assets/<file>`) on the next New creative page of `slug`.
 * Set it, then navigate to `href.newCreative(slug)`. A second request before the page takes the first adds to it.
 */
export function requestNewCreativeWithAssets(slug: string, paths: string[]): void {
  const prev = newCreativeAssets.get(slug) ?? [];
  newCreativeAssets.set(slug, [...prev, ...paths.filter((p) => !prev.includes(p))]);
  for (const l of assetListeners) l();
}

/** Runs `onAssets` with the pending paths of `slug`, now if a request is pending or when one arrives while mounted. */
export function useNewCreativeAssetsIntent(slug: string, onAssets: (paths: string[]) => void): void {
  const cb = useRef(onAssets);
  cb.current = onAssets;
  useEffect(() => {
    const take = () => {
      const paths = newCreativeAssets.get(slug);
      if (!paths) return;
      newCreativeAssets.delete(slug);
      if (paths.length > 0) cb.current(paths);
    };
    take();
    assetListeners.add(take);
    return () => { assetListeners.delete(take); };
  }, [slug]);
}

// Shared-element transitions (T3 board → editor, T4 back): the page that leaves stores the rect of the element the
// next page grows from, keyed by the target (`format:<project>/<creative>/<format>` for the format view,
// `canvas:<project>/<creative>/<format>` for the board on the way back, `brief-panel:<project>/<creative>` for the brief session's
// panel after Genera, decision 1419). The next page takes it once, on mount.
const frameOrigins = new Map<string, DOMRect>();

export function setFrameOrigin(key: string, rect: DOMRect): void {
  frameOrigins.set(key, rect);
}

/** The stored rect for `key`, left in place (the page host asks before the next page takes it). */
export function peekFrameOrigin(key: string): DOMRect | null {
  return frameOrigins.get(key) ?? null;
}

/** The stored rect for `key`, removed: a later visit of the same page starts without a shared element. */
export function takeFrameOrigin(key: string): DOMRect | null {
  const rect = frameOrigins.get(key) ?? null;
  frameOrigins.delete(key);
  return rect;
}

// Report 74/M6: the subtitle editor's back button goes to where it was opened from. The video editor stores its page (keyed by
// `<project>/<creative>`) before navigating; the canvas, which opens it from the "Subtitles ready" card, clears it on mount, so
// no stale origin outlives a visit to the canvas.
const subtitlesBack = new Map<string, string>();
export function setSubtitlesBack(key: string, hash: string): void { subtitlesBack.set(key, hash); }
export function peekSubtitlesBack(key: string): string | null { return subtitlesBack.get(key) ?? null; }
export function clearSubtitlesBack(key: string): void { subtitlesBack.delete(key); }

// The versions on screen travel with T3/T4: the version viewed on each board of the canvas (format → vN, only where it is
// not the ★) is the one the format view opens on, and back. Keyed by `<project>/<creative>`; the next page takes it once,
// on mount.
const shownVersions = new Map<string, Record<string, number>>();

export function setShownVersions(key: string, viewing: Record<string, number>): void {
  if (Object.keys(viewing).length === 0) shownVersions.delete(key); else shownVersions.set(key, { ...viewing });
}

/** The versions viewed on the page left behind, removed (empty: every format shows its ★). */
export function takeShownVersions(key: string): Record<string, number> {
  const v = shownVersions.get(key) ?? {};
  shownVersions.delete(key);
  return v;
}

// Decision 1468: a video analysis's row in the activity centre selects its video in the library. The row knows the job and
// the file's name from its label; the library finds the video by the job (its analysis view) or, after the job, by name.
export interface AssetFocus { jobId: string; name: string | null }
const assetFocus = new Map<string, AssetFocus>();
const focusListeners = new Set<() => void>();

/** Selects the video of `target` on the next Assets page of `slug` (set it, then navigate to the project's assets). */
export function requestAssetFocus(slug: string, target: AssetFocus): void {
  assetFocus.set(slug, target);
  for (const l of focusListeners) l();
}

/** Runs `onFocus` with the pending target of `slug`, now if one is pending or when one arrives while mounted. */
export function useAssetFocusIntent(slug: string, onFocus: (target: AssetFocus) => void): void {
  const cb = useRef(onFocus);
  cb.current = onFocus;
  useEffect(() => {
    const take = () => {
      const target = assetFocus.get(slug);
      if (!target) return;
      assetFocus.delete(slug);
      cb.current(target);
    };
    take();
    focusListeners.add(take);
    return () => { focusListeners.delete(take); };
  }, [slug]);
}

// Server phase 5: a toast's "Open" on a client's decision opens that creative's Client tab.
const canvasTabs = new Map<string, 'client'>();
const canvasTabListeners = new Set<() => void>();

/** The next canvas of `slug`/`scope` (a creative or its variants) opens on `tab`; set it, then navigate to the creative. */
export function requestCanvasTab(slug: string, scope: string, tab: 'client'): void {
  canvasTabs.set(`${slug}/${scope}`, tab);
  for (const l of canvasTabListeners) l();
}

/** Runs `onTab` with the tab asked for `slug`/`scope`, now if a request is pending or when one arrives while mounted. */
export function useCanvasTabIntent(slug: string, scope: string, onTab: (tab: 'client') => void): void {
  const cb = useRef(onTab);
  cb.current = onTab;
  useEffect(() => {
    const take = () => {
      const tab = canvasTabs.get(`${slug}/${scope}`);
      if (!tab) return;
      canvasTabs.delete(`${slug}/${scope}`);
      cb.current(tab);
    };
    take();
    canvasTabListeners.add(take);
    return () => { canvasTabListeners.delete(take); };
  }, [slug, scope]);
}

// Server phase 6: the export toast's «Scarica» opens the creative's export dialog on the finished job's result (its download).
// One request at a time (a newer one replaces it), taken by the first canvas showing that creative (the route's, the focused
// variant's or the group's host) within a few seconds: a request nobody took never opens a dialog later.
export const EXPORT_RESULT_TTL_MS = 10_000;
let exportResult: { project: string; creative: string; jobId: string; at: number } | null = null;
const exportResultListeners = new Set<() => void>();

/** The canvas of `slug`/`creative` opens the export dialog on export job `jobId`; set it, then navigate to the creative. */
export function requestExportResult(slug: string, creative: string, jobId: string): void {
  exportResult = { project: slug, creative, jobId, at: Date.now() };
  for (const l of exportResultListeners) l();
}

/**
 * Runs `onResult` with the export job asked for `slug` and any of `creatives` (the canvas's route creative, its focused variant,
 * its group's host), now if a fresh request is pending or when one arrives while mounted. A request older than
 * `EXPORT_RESULT_TTL_MS` is dropped untaken.
 */
export function useExportResultIntent(slug: string, creatives: ReadonlyArray<string | null | undefined>, onResult: (jobId: string) => void): void {
  const cb = useRef(onResult);
  cb.current = onResult;
  const key = creatives.filter(Boolean).join('\0');
  useEffect(() => {
    const mine = key.split('\0');
    const take = () => {
      const r = exportResult;
      if (!r) return;
      if (Date.now() - r.at > EXPORT_RESULT_TTL_MS) { exportResult = null; return; }
      if (r.project !== slug || !mine.includes(r.creative)) return;
      exportResult = null;
      cb.current(r.jobId);
    };
    take();
    exportResultListeners.add(take);
    return () => { exportResultListeners.delete(take); };
  }, [slug, key]);
}
