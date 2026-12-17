import type { BrandOverview } from '@motion-studio/shared';
import { z } from 'zod';
import { jsonResult, projectArg, projectPath, routes, wsArg, type AtProject } from './common.ts';
import { textResult, type AddMcpTool } from './registry.ts';

/**
 * Remote MCP, Task 7 (spec §5.4): the project's brand. Read the brand kit and guidelines here; change them in a brand draft
 * (open_brand_draft, under the project's `@project` lock). `fonts_fetch` adds a Google Fonts family to the library and the kit.
 */

const P = '/api/w/:ws/projects/:slug';

export function registerBrandTools(add: AddMcpTool): void {
  add({
    name: 'get_brand',
    description: 'The project\'s brand kit (colors, fonts, logos, tone, dos and don\'ts) and its guidelines text. To change them, open_brand_draft.',
    routes: routes(`GET ${P}/brand`),
    input: { workspace: wsArg, project: projectArg },
    run: async (ctx, a: AtProject) => {
      const b = await ctx.call<BrandOverview>('GET', `${await projectPath(ctx, a)}/brand`);
      return textResult([
        b.kitError ? `The brand kit cannot be read: ${b.kitError}` : 'Brand kit (brand/brand-kit.json):',
        JSON.stringify(b.kit),
        '',
        'Guidelines (brand/guidelines.md):',
        b.guidelines || '(none yet)',
      ].join('\n'));
    },
  });

  add({
    name: 'fonts_fetch',
    description: 'Downloads a Google Fonts family into the project\'s library and adds it to the brand kit (free). Then a composition can use it.',
    routes: routes(`POST ${P}/brand/fonts/google`),
    input: {
      workspace: wsArg, project: projectArg, family: z.string().min(1).max(60),
      weights: z.array(z.number().int().min(100).max(900)).min(1).max(9).optional().describe('default 400 and 700'), italic: z.boolean().optional(),
    },
    run: async (ctx, a: AtProject & { family: string; weights?: number[]; italic?: boolean }) => {
      const r = await ctx.call<{ files: string[]; updated: boolean }>('POST', `${await projectPath(ctx, a)}/brand/fonts/google`, {
        family: a.family, weights: a.weights ?? [400, 700], italic: a.italic ?? false, role: 'other',
      });
      return jsonResult(`${r.updated ? 'Updated' : 'Added'} ${a.family} in the brand kit.`, { files: r.files });
    },
  });
}
