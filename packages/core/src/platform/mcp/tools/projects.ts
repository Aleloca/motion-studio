import type { ProjectDetail, ProjectIntegrity, RecentCreative } from '@motion-studio/shared';
import { z } from 'zod';
import { jsonResult, projectArg, projectPath, routes, wsArg, wsPath, type AtProject, type AtWs } from './common.ts';
import { textResult, type AddMcpTool } from './registry.ts';

/**
 * Remote MCP, Task 7 (spec §5.4): projects. Create, read and update a project (name, description, icon), its integrity
 * state (files changed outside Motion Studio) and the workspace's recent creatives. Archive and delete stay in the app.
 */

const P = '/api/w/:ws/projects/:slug';

export function registerProjectTools(add: AddMcpTool): void {
  add({
    name: 'create_project',
    description: 'Creates a project in a workspace (members and admins). Its slug, which the other tools take, comes from the name.',
    routes: routes('POST /api/w/:ws/projects'),
    input: { workspace: wsArg, name: z.string().min(1).max(200), description: z.string().max(2000).optional() },
    run: async (ctx, a: AtWs & { name: string; description?: string }) => {
      const p = await ctx.call<ProjectDetail>('POST', `${await wsPath(ctx, a)}/projects`, { name: a.name, ...(a.description !== undefined ? { description: a.description } : {}) });
      return jsonResult(`Created project ${p.project.name} (project ${p.slug}).`, { slug: p.slug, project: p.project });
    },
  });

  add({
    name: 'get_project',
    description: 'A project\'s name, description, icon and settings.',
    routes: routes(`GET ${P}`),
    input: { workspace: wsArg, project: projectArg },
    run: async (ctx, a: AtProject) => {
      const p = await ctx.call<ProjectDetail>('GET', await projectPath(ctx, a));
      return jsonResult(`Project ${p.project.name} (project ${p.slug}).`, { slug: p.slug, project: p.project, icon: p.icon ?? null });
    },
  });

  add({
    name: 'update_project',
    description: 'Changes a project\'s name, description or icon (`icon`: an Assets image path such as `logos/mark.png`, `initials`, or null for the automatic one). Only the fields given change.',
    routes: routes(`PUT ${P}`),
    input: {
      workspace: wsArg, project: projectArg, name: z.string().min(1).max(200).optional(), description: z.string().max(2000).optional(),
      icon: z.union([z.string().min(1), z.null()]).optional().describe('an Assets image (its path under assets/), `initials`, or null for the automatic icon'),
    },
    run: async (ctx, a: AtProject & { name?: string; description?: string; icon?: string | null }) => {
      const body = {
        ...(a.name !== undefined ? { name: a.name } : {}), ...(a.description !== undefined ? { description: a.description } : {}),
        ...(a.icon !== undefined ? { icon: a.icon === null || a.icon === 'initials' ? a.icon : { asset: a.icon } } : {}),
      };
      const p = await ctx.call<ProjectDetail>('PUT', await projectPath(ctx, a), body);
      return jsonResult(`Updated project ${p.slug}.`, { slug: p.slug, project: p.project, icon: p.icon ?? null });
    },
  });

  add({
    name: 'get_integrity',
    description: 'Whether a project is quarantined because protected files changed outside Motion Studio (the list of files), and any git problem. '
      + 'Accept the changes with accept_integrity only after the person confirms they made them.',
    routes: routes(`GET ${P}/integrity`),
    input: { workspace: wsArg, project: projectArg },
    run: async (ctx, a: AtProject) => {
      const v = await ctx.call<ProjectIntegrity>('GET', `${await projectPath(ctx, a)}/integrity`);
      const head = v.gitProblem ? `Git problem (it cannot be accepted, only fixed): ${v.gitProblem}`
        : v.quarantined ? `${a.project} is quarantined: ${v.files.length} protected file(s) changed outside Motion Studio.` : `${a.project} is not quarantined.`;
      return jsonResult(head, v);
    },
  });

  add({
    name: 'accept_integrity',
    description: 'Lifts a project\'s quarantine: the person accepts the listed changes as their own. Pass the `token` get_integrity answered; '
      + 'call it only after the person confirms. Refused when the files changed since, or while a git problem remains.',
    routes: routes(`POST ${P}/integrity/accept`),
    input: { workspace: wsArg, project: projectArg, token: z.string().regex(/^[0-9a-f]{64}$/) },
    run: async (ctx, a: AtProject & { token: string }) => {
      await ctx.call('POST', `${await projectPath(ctx, a)}/integrity/accept`, { token: a.token });
      return textResult(`Accepted: ${a.project} is no longer quarantined.`);
    },
  });

  add({
    name: 'recent_creatives',
    description: 'The most recently changed creatives of a workspace, across its projects (up to 12).',
    routes: routes('GET /api/w/:ws/recent-creatives'),
    input: { workspace: wsArg, limit: z.number().int().min(1).max(12).optional() },
    run: async (ctx, a: AtWs & { limit?: number }) => {
      const list = await ctx.call<RecentCreative[]>('GET', `${await wsPath(ctx, a)}/recent-creatives?limit=${a.limit ?? 6}`);
      const rows = list.map((c) => `- ${c.title} (creative ${c.slug}, project ${c.project.slug}), ${c.status}, updated ${c.updatedAt}`);
      return textResult(rows.length ? rows.join('\n') : 'No creatives yet.');
    },
  });
}
