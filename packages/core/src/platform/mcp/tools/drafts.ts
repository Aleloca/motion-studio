import type { PreviewSessionInfo } from '@motion-studio/shared';
import { z } from 'zod';
import type { DraftFile, DraftView, Problem } from '../../../creatives/drafts.ts';
import { workspaceId } from './account.ts';
import { previewLinkResult, routes } from './common.ts';
import { errorResult, McpToolError, textResult, type AddMcpTool, type McpContext, type McpResult } from './registry.ts';

/**
 * Remote MCP, Task 4 (spec §5.5): the draft tools. A person's draft is their own copy of a creative's compositions and
 * `work/` (or of the brand kit and guidelines) on the server: their Claude edits it file by file, validates it and saves it
 * as the next version (`origin: 'mcp'`, «Claude · <name>»). Every call goes through the draft routes, whose lock gate
 * takes or refreshes the creative's lock (`@project` for the brand) `via: 'mcp'`; a lock lost meanwhile keeps the draft.
 */

const where = {
  workspace: z.string().describe('the workspace id (or name), from list_projects'),
  project: z.string().describe('the project slug, from list_projects'),
  creative: z.string().optional().describe('the creative slug; omit it for the brand draft (opened with open_brand_draft)'),
};
type Where = { workspace: string; project: string; creative?: string };

/** The draft's platform path: the creative's, or the brand's without `creative`. */
async function draftPath(ctx: McpContext, w: Where): Promise<string> {
  const ws = encodeURIComponent(await workspaceId(ctx, w.workspace));
  const p = `/api/w/${ws}/projects/${encodeURIComponent(w.project)}`;
  return w.creative !== undefined ? `${p}/creatives/${encodeURIComponent(w.creative)}/draft` : `${p}/brand/draft`;
}

/** The draft routes (allow-list keys), of a creative's draft and of the brand's. */
const D = '/api/w/:ws/projects/:slug/creatives/:c/draft';
const B = '/api/w/:ws/projects/:slug/brand/draft';

/** What the person's Claude reads when the lock went to someone else (spec §5.5). */
const LOCK_LOST = 'Your draft is kept. When the creative is free again, open_draft (or open_brand_draft) takes the lock back; '
  + 'or ask the holder for it through Motion Studio. save_draft will tell you if anything changed meanwhile.';

/** A tool's run, with a lost lock (423) explained instead of the bare refusal. */
const guarded = <A>(run: (ctx: McpContext, args: A) => Promise<McpResult>) => async (ctx: McpContext, args: A): Promise<McpResult> => {
  try {
    return await run(ctx, args);
  } catch (e) {
    if (e instanceof McpToolError && e.code === 'locked') return errorResult(`${e.message}\n${LOCK_LOST}`);
    throw e;
  }
};

const fileLines = (files: DraftFile[]) => (files.length === 0
  ? ['(no files yet)']
  : files.map((f) => `- ${f.path} (${f.size} bytes${f.changed ? ', changed' : ''})`));

function viewText(v: DraftView): string {
  const what = v.target === '@project' ? 'the brand draft' : `the draft of ${v.target}`;
  return [
    `Opened ${what}${v.target === '@project' ? '' : `, based on v${v.base} (formats: ${v.formats.join(', ') || 'none'})`}.`,
    'Files (paths relative to the draft):',
    ...fileLines(v.files),
    '',
    v.target === '@project'
      ? 'Edit brand/brand-kit.json and brand/guidelines.md, then save_draft with a short message.'
      : 'Edit compositions/<format>/** and work/** (not work/editor, work/tmp) with write_file and edit_file, check with validate_draft, then save_draft with a short message: it becomes the next version.',
  ].join('\n');
}

