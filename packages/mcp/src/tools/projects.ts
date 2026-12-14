import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ImportResult, LockView, MeResponse, ProjectListItem } from '@motion-studio/shared';
import { zipStream, ZipTooLargeError, type ZipSourceEntry } from '@motion-studio/core/zip-writer';
import { z } from 'zod';
import { Api, ApiError } from '../client.ts';
import { PROJECT_FILE, projectRoot, readProjectLink, writeProjectLink, type ProjectLink } from '../config.ts';
import type { RegisterTool } from '../index.ts';
import { existingKeeper } from '../lock-keeper.ts';
import { refreshOutputs, type RefreshResult } from '../outputs.ts';
import { CONFLICTS_FILE, localLatestVersions, SourceRepo, type Author, type Remote } from '../source-repo.ts';
import { pickWorkspace } from './account.ts';

export const BEHIND_TEXT = 'Someone else changed the project on the server. Run pull, check the result, then push again.';
export const PUSHED_TEXT = 'The server reformatted the compositions you sent; the folder now matches the server.';

/** The folder's link and the API of its server. */
export async function linkedProject(projectDir?: string): Promise<{ root: string; link: ProjectLink; api: Api }> {
  const root = projectRoot(projectDir);
  const link = await readProjectLink(root);
  if (!link) throw new Error(`This folder (${root}) is not linked to a Motion Studio project: use clone_project, or pass project_dir with a cloned folder.`);
  return { root, link, api: await Api.connect(link.server) };
}

export const remoteOf = (api: Api, link: Pick<ProjectLink, 'workspaceId' | 'project'>): Remote => ({
  url: `${api.server}/git/${encodeURIComponent(link.workspaceId)}/${encodeURIComponent(link.project)}.git`,
  token: api.token,
});
export const authorOf = (api: Api): Author => ({ name: api.user.name, email: api.user.email });
const short = (sha: string) => sha.slice(0, 7);
export const projectPath = (link: Pick<ProjectLink, 'workspaceId' | 'project'>) => `/api/w/${encodeURIComponent(link.workspaceId)}/projects/${encodeURIComponent(link.project)}`;

export interface SyncAnswer {
  head: string;
  versions: Array<{ creative: string; version: number }>;
  changed: string[];
}

/**
 * Sends `commit` (a snapshot on top of `base`) to a new `refs/incoming/<uuid>` and asks the server to turn it into versions
 * (`sync`); with `dryRun` the server only checks it (no version, no lock, and it deletes the pushed ref). The server's
 * refusals come back as its `ApiError` (see `syncRefusal`).
 */
export async function sendCommit(repo: SourceRepo, api: Api, link: ProjectLink, o: { base: string; commit: string; message: string; dryRun?: boolean }): Promise<SyncAnswer> {
  const ref = await repo.pushIncoming(remoteOf(api, link), o.commit);
  return api.request<SyncAnswer>('POST', `${projectPath(link)}/sync`, { base: o.base, commit: o.commit, ref, message: o.message, ...(o.dryRun ? { dryRun: true } : {}) });
}

/** The text of a sync refusal that is not a list of problems: the server moved on, or a lock is someone else's. Undefined otherwise. */
export function syncRefusal(e: ApiError): string | undefined {
  if (e.code === 'sync-behind') return BEHIND_TEXT;
  if (e.status === 423) {
    const lock = (e.body as { lock?: LockView } | undefined)?.lock;
    if (!lock?.holder?.name) return e.message;
    return `${lock.holder.name} holds the lock on ${lock.scope}: ask them in the app, or wait.`;
  }
  return undefined;
}

/** A tool's answer, with what the lock keeper has to say (a lock lost meanwhile). */
function answer(root: string, lines: string[]): string {
  return [...lines, ...(existingKeeper(root)?.drainNotes() ?? [])].join('\n');
}

