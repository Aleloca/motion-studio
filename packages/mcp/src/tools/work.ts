import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, link, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUNTIME_DIST_DIR } from '@motion-studio/composition-runtime/dist';
import { loadComposition } from '@motion-studio/core/composition-files';
import { compositionProblemText, effectiveLinks, instancePreset, type CreativeDetail, type ExportDownload, type FormatPreset } from '@motion-studio/shared';
import { z } from 'zod';
import { ApiError, type Api } from '../client.ts';
import type { ProjectLink } from '../config.ts';
import type { RegisterTool } from '../index.ts';
import { existingKeeper } from '../lock-keeper.ts';
import { openBrowser } from '../login.ts';
import { startPreviewHost, type PreviewHost } from '../preview-host.ts';
import { localLatestVersions, SourceRepo } from '../source-repo.ts';
import { authorOf, linkedProject, projectPath, sendCommit, syncRefusal } from './projects.ts';

/** How long an export may take on the server (it may render first). */
export const EXPORT_TIMEOUT_MS = 30 * 60_000;
export const READY_TEXT = 'Ready to push';
export const VIDEO_NOTE = 'Video clips play their own files here (no media normalisation, ffmpeg is not needed): the server preview shows them exactly.';

// ---- formats (cached per session) --------------------------------------------------------------------------------

const formatsCache = new Map<string, Promise<FormatPreset[]>>();

/** The workspace's format presets (`GET /api/w/<ws>/formats`), asked once per session. */
function presetsOf(api: Api, link: ProjectLink): Promise<FormatPreset[]> {
  const key = `${api.server}|${link.workspaceId}`;
  let p = formatsCache.get(key);
  if (!p) {
    p = api.request<{ presets: FormatPreset[] }>('GET', `/api/w/${encodeURIComponent(link.workspaceId)}/formats`).then((r) => r.presets);
    formatsCache.set(key, p);
    p.catch(() => formatsCache.delete(key));
  }
  return p;
}

/** Tests: forget the cached presets. */
export const clearFormatsCache = (): void => formatsCache.clear();

// ---- local checks ------------------------------------------------------------------------------------------------

