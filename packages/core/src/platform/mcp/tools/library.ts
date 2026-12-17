import type { AssetEntry } from '@motion-studio/shared';
import { z } from 'zod';
import { IMAGE_MAX_SIDE } from '../../../creatives/drafts.ts';
import { jsonResult, projectArg, projectPath, routes, wsArg, type AtProject } from './common.ts';
import { textResult, type AddMcpTool, type McpRawResponse } from './registry.ts';

/**
 * Remote MCP, Task 7 (spec §5.4): the project's library. `assets/` holds the files compositions may use (images, videos,
 * audio, fonts); `references/` the brand's reference images. Files come in through upload_link and import_from_url
 * (files.ts), the paid services and the stock tools; here they are listed, read, described, registered and deleted.
 */

const P = '/api/w/:ws/projects/:slug';
const enc = (file: string) => file.split('/').map(encodeURIComponent).join('/');

/** The most bytes `read_asset` answers as an image or base64. */
export const READ_ASSET_MAX = 5 * 1024 * 1024;

interface ReferenceEntry { file: string; note?: string; useForBrand?: boolean }
const fileArg = z.string().min(1).describe('the file\'s path under assets/ (or references/), as list_assets shows it, e.g. logos/logo.svg');
const kindArg = z.enum(['asset', 'reference']).default('asset').describe("'asset' (default): a file of assets/; 'reference': a brand reference of references/");

const assetLine = (a: AssetEntry) => `- ${a.file}: ${a.kind}${a.width && a.height ? ` ${a.width}×${a.height}` : ''}${a.durationSec ? ` ${a.durationSec}s` : ''}`
  + `${a.description ? `, "${a.description}"` : ''}${a.tags.length ? ` [${a.tags.join(', ')}]` : ''}${a.attribution ? ` (${a.attribution})` : ''}`;

