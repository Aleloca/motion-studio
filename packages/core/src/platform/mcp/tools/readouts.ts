import type { BudgetView } from '@motion-studio/shared';
import { z } from 'zod';
import { jsonResult, routes, wsArg, wsPath, type AtWs } from './common.ts';
import type { AddMcpTool } from './registry.ts';

/**
 * Remote MCP, Task 7 (spec §5.4): read-outs of a workspace: its monthly budgets and spend (every member reads them; only
 * an admin changes them, in the app), its usage report, and the render engine's state.
 */

export function registerReadoutTools(add: AddMcpTool): void {
  add({
    name: 'get_budget',
    description: 'The workspace\'s monthly budget per paid provider and what was spent this month. Before a paid call, the estimate already warns from 80%.',
    routes: routes('GET /api/w/:ws/budget'),
    input: { workspace: wsArg },
    run: async (ctx, a: AtWs) => jsonResult('The workspace\'s budgets and this month\'s spend (USD).', await ctx.call<BudgetView>('GET', `${await wsPath(ctx, a)}/budget`)),
  });

  add({
    name: 'get_usage',
    description: 'The workspace\'s usage report (Claude and the paid services, by project), for a date range (default: this month). Dates as YYYY-MM-DD.',
    routes: routes('GET /api/w/:ws/usage'),
    input: {
      workspace: wsArg, from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      project: z.string().optional().describe('only this project'),
    },
    run: async (ctx, a: AtWs & { from?: string; to?: string; project?: string }) => {
      const q = new URLSearchParams({ ...(a.from ? { from: a.from } : {}), ...(a.to ? { to: a.to } : {}), ...(a.project ? { project: a.project } : {}) });
      return jsonResult('Usage report.', await ctx.call('GET', `${await wsPath(ctx, a)}/usage${q.size ? `?${q}` : ''}`));
    },
  });

  add({
    name: 'render_engine_status',
    description: 'Whether the server can render (its browser engine and FFmpeg). Rendering, exports and previews of videos need it.',
    routes: routes('GET /api/w/:ws/render-engine'),
    input: { workspace: wsArg },
    run: async (ctx, a: AtWs) => jsonResult('The render engine.', await ctx.call('GET', `${await wsPath(ctx, a)}/render-engine`)),
  });
}
