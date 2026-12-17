import type { PreviewSessionInfo } from '@motion-studio/shared';
import { z } from 'zod';
import { workspaceId } from './account.ts';
import { previewLinkResult } from './drafts.ts';
import type { AddMcpTool, McpContext } from './registry.ts';

/**
 * Remote MCP (spec §5.6, and Task 7's version tools): a creative's saved versions. `preview_version` answers a link on the
 * platform origin (`/p/<token>`) that plays one format of a saved version, like the app's player.
 */

type At = { workspace: string; project: string; creative: string };

/** The platform path of a creative's version `n`. */
async function versionPath(ctx: McpContext, a: At, n: number): Promise<string> {
  const ws = encodeURIComponent(await workspaceId(ctx, a.workspace));
  return `/api/w/${ws}/projects/${encodeURIComponent(a.project)}/creatives/${encodeURIComponent(a.creative)}/versions/${n}`;
}

export function registerVersionTools(add: AddMcpTool): void {
  add({
    name: 'preview_version',
    description: 'A link to watch one format of a saved version play: give it to the person (any browser, no login, valid 30 minutes).',
    input: {
      workspace: z.string().describe('the workspace id (or name), from list_projects'),
      project: z.string().describe('the project slug, from list_projects'),
      creative: z.string().describe('the creative slug'),
      version: z.number().int().min(1).describe('the version number (v<N>)'),
      format: z.string().describe('the format id'),
    },
    run: async (ctx, a: At & { version: number; format: string }) => {
      const s = await ctx.call<PreviewSessionInfo>('POST', `${await versionPath(ctx, a, a.version)}/preview-session`, { format: a.format, parentOrigin: ctx.origin, link: true });
      return previewLinkResult(ctx, s, `v${a.version} of ${a.creative}, ${s.format}`);
    },
  });
}