function creativeLines(out: RefreshResult): string[] {
  const lines = out.creatives.length
    ? ['Creatives (latest version; a new version goes in outputs/v<latest+1>/compositions/<format>/):', ...out.creatives.map((c) => `- ${c.slug}: ${c.latest ? `v${c.latest}` : 'no version yet'}`)]
    : ['No creatives yet.'];
  return out.notes.length ? [...lines, '', ...out.notes] : lines;
}

// ---- import: the folder as a zip ---------------------------------------------------------------------------------

/** Secrets and dependencies never leave the computer (the patterns of EXCLUDES), nor the plugin's own files. */
const SECRET = [/^\.env$/, /^\.env\..*/, /\.pem$/, /\.key$/, /\.p12$/, /^id_rsa/, /^\.npmrc$/, /^\.DS_Store$/];
const keep = (name: string, top: boolean, dir: boolean): boolean => {
  if (top && (name === '.motion-studio' || name === PROJECT_FILE)) return false;
  if (dir) return name !== 'node_modules';
  if (name === '.env.example') return true;
  return !SECRET.some((r) => r.test(name));
};

async function folderEntries(root: string, rel = ''): Promise<ZipSourceEntry[]> {
  const out: ZipSourceEntry[] = [];
  const items = (await readdir(join(root, rel), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of items) {
    const name = rel ? `${rel}/${e.name}` : e.name;
    const abs = join(root, name);
    if (e.isDirectory()) {
      if (!keep(e.name, !rel, true)) continue;
      const inner = await folderEntries(root, name);
      const st = await lstat(abs);
      // An empty folder stays (git needs `.git/refs`).
      out.push(...(inner.length ? inner : [{ name, size: 0, dir: true, mtime: st.mtime, open: async () => createReadStream(abs) }]));
      continue;
    }
    if (!e.isFile() || !keep(e.name, !rel, false)) continue;
    const st = await lstat(abs);
    out.push({ name, size: st.size, mtime: st.mtime, open: async () => createReadStream(abs) });
  }
  return out;
}

async function* each<T>(xs: T[]): AsyncIterable<T> {
  yield* xs;
}

/**
 * The pull tool's work, also run by the tools that make files on the server (generations, stock, fonts, subtitles): the
 * answer's text, and the files the server changed since the last sync (paths in the project).
 */
export async function pullFolder(projectDir?: string): Promise<{ text: string; changed: string[] }> {
  const { root, link, api } = await linkedProject(projectDir);
  existingKeeper(root)?.touched();
  const repo = await SourceRepo.open(root);
  const before = await localLatestVersions(root);
  const head = await repo.fetch(remoteOf(api, link));
  const base = await repo.base();
  const lines: string[] = [];
  let conflicts: string[] = [];
  let changed: string[] = [];
  if (base === head) {
    lines.push('Already up to date with the server.');
  } else {
    changed = base
      ? (await repo.git(['diff-tree', '-r', '--no-renames', '--name-only', '-z', base, head])).split('\0').filter(Boolean)
      : [];
    conflicts = await repo.merge(head, authorOf(api));
    lines.push(`Merged the server's changes (commit ${short(head)}) into ${root}.`);
    if (changed.length) lines.push(`Changed on the server (${changed.length}):`, ...changed.slice(0, 200).map((f) => `- ${f}`), ...(changed.length > 200 ? [`- … and ${changed.length - 200} more`] : []));
  }
  const out = await refreshOutputs(api, link, root, before);
  lines.push('', ...creativeLines(out));
  if (conflicts.length) {
    const marked: string[] = [];
    const unmarked: string[] = [];
    for (const f of conflicts) (await repo.hasMarkers(f) ? marked : unmarked).push(f);
    if (marked.length) lines.push('', `Conflicts: resolve the conflict markers in: ${marked.join(', ')}, then push.`);
    if (unmarked.length) {
      lines.push('', `Conflicts git could not mark (a binary file, or changed on one side and deleted on the other): ${unmarked.join(', ')}. Put the version you want in place (or delete the file), or keep the file as it is now with the resolve tool; then push. Push is refused until then.`);
    }
  }
  return { text: answer(root, lines), changed };
}

export function registerProjectTools(registerTool: RegisterTool): void {
  registerTool(
    'clone_project',
    {
      title: 'Clone a Motion Studio project',
      description:
        'Download a server project into a new (or empty) folder to work on it from this computer, linked to it (.motion-studio.json). Each creative\'s latest compositions come into creatives/<c>/outputs/v<N>/compositions/. Make a new version by writing creatives/<c>/outputs/v<N+1>/compositions/<format>/composition.json, then push. Pass the new folder as project_dir to the other tools.',
      inputSchema: {
        workspace: z.string().describe('workspace name or id (see whoami)'),
        project: z.string().describe('project slug or name (see list_projects)'),
        dir: z.string().optional().describe('destination folder, missing or empty; defaults to ./<project slug>'),
      },
    },
    async ({ workspace, project, dir }) => {
      const api = await Api.connect();
      const me = await api.request<MeResponse>('GET', '/api/auth/me');
      const w = pickWorkspace(me, workspace);
      const projects = await api.request<ProjectListItem[]>('GET', `/api/w/${encodeURIComponent(w.id)}/projects`);
      const wanted = project.trim();
      const p = projects.find((x) => x.slug === wanted) ?? projects.find((x) => x.ok && x.project.name.toLowerCase() === wanted.toLowerCase());
      if (!p) throw new Error(`No project "${wanted}" in ${w.name}. Use list_projects to see them.`);
      if (!p.ok) throw new Error(`The project ${p.slug} cannot be read on the server (${p.error}).`);

      const dest = resolve(projectRoot(), dir ?? p.slug);
      const existing = await readdir(dest).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return undefined;
        throw e;
      });
      if (existing?.length) throw new Error(`${dest} is not empty. Pass another dir (a missing or empty folder).`);
      await mkdir(dest, { recursive: true });
      try {
        const repo = await SourceRepo.open(dest);
        const head = await repo.fetch(remoteOf(api, { workspaceId: w.id, project: p.slug }));
        await repo.checkout(head);
        await repo.setBase(head);
        const link: ProjectLink = { server: api.server, workspaceId: w.id, project: p.slug, name: p.project.name };
        await writeProjectLink(dest, link);
        const out = await refreshOutputs(api, link, dest);
        return [`Cloned "${p.project.name}" (${w.name}) into ${dest} (server commit ${short(head)}).`, '', ...creativeLines(out), '', `Pass project_dir: "${dest}" to pull, push, status, lock and unlock.`].join('\n');
      } catch (e) {
        // Nothing half-made stays behind.
        if (existing === undefined) await rm(dest, { recursive: true, force: true });
        else for (const name of await readdir(dest).catch(() => [])) await rm(join(dest, name), { recursive: true, force: true });
        throw e;
      }
    },
  );

  registerTool(
    'pull',
    {
      title: 'Get the server\'s changes',
      description:
        'Merge into this folder what changed on the server since the last sync (versions made in the app or by colleagues; three-way merge, local changes kept), and download each creative\'s latest compositions. Conflicts are left as <<<<<<< ======= >>>>>>> markers in the listed files: resolve them, then push.',
      inputSchema: { project_dir: z.string().optional() },
    },
    async ({ project_dir }) => (await pullFolder(project_dir)).text,
  );

  registerTool(
    'push',
    {
      title: 'Push this folder as new versions',
      description:
        'Send the folder\'s changes to the server, where they become new versions (origin Claude Code, author you, request = message): compositions in creatives/<c>/outputs/v<latest+1>/compositions/<format>/, files in creatives/<c>/work/ (not work/editor/ or work/tmp/), brand/brand-kit.json and brand/guidelines.md. Everything else is managed by Motion Studio. The server checks the compositions like an agent\'s: one problem anywhere and nothing is applied. If the server changed meanwhile, run pull first.',
      inputSchema: { message: z.string().min(1).max(500).describe('what changed (becomes the versions\' request)'), project_dir: z.string().optional() },
    },
    async ({ message, project_dir }) => {
      const { root, link, api } = await linkedProject(project_dir);
      const keeper = existingKeeper(root);
      keeper?.touched();
      const repo = await SourceRepo.open(root);
      const unresolved = await repo.unresolved();
      if (unresolved.length) {
        throw new Error(`Push refused: resolve the conflict markers (<<<<<<< / >>>>>>> lines) in: ${unresolved.join(', ')}, then push. A conflicting file with no markers counts as resolved once you change, replace or delete it, or keep it as it is with the resolve tool.`);
      }
      const base = await repo.base();
      if (!base) throw new Error('This folder was never synced with the server: run pull first.');
      const commit = await repo.snapshot(message, authorOf(api), base);
      if (commit === base) return answer(root, ['Nothing to send: nothing changed since the last sync.']);

      const remote = remoteOf(api, link);
      let res: SyncAnswer;
      try {
        res = await sendCommit(repo, api, link, { base, commit, message });
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        const nothing = 'Nothing was changed, on the server or in this folder.';
        if (e.code === 'sync-behind') throw new Error(BEHIND_TEXT);
        if (e.status === 422) throw new Error([`The server refused the push (${e.problems?.length ?? 0} problem(s)). ${nothing}`, ...(e.problems ?? [e.message]).map((p) => `- ${p}`)].join('\n'));
        const refused = syncRefusal(e);
        if (refused) throw new Error(`${refused} ${nothing}`);
        throw e;
      }

      // The server released the locks of the creatives it versioned: no heartbeat may take them again.
      keeper?.forget(res.versions.map((v) => v.creative));
      const madeText = res.versions.length ? res.versions.map((v) => `${v.creative} v${v.version}`).join(', ') : 'no new version';
      // The server's head (its two commits: the files, then the versions' records) becomes the folder.
      try {
        await repo.fetch(remote);
        if (!(await repo.has(res.head))) throw new Error('the new commit was not fetched');
        await repo.checkout(res.head, commit);
        await repo.setBase(res.head);
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) throw new Error(`The push made ${madeText} on the server, but this folder could not be updated: ${e.message} Then run pull.`);
        throw new Error(`The push made ${madeText} on the server, but this folder could not be updated (${(e as Error).message}). Run pull to bring it up to date.`);
      }
      await rm(join(root, CONFLICTS_FILE), { force: true });
      const out = await refreshOutputs(api, link, root).catch((): RefreshResult => ({ creatives: [], notes: ['The compositions could not be downloaded: run pull to refresh them.'] }));
      const made = res.versions.length ? res.versions.map((v) => `- ${v.creative}: v${v.version}`) : ['- no new version (only work/ or brand/ files changed)'];
      const synced = res.versions.length ? PUSHED_TEXT : 'The folder now matches the server.';
      return answer(root, [`Pushed (server commit ${short(res.head)}). Versions created:`, ...made, '', synced, ...(out.notes.length ? ['', ...out.notes] : [])]);
    },
  );

  registerTool(
    'resolve',
    {
      title: 'Keep conflicting files as they are',
      description:
        'After a pull with conflicts git could not mark (a binary file, or a file changed on one side and deleted on the other), keep the listed files exactly as they are now in the folder, so push accepts them. Files that still hold <<<<<<< / >>>>>>> markers are refused: edit those instead.',
      inputSchema: { files: z.array(z.string()).min(1).describe('the conflicting files, as pull listed them'), project_dir: z.string().optional() },
    },
    async ({ files, project_dir }) => {
      // Local only: no sign-in needed.
      const root = projectRoot(project_dir);
      if (!(await readProjectLink(root))) throw new Error(`This folder (${root}) is not linked to a Motion Studio project: pass project_dir with a cloned folder.`);
      existingKeeper(root)?.touched();
      const repo = await SourceRepo.open(root);
      await repo.accept(files);
      const left = await repo.unresolved();
      return answer(root, [`Kept as they are: ${files.join(', ')}.`, left.length ? `Still unresolved: ${left.join(', ')}.` : 'No conflicts left: you can push.']);
    },
  );

  registerTool(
    'status',
    {
      title: 'Folder status',
      description: 'What a push would send (files changed since the last sync), the locks this session holds, and any unresolved conflicts.',
      inputSchema: { project_dir: z.string().optional() },
    },
    async ({ project_dir }) => {
      const root = projectRoot(project_dir);
      const link = await readProjectLink(root);
      if (!link) throw new Error(`This folder (${root}) is not linked to a Motion Studio project: use clone_project, or pass project_dir with a cloned folder.`);
      existingKeeper(root)?.touched();
      const repo = await SourceRepo.open(root);
      const base = await repo.base();
      const changes = await repo.changes();
      const unresolved = await repo.unresolved();
      const held = existingKeeper(root)?.held() ?? [];
      const lines = [`Project "${link.name ?? link.project}" (${link.project}), workspace ${link.workspaceId}, on ${link.server}; last sync ${base ? short(base) : 'never'}.`];
      lines.push('', changes.length ? `Changed since the last sync (${changes.length}):` : 'No changes since the last sync.', ...changes.map((c) => `- ${c}`));
      lines.push('', held.length ? `Locks held by this session: ${held.join(', ')}.` : 'No locks held by this session.');
      if (unresolved.length) lines.push('', `Unresolved conflicts: resolve the conflict markers in: ${unresolved.join(', ')}, then push.`);
      return answer(root, lines);
    },
  );

  registerTool(
    'import_project',
    {
      title: 'Import a local project to the server',
      description:
        'Upload a project folder made with the Motion Studio desktop app (it has project.json and its own .git) to a workspace of the server, as a new project. Dependencies (node_modules), secrets (.env, keys) and .motion-studio/ stay on this computer. Afterwards clone_project the new project to work on it from here.',
      inputSchema: { workspace: z.string().describe('workspace name or id'), dir: z.string().optional().describe('the project folder; defaults to the current one') },
    },
    async ({ workspace, dir }) => {
      const root = projectRoot(dir);
      if (!(await stat(join(root, 'project.json')).then((s) => s.isFile(), () => false))) throw new Error(`${root} is not a Motion Studio project (no project.json).`);
      const api = await Api.connect((await readProjectLink(root))?.server);
      const me = await api.request<MeResponse>('GET', '/api/auth/me');
      const w = pickWorkspace(me, workspace);
      const tmp = await mkdtemp(join(tmpdir(), 'motion-studio-import-'));
      try {
        const zip = join(tmp, 'project.zip');
        try {
          await pipeline(zipStream(each(await folderEntries(root))), createWriteStream(zip));
        } catch (e) {
          if (e instanceof ZipTooLargeError) throw new Error('The folder is too large to upload as one zip (over 4 GB or 65 535 files).');
          throw e;
        }
        const r = await api.upload<ImportResult>(`/api/w/${encodeURIComponent(w.id)}/projects/import`, 'file', zip, `${basename(root)}.zip`);
        const lines = [`Imported "${r.name}" into ${w.name} as project ${r.slug}.`];
        if (r.renamed) lines.push('A project with that name already existed, so it came in as a copy.');
        if (r.droppedCodebases) lines.push(`${r.droppedCodebases} linked codebase(s) were folders of this computer: link them again in the app.`);
        lines.push(`To work on it from here, clone_project it (workspace "${w.name}", project "${r.slug}") into a new folder.`);
        return lines.join('\n');
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    },
  );
}