const problemLines = (problems: Problem[]) => problems.map((p) => `- ${p.where ? `${p.where}: ` : ''}${p.text}`);
const conflictText = (conflicts: string[]) => [
  'These changed on the server since the draft was opened and in the draft too:',
  ...conflicts.map((c) => `- ${c}`),
  'Nothing moved and nothing was saved. For each one, either:',
  '- rebase_draft with take_server naming it: your draft takes the server\'s version (your edit to it is dropped); read it again, re-apply your change on that content, then save_draft;',
  '- or, only after asking the person, pass overwrite naming it to keep your side over the colleague\'s.',
].join('\n');

const sides = {
  overwrite: z.array(z.string()).optional().describe('format ids or draft paths whose conflicting change keeps YOUR side over the colleague\'s: only after asking the person'),
  take_server: z.array(z.string()).optional().describe('format ids or draft paths that take the SERVER\'s side: your edit to them is dropped, re-apply it after'),
};
type Sides = { overwrite?: string[]; take_server?: string[] };
const sidesBody = (a: Sides) => ({ ...(a.overwrite ? { overwrite: a.overwrite } : {}), ...(a.take_server ? { takeServer: a.take_server } : {}) });

export function registerDraftTools(add: AddMcpTool): void {
  add({
    name: 'open_draft',
    routes: routes(`POST ${D}`),
    description: 'Opens your private draft of a creative: a copy of its latest version\'s compositions (`compositions/<format>/…`) and its `work/` folder, to edit with the file tools and save as the next version. Takes the creative\'s lock for the person. Re-opening returns the same draft. `formats`: only these main formats (default: all). '
      + '`from_version`: start from an older version instead (only with no draft open: save or discard it first); saving makes the next version, and a colleague\'s change since is a conflict.',
    input: {
      workspace: where.workspace, project: where.project, creative: z.string().describe('the creative slug'),
      formats: z.array(z.string()).optional().describe('main format ids to include (default: all the brief\'s main formats)'),
      from_version: z.number().int().min(1).optional().describe('an older version number to start from, as list_versions shows it (default: the latest)'),
    },
    run: guarded(async (ctx, a: Where & { creative: string; formats?: string[]; from_version?: number }) => {
      const v = await ctx.call<DraftView>('POST', await draftPath(ctx, a), {
        ...(a.formats ? { formats: a.formats } : {}), ...(a.from_version !== undefined ? { fromVersion: a.from_version } : {}),
      });
      return textResult(viewText(v));
    }),
  });

  add({
    name: 'open_brand_draft',
    routes: routes(`POST ${B}`),
    description: 'Opens your private draft of the project\'s brand: `brand/brand-kit.json` and `brand/guidelines.md`, to edit and save. Takes the project\'s brand lock for the person. Re-opening returns the same draft.',
    input: { workspace: where.workspace, project: where.project },
    run: guarded(async (ctx, a: Where) => {
      const v = await ctx.call<DraftView>('POST', await draftPath(ctx, { workspace: a.workspace, project: a.project }), {});
      return textResult(viewText(v));
    }),
  });

  add({
    name: 'list_files',
    routes: routes(`GET ${D}/files`, `GET ${B}/files`),
    description: 'The files of your draft (path, size, whether you changed it since it was opened or rebased).',
    input: where,
    run: guarded(async (ctx, a: Where) => {
      const files = await ctx.call<DraftFile[]>('GET', `${await draftPath(ctx, a)}/files`);
      return textResult(fileLines(files).join('\n'));
    }),
  });

  add({
    name: 'read_file',
    routes: routes(`GET ${D}/file`, `GET ${B}/file`),
    description: 'Reads a file of your draft. Text comes as text; images as an image (at most 1568 px on the long side); other files as base64. For a large file give `offset` and `length` (bytes, at most 5 MiB).',
    input: {
      ...where, path: z.string().describe('the path in the draft, e.g. compositions/<format>/composition.json'),
      offset: z.number().int().min(0).optional(), length: z.number().int().min(1).max(5 * 1024 * 1024).optional(),
    },
    run: guarded(async (ctx, a: Where & { path: string; offset?: number; length?: number }) => {
      const q = new URLSearchParams({ path: a.path, image: '1' });
      if (a.offset !== undefined) q.set('offset', String(a.offset));
      if (a.length !== undefined) q.set('length', String(a.length));
      const r = await ctx.call<{ text?: string; base64?: string; mime: string; size: number }>('GET', `${await draftPath(ctx, a)}/file?${q}`);
      if (r.text !== undefined) return textResult(r.text);
      if (r.base64 !== undefined && r.mime.startsWith('image/')) {
        return { content: [{ type: 'image', data: r.base64, mimeType: r.mime }, { type: 'text', text: `${a.path}: ${r.mime}, ${r.size} bytes.` }] };
      }
      if (r.base64 !== undefined) return textResult(`${a.path}: ${r.mime}, ${r.size} bytes. base64:\n${r.base64}`);
      return textResult(`${a.path}: ${r.mime}, ${r.size} bytes: too large to read at once. Read it in parts with offset and length.`);
    }),
  });

  add({
    name: 'write_file',
    routes: routes(`PUT ${D}/file`, `PUT ${B}/file`),
    description: 'Writes a whole file of your draft (created or replaced): `text`, or `base64` for a small binary (at most 5 MiB). Writable: compositions/<format>/**, work/** (not work/editor, work/tmp); in the brand draft brand/brand-kit.json and brand/guidelines.md. Read the guide (topic `contract`) before writing a composition.',
    input: { ...where, path: z.string(), text: z.string().optional(), base64: z.string().optional() },
    run: guarded(async (ctx, a: Where & { path: string; text?: string; base64?: string }) => {
      await ctx.call('PUT', `${await draftPath(ctx, a)}/file`, {
        path: a.path, ...(a.text !== undefined ? { text: a.text } : {}), ...(a.base64 !== undefined ? { base64: a.base64 } : {}),
      });
      return textResult(`Wrote ${a.path}.`);
    }),
  });

  add({
    name: 'edit_file',
    routes: routes(`PATCH ${D}/file`, `PATCH ${B}/file`),
    description: 'Replaces one exact piece of a text file of your draft: `old_text` must appear exactly once (spaces and line breaks included); otherwise nothing changes and you are told how many times it appears.',
    input: { ...where, path: z.string(), old_text: z.string(), new_text: z.string() },
    run: guarded(async (ctx, a: Where & { path: string; old_text: string; new_text: string }) => {
      await ctx.call('PATCH', `${await draftPath(ctx, a)}/file`, { path: a.path, oldText: a.old_text, newText: a.new_text });
      return textResult(`Edited ${a.path}.`);
    }),
  });

  add({
    name: 'delete_file',
    routes: routes(`DELETE ${D}/file`, `DELETE ${B}/file`),
    description: 'Deletes a file of your draft. On save the file is deleted from the creative too (unless it changed on the server meanwhile: then it is a conflict).',
    input: { ...where, path: z.string() },
    run: guarded(async (ctx, a: Where & { path: string }) => {
      await ctx.call('DELETE', `${await draftPath(ctx, a)}/file?${new URLSearchParams({ path: a.path })}`);
      return textResult(`Deleted ${a.path}.`);
    }),
  });

  add({
    name: 'copy_from_assets',
    routes: routes(`POST ${D}/copy-asset`, `POST ${B}/copy-asset`),
    description: 'Copies a file of the project\'s Assets (its path under assets/, as the Assets list shows it) into your draft, usually into compositions/<format>/assets/ so a composition can use it.',
    input: { ...where, asset: z.string().describe('the Assets file, e.g. logos/logo.svg'), to: z.string().describe('the draft path, e.g. compositions/<format>/assets/logo.svg') },
    run: guarded(async (ctx, a: Where & { asset: string; to: string }) => {
      await ctx.call('POST', `${await draftPath(ctx, a)}/copy-asset`, { assetPath: a.asset, to: a.to });
      return textResult(`Copied ${a.asset} to ${a.to}.`);
    }),
  });

  add({
    name: 'validate_draft',
    routes: routes(`POST ${D}/validate`, `POST ${B}/validate`),
    description: 'Checks what your draft changed with the same checks a version gets (the composition contract, the brief\'s duration, the brand kit\'s schema) and lists every problem.',
    input: where,
    run: guarded(async (ctx, a: Where) => {
      const r = await ctx.call<{ ok: boolean; problems: Problem[] }>('POST', `${await draftPath(ctx, a)}/validate`, {});
      return textResult(r.ok ? 'No problems.' : ['Problems to fix:', ...problemLines(r.problems)].join('\n'));
    }),
  });

  add({
    name: 'rebase_draft',
    routes: routes(`POST ${D}/rebase`, `POST ${B}/rebase`),
    description: 'Moves your draft onto the latest version: what only the server changed comes in, what only you changed stays. A file or format changed on both sides is a conflict and nothing moves. For each conflict: `take_server` (format ids or draft paths) takes the server\'s version into your draft (your edit to it is dropped: re-read it and re-apply your change), or `overwrite` keeps your side, only after asking the person. A name in both is refused.',
    input: { ...where, ...sides },
    run: guarded(async (ctx, a: Where & Sides) => {
      const r = await ctx.call<{ conflicts: string[] }>('POST', `${await draftPath(ctx, a)}/rebase`, sidesBody(a));
      return r.conflicts.length > 0 ? errorResult(conflictText(r.conflicts)) : textResult('The draft is on the latest version now.');
    }),
  });

  add({
    name: 'save_draft',
    routes: routes(`POST ${D}/save`, `POST ${B}/save`),
    description: 'Saves your draft as the next version of the creative (shown as «Claude · <person>» with `message`), or the brand files for a brand draft; a draft that changed only work/ files saves them without a new version. Then the draft is deleted and the lock released. It checks first: problems or conflicts refuse and nothing is saved. `take_server` and `overwrite` as in rebase_draft (`overwrite` only after asking the person).',
    input: { ...where, message: z.string().describe('what changed, in a short sentence the team reads in the version list'), ...sides },
    run: guarded(async (ctx, a: Where & Sides & { message: string }) => {
      const r = await ctx.call<{ version?: number; created?: boolean; conflicts?: string[]; problems?: Problem[] }>('POST', `${await draftPath(ctx, a)}/save`, {
        message: a.message, ...sidesBody(a),
      });
      if (r.conflicts) return errorResult(conflictText(r.conflicts));
      if (r.problems) return errorResult(['Not saved. Problems to fix:', ...problemLines(r.problems)].join('\n'));
      if (a.creative === undefined) return textResult('Saved the brand files. The draft is closed.');
      if (r.created === false) return textResult(`Saved the work/ files; no new version was made (no composition changed): the creative stays at v${r.version}. The draft is closed.`);
      return textResult(`Saved as v${r.version}. The draft is closed.`);
    }),
  });

  add({
    name: 'preview_draft',
    routes: routes(`POST ${D}/preview-session`),
    description: 'A link to watch your draft of one format play, as it is now: give it to the person (any browser, no login, valid 30 minutes). The page reads the draft live: after more edits, reloading it shows them. The composition must be valid (validate_draft).',
    input: { workspace: where.workspace, project: where.project, creative: z.string().describe('the creative slug'), format: z.string().describe('the main format id, as in compositions/<format>/') },
    run: async (ctx, a: Where & { creative: string; format: string }) => {
      const s = await ctx.call<PreviewSessionInfo>('POST', `${await draftPath(ctx, a)}/preview-session`, { format: a.format, parentOrigin: ctx.origin });
      return previewLinkResult(ctx, s, `your draft of ${a.creative}, ${a.format}`);
    },
  });

  add({
    name: 'discard_draft',
    routes: routes(`DELETE ${D}`, `DELETE ${B}`),
    description: 'Throws your draft away (nothing of it is saved) and releases the lock.',
    input: where,
    run: async (ctx, a: Where) => {
      await ctx.call('DELETE', await draftPath(ctx, a));
      return textResult('Draft discarded.');
    },
  });
}
