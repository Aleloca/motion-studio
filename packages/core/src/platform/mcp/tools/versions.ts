import type { CreativeDetail, EditorCompositionView, PreviewSessionInfo, VersionEntry } from '@motion-studio/shared';
import { z } from 'zod';
import { detailView } from './creatives.ts';
import { creativeArg, creativePath, jsonResult, previewLinkResult, projectArg, routes, wsArg, type AtCreative } from './common.ts';
import { textResult, type AddMcpTool, type McpContext } from './registry.ts';

/**
 * Remote MCP (spec §5.4, §5.6): a creative's saved versions. List them, read one format's composition (paged), restore an
 * older one (restart from it), duplicate a format instance, and `preview_version`: a link on the platform origin (`/p/<token>`)
 * that plays one format of a saved version, like the app's player.
 */

const C = '/api/w/:ws/projects/:slug/creatives/:c';
const V = `${C}/versions/:n`;

/** The most characters `read_version` answers at once. */
export const READ_PAGE_CHARS = 40_000;

const versionArg = z.number().int().min(1).describe('the version number (v<N>)');

/** The platform path of a creative's version `n`. */
async function versionPath(ctx: McpContext, a: AtCreative, n: number): Promise<string> {
  return `${await creativePath(ctx, a)}/versions/${n}`;
}

export function registerVersionTools(add: AddMcpTool): void {
  add({
    name: 'list_versions',
    description: 'A creative\'s versions, newest last: number, who made it (agent, editor, mcp = a person\'s Claude, local), when, the request, and the formats it holds.',
    routes: routes(`GET ${C}`),
    input: { workspace: wsArg, project: projectArg, creative: creativeArg },
    run: async (ctx, a: AtCreative) => {
      const d = await ctx.call<CreativeDetail>('GET', await creativePath(ctx, a));
      const { versions } = detailView(d);
      return jsonResult(versions.length ? `${a.creative} has ${versions.length} version(s).` : `${a.creative} has no version yet.`, versions);
    },
  });

  add({
    name: 'read_version',
    description: 'Reads one format\'s composition.json of a saved version, as JSON text, in pages of 40 000 characters: '
      + 'call again with the `offset` the answer gives until it says it is the end. To change it, use open_draft instead.',
    routes: routes(`GET ${V}/compositions/:format`),
    input: {
      workspace: wsArg, project: projectArg, creative: creativeArg, version: versionArg, format: z.string().describe('the format id'),
      offset: z.number().int().min(0).optional().describe('the character to start from (default 0)'),
    },
    run: async (ctx, a: AtCreative & { version: number; format: string; offset?: number }) => {
      const v = await ctx.call<EditorCompositionView>('GET', `${await versionPath(ctx, a, a.version)}/compositions/${encodeURIComponent(a.format)}`);
      const text = JSON.stringify(v.composition, null, 2);
      const from = Math.min(a.offset ?? 0, text.length);
      const to = Math.min(text.length, from + READ_PAGE_CHARS);
      const follows = v.primaryFormat !== v.format ? ` (${v.format} follows ${v.primaryFormat}: this is the primary's composition)` : '';
      const tail = to < text.length ? `Characters ${from}–${to} of ${text.length}: call again with offset ${to} for the rest.` : `Characters ${from}–${to} of ${text.length}: the end.`;
      const files = from === 0 && v.files.length ? `\nIts files: ${v.files.map((f) => `${f.path} (${f.size} bytes)`).join(', ')}` : '';
      return textResult(`v${v.n} ${v.format}${follows}. ${tail}${files}\n${text.slice(from, to)}`);
    },
  });

  add({
    name: 'restore_version',
    description: 'The app\'s «Restart from here»: the creative\'s work/ files go back to those of version N, and its next generation builds on vN '
      + '(no version is added or deleted). Only for a version the server\'s agent made. Ask the person first.',
    routes: routes(`POST ${V}/restore`),
    input: { workspace: wsArg, project: projectArg, creative: creativeArg, version: versionArg },
    run: async (ctx, a: AtCreative & { version: number }) => {
      await ctx.call('POST', `${await versionPath(ctx, a, a.version)}/restore`);
      return textResult(`${a.creative} restarts from v${a.version}: its work/ files are v${a.version}'s again.`);
    },
  });

  add({
    name: 'duplicate_format',
    description: 'Adds a second instance of a format to the creative (e.g. instagram-post-1x1@2), copied from that format in a saved version, as a new version. '
      + '`label` names the new instance in the app.',
    routes: routes(`POST ${V}/duplicate-format`),
    input: {
      workspace: wsArg, project: projectArg, creative: creativeArg, version: versionArg,
      format: z.string().describe('the format id (instance) to copy'), label: z.string().min(1).max(60).optional(),
    },
    run: async (ctx, a: AtCreative & { version: number; format: string; label?: string }) => {
      const r = await ctx.call<{ version: VersionEntry; instanceId: string }>('POST', `${await versionPath(ctx, a, a.version)}/duplicate-format`, {
        instanceId: a.format, ...(a.label !== undefined ? { label: a.label } : {}),
      });
      return textResult(`Added ${r.instanceId} (a copy of ${a.format} from v${a.version}) in v${r.version.n}.`);
    },
  });

  add({
    name: 'preview_version',
    description: 'A link to watch one format of a saved version play: give it to the person (any browser, no login, valid 30 minutes).',
    routes: routes(`POST ${V}/preview-session`),
    input: { workspace: wsArg, project: projectArg, creative: creativeArg, version: versionArg, format: z.string().describe('the format id') },
    run: async (ctx, a: AtCreative & { version: number; format: string }) => {
      const s = await ctx.call<PreviewSessionInfo>('POST', `${await versionPath(ctx, a, a.version)}/preview-session`, { format: a.format, parentOrigin: ctx.origin, link: true });
      return previewLinkResult(ctx, s, `v${a.version} of ${a.creative}, ${s.format}`);
    },
  });
}
