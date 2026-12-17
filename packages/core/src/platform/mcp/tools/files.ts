import type { AssetEntry } from '@motion-studio/shared';
import { z } from 'zod';
import type { ReceivedFile } from '../upload-links.ts';
import { workspaceId } from './account.ts';
import { routes } from './common.ts';
import { McpToolError, textResult, type AddMcpTool, type McpContext } from './registry.ts';

/**
 * Remote MCP, Task 6 (spec §5.7): files into a project's library. The person's own files come through an upload link
 * (`/u/<token>`: a page in their browser, or `curl -F` from Claude Code), checked with `upload_status`; a file already
 * online comes with `import_from_url`. Both are the library's uploads (registered, committed, in the app at once).
 */

type At = { workspace: string; project: string };
const at = {
  workspace: z.string().describe('the workspace id (or name), from list_projects'),
  project: z.string().describe('the project slug, from list_projects'),
};
const scope = z.enum(['library', 'reference']).default('library')
  .describe("'library' (default): the project's library; 'reference': a reference for a brief, kept out of the library's list");

/** The project's platform path. */
async function projectPath(ctx: McpContext, a: At): Promise<string> {
  return `/api/w/${encodeURIComponent(await workspaceId(ctx, a.workspace))}/projects/${encodeURIComponent(a.project)}`;
}

/** The token of an upload link given as its URL (`…/u/<token>`) or as the token itself. */
function tokenOf(link: string): string {
  const m = /(?:^|\/u\/)([A-Za-z0-9_-]{43})\/?(?:[?#].*)?$/.exec(link.trim());
  if (!m) throw new McpToolError(400, 'invalid-request', 'Give the upload link upload_link returned (…/u/<token>).');
  return m[1]!;
}

export function registerFileTools(add: AddMcpTool): void {
  add({
    name: 'upload_link',
    routes: routes('POST /api/w/:ws/projects/:slug/upload-links'),
    description: 'A link to send files into the project. When the file is in your own environment (a file attached to the chat, a local path), send it yourself: '
      + '`curl -F file=@<path> <url>` (one -F per file). If the network refuses this server\'s domain, tell the person its name, that they can allow it in claude.ai under '
      + 'Settings → Capabilities, and give them the link: opened in a browser it shows a file picker. Valid 15 minutes, up to 50 files of 200 MB each. '
      + 'Then call upload_status to see what arrived.',
    input: { ...at, scope },
    run: async (ctx, a: At & { scope: 'library' | 'reference' }) => {
      const r = await ctx.call<{ token: string; expiresAt: number }>('POST', `${await projectPath(ctx, a)}/upload-links`, { scope: a.scope });
      const link = { url: `${ctx.origin}/u/${r.token}`, expiresAt: new Date(r.expiresAt).toISOString() };
      return textResult([
        `Upload link for ${a.project} (${a.scope}), until ${link.expiresAt}. If you have the file, send it yourself with curl -F file=@<path>; otherwise give the link to the person (any browser, no login).`,
        `If your network refuses ${new URL(ctx.origin).hostname}, give the person the link and tell them that ${new URL(ctx.origin).hostname} can be allowed in claude.ai under Settings → Capabilities.`,
        JSON.stringify(link),
      ].join('\n'));
    },
  });

  add({
    name: 'upload_status',
    routes: routes('GET /api/w/:ws/projects/:slug/upload-links/:token'),
    description: 'The files an upload link (from upload_link) has received so far: their names, sizes and project paths (assets/…).',
    input: { ...at, link: z.string().describe('the upload link (its URL)') },
    run: async (ctx, a: At & { link: string }) => {
      const r = await ctx.call<{ files: ReceivedFile[]; expiresAt: number; ended: boolean }>(
        'GET', `${await projectPath(ctx, a)}/upload-links/${encodeURIComponent(tokenOf(a.link))}`,
      );
      const head = r.files.length ? `${r.files.length} file(s) received.` : 'Nothing received yet.';
      const tail = r.ended ? ' The link has ended: ask for a new one with upload_link to send more.' : ` The link takes files until ${new Date(r.expiresAt).toISOString()}.`;
      return textResult([`${head}${tail}`, JSON.stringify({ files: r.files })].join('\n'));
    },
  });

  add({
    name: 'import_from_url',
    routes: routes('POST /api/w/:ws/projects/:slug/assets/import-url'),
    description: 'Stores a file that is already online (an http(s) address) into the project, as an upload: at most 200 MB; '
      + 'addresses of private networks are refused.',
    input: { ...at, url: z.string().describe('the file\'s http(s) address'), scope },
    run: async (ctx, a: At & { url: string; scope: 'library' | 'reference' }) => {
      const r = await ctx.call<{ asset: AssetEntry }>('POST', `${await projectPath(ctx, a)}/assets/import-url`, { url: a.url, scope: a.scope });
      return textResult([`Stored as assets/${r.asset.file} (${a.scope}).`, JSON.stringify({ asset: r.asset })].join('\n'));
    },
  });
}