const dirsIn = async (dir: string): Promise<string[]> =>
  (await readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** The creatives of the folder (with a versions.json, or a folder only) and each one's latest version (0: none yet). */
async function creativesOf(root: string): Promise<Map<string, number>> {
  const latest = await localLatestVersions(root);
  for (const c of await dirsIn(join(root, 'creatives'))) if (!latest.has(c)) latest.set(c, 0);
  return latest;
}

interface LocalCheck {
  checked: string[];
  problems: string[];
  warnings: string[];
}

/** Every draft composition (`outputs/v<latest+1>/compositions/<format>/`), loaded and checked as the server does. */
async function checkDrafts(root: string, presets: FormatPreset[], only: { creative?: string; format?: string }): Promise<LocalCheck> {
  const out: LocalCheck = { checked: [], problems: [], warnings: [] };
  for (const [c, latest] of await creativesOf(root)) {
    if (only.creative && c !== only.creative) continue;
    const draft = join(root, 'creatives', c, 'outputs', `v${latest + 1}`, 'compositions');
    for (const f of await dirsIn(draft)) {
      if (only.format && f !== only.format) continue;
      const at = `${c}/${f}`;
      out.checked.push(`${at} (v${latest + 1})`);
      const preset = instancePreset(presets, f);
      if (!preset) {
        out.problems.push(`${at}: "${f}" is not a format of this workspace: name the folder after one of the creative's formats.`);
        continue;
      }
      const loaded = await loadComposition(join(draft, f), preset);
      if (!loaded.ok) out.problems.push(...loaded.problems.map((p) => `${at}: ${compositionProblemText(p, 'en')}`));
      else out.warnings.push(...loaded.warnings.map((p) => `${at}: ${compositionProblemText(p, 'en')}`));
    }
  }
  return out;
}

const list = (lines: string[]) => lines.map((l) => `- ${l}`);

// ---- preview -----------------------------------------------------------------------------------------------------

let previewHost: Promise<PreviewHost> | undefined;

/** The runtime shipped with the plugin (`plugin/server/runtime/`), else the workspace's build (running from source). */
function runtimeDir(): string {
  const shipped = fileURLToPath(new URL('./runtime/', import.meta.url));
  return existsSync(join(shipped, 'index.html')) ? shipped : RUNTIME_DIST_DIR;
}

function previewServers(): Promise<PreviewHost> {
  if (!previewHost) {
    previewHost = startPreviewHost({ distDir: runtimeDir() });
    previewHost.catch(() => (previewHost = undefined));
  }
  return previewHost;
}

const hasVideo = (c: unknown): boolean =>
  ((c as { tracks?: Array<{ clips?: Array<{ type?: unknown }> }> }).tracks ?? []).some((t) => (t.clips ?? []).some((x) => x.type === 'video'));

// ---- export ------------------------------------------------------------------------------------------------------

const exists = (p: string) => stat(p).then(() => true, () => false);

/**
 * Moves a downloaded file (`temp`, in `dir`) to `name`, or `name (2)`, `name (3)`… before the extension: the first name not
 * taken in `dir`, claimed atomically (a hard link, or an exclusive copy where links are not supported), so a file that
 * appears meanwhile is never overwritten. Returns the path.
 */
export async function claimName(dir: string, name: string, temp: string): Promise<string> {
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  try {
    for (let k = 1; ; k++) {
      const target = join(dir, k === 1 ? name : `${stem} (${k})${ext}`);
      try {
        await link(temp, target);
        return target;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') continue;
        if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EXDEV' && code !== 'ENOSYS') throw e;
      }
      // No hard links on this file system (FAT, some network shares): an exclusive copy.
      try {
        await copyFile(temp, target, fsConstants.COPYFILE_EXCL);
        return target;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    }
  } finally {
    await rm(temp, { force: true });
  }
}

/** A name of the download (a POSIX path inside it), checked: never absolute, never `..`. */
function safeParts(name: string): string[] {
  const parts = name.split('/');
  if (!name || name.startsWith('/') || name.includes('\\') || parts.some((s) => s === '' || s === '.' || s === '..')) {
    throw new Error(`The server sent a file name that cannot be saved: ${JSON.stringify(name)}.`);
  }
  return parts;
}

// ---- tools -------------------------------------------------------------------------------------------------------

export function registerWorkTools(registerTool: RegisterTool): void {
  registerTool(
    'validate',
    {
      title: 'Check the compositions before a push',
      description:
        'Check the draft compositions (creatives/<c>/outputs/v<latest+1>/compositions/<format>/) against the composition contract, here first; when they pass, the server checks the whole push without applying it (a dry run: no version, no lock). Answers with every problem, prefixed with <creative>/<format>:, or "Ready to push". `creative` and `format` limit the local check.',
      inputSchema: { creative: z.string().optional(), format: z.string().optional(), project_dir: z.string().optional() },
    },
    async ({ creative, format, project_dir }) => {
      const { root, link, api } = await linkedProject(project_dir);
      existingKeeper(root)?.touched();
      const presets = await presetsOf(api, link);
      const local = await checkDrafts(root, presets, { creative, format });
      if ((creative || format) && !local.checked.length) {
        throw new Error(`No draft composition${creative ? ` of ${creative}` : ''}${format ? ` for ${format}` : ''}: a new version goes in creatives/<c>/outputs/v<latest+1>/compositions/<format>/composition.json.`);
      }
      const repo = await SourceRepo.open(root);
      const unresolved = await repo.unresolved();
      const lines = [local.checked.length ? `Checked here: ${local.checked.join(', ')}.` : 'No draft compositions to check here (creatives/<c>/outputs/v<latest+1>/compositions/<format>/).'];
      const warnings = local.warnings.length ? ['', 'Warnings (they do not block a push):', ...list(local.warnings)] : [];
      const problems = [...local.problems, ...unresolved.map((f) => `${f}: unresolved conflict (conflict markers, or as the pull left it): resolve it first.`)];
      if (problems.length) {
        return [...lines, '', `Not ready: ${problems.length} problem(s) here. Fix them, then validate again (the server was not asked).`, ...list(problems), ...warnings].join('\n');
      }

      const base = await repo.base();
      if (!base) throw new Error('This folder was never synced with the server: run pull first.');
      const commit = await repo.snapshot('Check (dry run)', authorOf(api), base);
      if (commit === base) return [...lines, '', 'Nothing changed since the last sync: nothing to push.', ...warnings].join('\n');
      try {
        const res = await sendCommit(repo, api, link, { base, commit, message: 'Check (dry run)', dryRun: true });
        const made = res.versions.length ? `it would make ${res.versions.map((v) => `${v.creative} v${v.version}`).join(', ')}` : 'it would make no new version (only work/ or brand/ files changed)';
        return [...lines, `The server checked the push: ${made}.`, '', `${READY_TEXT}.`, ...warnings].join('\n');
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        const refused = e.status === 422 ? undefined : syncRefusal(e);
        if (e.status !== 422 && !refused) throw e;
        const found = refused ? [refused] : (e.problems ?? [e.message]);
        return [...lines, '', `Not ready: the server found ${found.length} problem(s).`, ...list(found), ...warnings].join('\n');
      }
    },
  );

  registerTool(
    'preview',
    {
      title: 'Preview a composition in the browser',
      description:
        'Play a composition of this folder in the browser, with the same runtime as the app, served from this computer (127.0.0.1). `version` defaults to the draft v<latest+1> when it has that format, else the latest version. Video clips play their own files (no ffmpeg needed); the app\'s preview shows them exactly. Answers with the link.',
      inputSchema: {
        creative: z.string().min(1),
        format: z.string().min(1).describe('the format folder, e.g. instagram-post-1x1'),
        version: z.number().int().min(1).optional(),
        project_dir: z.string().optional(),
      },
    },
    async ({ creative, format, version, project_dir }) => {
      const { root, link, api } = await linkedProject(project_dir);
      existingKeeper(root)?.touched();
      // Names of folders of the project, never paths.
      for (const name of [creative, format]) if (!/^[A-Za-z0-9][A-Za-z0-9._@-]*$/.test(name)) throw new Error(`Not a creative or format name: ${JSON.stringify(name)}.`);
      const creativeDir = join(root, 'creatives', creative);
      const latest = (await creativesOf(root)).get(creative);
      if (latest === undefined) throw new Error(`No creative "${creative}" in this folder.`);
      const compDir = (n: number) => join(creativeDir, 'outputs', `v${n}`, 'compositions', format);
      const n = version ?? ((await exists(join(compDir(latest + 1), 'composition.json'))) ? latest + 1 : latest);
      if (n < 1 || !(await exists(join(compDir(n), 'composition.json')))) {
        throw new Error(`${creative} has no ${format} composition in outputs/v${n}/ here${version ? '' : ' (nor a draft)'}: run pull to get the latest, or write one.`);
      }
      const preset = instancePreset(await presetsOf(api, link), format);
      if (!preset) throw new Error(`"${format}" is not a format of this workspace.`);
      const loaded = await loadComposition(compDir(n), preset);
      if (!loaded.ok) {
        throw new Error([`${creative}/${format} v${n} cannot be previewed: it does not pass the composition contract.`, ...list(loaded.problems.map((p) => compositionProblemText(p, 'en')))].join('\n'));
      }
      const notes = hasVideo(loaded.composition) ? [VIDEO_NOTE] : [];
      const draft = n === latest + 1 ? ' (draft)' : '';
      const host = await previewServers();
      const { url, expiresAt } = await host.open({
        creativeDir, versionDir: `outputs/v${n}`, format, composition: loaded.composition, title: `${creative} · ${format} · v${n}${draft}`, notes,
      });
      openBrowser(url, 'preview');
      const minutes = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000));
      return [`Preview of ${creative}/${format} v${n}${draft}: ${url}`, `It plays in a loop; the link works for ${minutes} min (run preview again after a change).`, ...notes].join('\n');
    },
  );

  registerTool(
    'export',
    {
      title: 'Export a creative\'s files',
      description:
        'Have the server export a creative (rendering first what is not rendered yet; this can take minutes) and download every file to this computer. `version` defaults to the latest, `formats` to every format of that version; `dest` defaults to ~/Downloads/Motion Studio/<project>/<creative>/. An existing file is never overwritten: the new one gets " (2)", " (3)"…',
      inputSchema: {
        creative: z.string().min(1),
        version: z.number().int().min(1).optional(),
        formats: z.array(z.string().min(1)).min(1).optional(),
        dest: z.string().optional().describe('destination folder'),
        project_dir: z.string().optional(),
      },
    },
    async ({ creative, version, formats, dest, project_dir }) => {
      const { root, link, api } = await linkedProject(project_dir);
      existingKeeper(root)?.touched();
      const base = `${projectPath(link)}/creatives/${encodeURIComponent(creative)}`;
      const detail = await api.request<CreativeDetail>('GET', base);
      const n = version ?? Math.max(0, ...detail.versions.map((v) => v.n));
      const v = detail.versions.find((x) => x.n === n);
      if (!v) throw new Error(n ? `${creative} has no v${n}.` : `${creative} has no version yet.`);
      const has = new Set([...(v.compositions ?? []).map((c) => c.format), ...v.outputs.map((o) => o.format)]);
      const brief = detail.creative.brief;
      const wanted = formats ?? brief.formats.filter((f) => has.has(f));
      const missing = wanted.filter((f) => !has.has(f));
      if (missing.length) throw new Error(`${creative} v${n} has no ${missing.join(', ')}. It has: ${[...has].join(', ') || 'nothing to export'}.`);
      if (!wanted.length) throw new Error(`${creative} v${n} has nothing to export.`);
      // Linked formats follow their primary (the export rule of the app): picked through it, never on their own.
      const links = effectiveLinks(brief.links, brief.formats);
      const picks = Object.fromEntries(wanted.filter((f) => !Object.hasOwn(links, f)).map((f) => [f, n]));
      const followers = wanted.filter((f) => Object.hasOwn(links, f));
      // A follower whose primary is exported too follows that pick (the list form). Alone, it names its version (the record
      // form): the core then checks that the follower really is in it, rather than taking the primary's ★.
      const follow = followers.every((f) => Object.hasOwn(picks, links[f]!)) ? followers : Object.fromEntries(followers.map((f) => [f, n]));
      const body = { ...(Object.keys(picks).length ? { picks } : {}), ...(followers.length ? { follow } : {}) };

      const res = await api.request<{ files: string[]; download: ExportDownload; skipped?: string[] }>('POST', `${base}/export`, body, { timeoutMs: EXPORT_TIMEOUT_MS });
      const folder = dest ? resolve(root, dest) : join(homedir(), 'Downloads', 'Motion Studio', link.project, creative);
      const saved: string[] = [];
      for (const name of res.download.files) {
        try {
          const parts = safeParts(name);
          const dir = join(folder, ...parts.slice(0, -1));
          await mkdir(dir, { recursive: true });
          // A name of our own while it downloads (never a file of the person's), then the first free name, claimed atomically.
          const temp = join(dir, `.${parts.at(-1)!}.${randomBytes(6).toString('hex')}.download`);
          try {
            await api.download(`${projectPath(link)}/downloads/${encodeURIComponent(res.download.id)}/files/${encodeURIComponent(name)}`, temp, { timeoutMs: EXPORT_TIMEOUT_MS });
          } catch (e) {
            await rm(temp, { force: true });
            throw e;
          }
          saved.push(await claimName(dir, parts.at(-1)!, temp));
        } catch (e) {
          const done = saved.length ? ` Already saved (${saved.length}):\n${list(saved).join('\n')}` : ' No file was saved.';
          throw new Error(`The export of ${creative} v${n} was made, but ${name} could not be downloaded: ${(e as Error).message}${done}`);
        }
      }
      const lines = [`Exported ${creative} v${n} (${wanted.join(', ')}): ${saved.length} file(s) in ${folder}`, ...list(saved)];
      if (res.skipped?.length) lines.push('', 'Left out:', ...list(res.skipped));
      return lines.join('\n');
    },
  );
}