export function registerLibraryTools(add: AddMcpTool): void {
  add({
    name: 'list_assets',
    description: 'The project\'s library: the files of assets/ (kind, size, description, tags), the files there not registered yet, and the brand references (references/).',
    routes: routes(`GET ${P}/assets`, `GET ${P}/references`),
    input: { workspace: wsArg, project: projectArg, kind: z.enum(['image', 'video', 'svg', 'font', 'audio', 'other']).optional().describe('only this kind') },
    run: async (ctx, a: AtProject & { kind?: AssetEntry['kind'] }) => {
      const base = await projectPath(ctx, a);
      const lib = await ctx.call<{ assets: AssetEntry[]; error: string | null; unregistered: string[] }>('GET', `${base}/assets`);
      const refs = await ctx.call<{ references: ReferenceEntry[]; error: string | null }>('GET', `${base}/references`);
      const shown = lib.assets.filter((x) => a.kind === undefined || x.kind === a.kind);
      const lines = [`Library (assets/): ${shown.length} file(s).`, ...shown.map(assetLine)];
      if (lib.error) lines.push(`The library's index cannot be read: ${lib.error}`);
      if (lib.unregistered.length) lines.push('', 'In assets/ but not registered (register_assets adds them):', ...lib.unregistered.map((f) => `- ${f}`));
      if (refs.references.length) lines.push('', 'Brand references (references/):', ...refs.references.map((r) => `- ${r.file}${r.note ? `: ${r.note}` : ''}${r.useForBrand ? ' (used for the brand)' : ''}`));
      return textResult(lines.join('\n'));
    },
  });

  add({
    name: 'read_asset',
    description: `Looks at a library file: an image comes as an image (at most ${IMAGE_MAX_SIDE} px on the long side); any other file as its metadata only. `
      + 'To use a file in a composition, copy it into your draft with copy_from_assets.',
    routes: routes(`GET ${P}/assets`, `GET ${P}/files/*`),
    input: { workspace: wsArg, project: projectArg, file: fileArg },
    run: async (ctx, a: AtProject & { file: string }) => {
      const base = await projectPath(ctx, a);
      const { assets } = await ctx.call<{ assets: AssetEntry[] }>('GET', `${base}/assets`);
      const entry = assets.find((x) => x.file === a.file);
      const meta = entry ?? { file: a.file };
      if (!entry || (entry.kind !== 'image' && entry.kind !== 'svg')) return jsonResult(entry ? `${a.file}: ${entry.kind}.` : `${a.file} is not in the library's index.`, meta);
      const r = await ctx.call<McpRawResponse>('GET', `${base}/files/assets/${enc(a.file)}?max=${IMAGE_MAX_SIDE}`, undefined, { raw: true });
      const type = String(r.headers['content-type'] ?? '').split(';', 1)[0]!.trim();
      if (r.body.length > READ_ASSET_MAX || !/^image\/(png|jpeg|webp|gif|svg\+xml)$/.test(type)) return jsonResult(`${a.file}: ${type || entry.kind}, ${r.body.length} bytes (too large or not viewable here).`, meta);
      if (type === 'image/svg+xml') return jsonResult(`${a.file} (SVG):\n${r.body.toString('utf8')}`, meta);
      return { content: [{ type: 'image', data: r.body.toString('base64'), mimeType: type }, { type: 'text', text: `${a.file}\n${JSON.stringify(meta)}` }] };
    },
  });

  add({
    name: 'update_asset',
    description: 'Changes a library file\'s metadata: `name` renames it (compositions that use it keep their own copy), `description` and `tags` help find it. '
      + 'For a brand reference (`kind: reference`): `note` and `use_for_brand`.',
    routes: routes(`PATCH ${P}/assets/item/*`, `PATCH ${P}/references/item/*`),
    input: {
      workspace: wsArg, project: projectArg, file: fileArg, kind: kindArg,
      name: z.string().min(1).max(200).optional(), description: z.string().max(2000).optional(), tags: z.array(z.string().min(1).max(40)).max(30).optional(),
      note: z.string().max(2000).optional(), use_for_brand: z.boolean().optional(),
    },
    run: async (ctx, a: AtProject & { file: string; kind: 'asset' | 'reference'; name?: string; description?: string; tags?: string[]; note?: string; use_for_brand?: boolean }) => {
      const base = await projectPath(ctx, a);
      if (a.kind === 'reference') {
        const r = await ctx.call('PATCH', `${base}/references/item/${enc(a.file)}`, { ...(a.note !== undefined ? { note: a.note } : {}), ...(a.use_for_brand !== undefined ? { useForBrand: a.use_for_brand } : {}) });
        return jsonResult(`Updated the reference ${a.file}.`, r);
      }
      const body = { ...(a.name !== undefined ? { name: a.name } : {}), ...(a.description !== undefined ? { description: a.description } : {}), ...(a.tags !== undefined ? { tags: a.tags } : {}) };
      const r = await ctx.call('PATCH', `${base}/assets/item/${enc(a.file)}`, body);
      return jsonResult(`Updated ${a.file}.`, r);
    },
  });

  add({
    name: 'delete_asset',
    description: 'Deletes a file from the library (or a brand reference, `kind: reference`). Versions keep their own copies. Ask the person first.',
    routes: routes(`DELETE ${P}/assets/item/*`, `DELETE ${P}/references/item/*`),
    input: { workspace: wsArg, project: projectArg, file: fileArg, kind: kindArg },
    run: async (ctx, a: AtProject & { file: string; kind: 'asset' | 'reference' }) => {
      await ctx.call('DELETE', `${await projectPath(ctx, a)}/${a.kind === 'reference' ? 'references' : 'assets'}/item/${enc(a.file)}`);
      return textResult(`Deleted ${a.kind === 'reference' ? 'references' : 'assets'}/${a.file}.`);
    },
  });

  add({
    name: 'register_assets',
    description: 'Adds files that are already in assets/ but not in the library\'s index (list_assets names them) to the library.',
    routes: routes(`POST ${P}/assets/register`),
    input: { workspace: wsArg, project: projectArg, files: z.array(fileArg).min(1).max(500) },
    run: async (ctx, a: AtProject & { files: string[] }) => {
      const r = await ctx.call<{ assets: AssetEntry[] }>('POST', `${await projectPath(ctx, a)}/assets/register`, { files: a.files });
      return textResult([`Registered ${r.assets.length} file(s):`, ...r.assets.map(assetLine)].join('\n'));
    },
  });
}
