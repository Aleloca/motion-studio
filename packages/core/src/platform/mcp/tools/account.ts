import type { MeResponse, ProjectListItem } from '@motion-studio/shared';
import { z } from 'zod';
import { GUIDE_TOPICS, guideText, schemaSections, type GuideTopic } from '../instructions.ts';
import { errorResult, McpToolError, textResult, type AddMcpTool, type McpContext } from './registry.ts';

type MeWorkspace = MeResponse['workspaces'][number];

const me = (ctx: McpContext) => ctx.call<MeResponse>('GET', '/api/auth/me');

/** `wanted` by id or name (any case); none: an error naming the person's workspaces. */
export function pickWorkspace(workspaces: MeWorkspace[], wanted: string): MeWorkspace | string {
  const w = workspaces.find((x) => x.id === wanted || x.name.toLowerCase() === wanted.toLowerCase());
  return w ?? `No workspace "${wanted}". Yours: ${workspaces.map((x) => x.name).join(', ') || 'none'}.`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The workspace's id: as given when it is one, else looked up by name among the person's (none: 404 naming theirs). */
export async function workspaceId(ctx: McpContext, wanted: string): Promise<string> {
  if (UUID.test(wanted)) return wanted;
  const w = pickWorkspace((await me(ctx)).workspaces, wanted);
  if (typeof w === 'string') throw new McpToolError(404, 'not-found', w);
  return w.id;
}

/** Remote MCP, Task 3: who the tools act for, their projects, and the guide (spec §5.3). */
export function registerAccountTools(add: AddMcpTool): void {
  add({
    name: 'whoami',
    routes: ['GET /api/auth/me'],
    description: 'Who you act for on this Motion Studio server: the person\'s name and email, and every workspace they belong to with their role there (admin, member or viewer; a viewer can only read).',
    input: {},
    run: async (ctx) => {
      const m = await me(ctx);
      const lines = [`Signed in to ${ctx.origin} as ${m.user.name || m.user.email} (${m.user.email}), through ${ctx.clientName}.`, '', 'Workspaces:'];
      if (!m.workspaces.length) lines.push('- none yet: ask a workspace admin to add you.');
      for (const w of m.workspaces) lines.push(`- ${w.name} (workspace ${w.id}): ${w.role}${w.role === 'viewer' ? ' (read only)' : ''}`);
      return textResult(lines.join('\n'));
    },
  });

  add({
    name: 'list_projects',
    routes: ['GET /api/auth/me', 'GET /api/w/:ws/projects'],
    description: 'The projects of every workspace the person belongs to (or of one: `workspace`, its name or id), with the person\'s role in each workspace. Other tools take the workspace id and the project slug listed here.',
    input: { workspace: z.string().optional().describe('workspace name or id; omitted: every workspace') },
    run: async (ctx, { workspace }: { workspace?: string }) => {
      const m = await me(ctx);
      let workspaces = m.workspaces;
      if (workspace !== undefined) {
        const picked = pickWorkspace(m.workspaces, workspace);
        if (typeof picked === 'string') return errorResult(picked);
        workspaces = [picked];
      }
      if (!workspaces.length) return textResult('You belong to no workspace yet: ask a workspace admin to add you.');
      const sections: string[] = [];
      for (const w of workspaces) {
        const projects = await ctx.call<ProjectListItem[]>('GET', `/api/w/${encodeURIComponent(w.id)}/projects`);
        const rows = projects.map((p) => (p.ok ? `- ${p.project.name} (project ${p.slug})` : `- ${p.slug}: cannot be read (${p.error})`));
        sections.push([`${w.name} (workspace ${w.id}, ${w.role}):`, ...(rows.length ? rows : ['- no projects yet'])].join('\n'));
      }
      return textResult(sections.join('\n\n'));
    },
  });

  add({
    name: 'guide',
    routes: [],
    description: 'How to work with Motion Studio. Call it first with topic `start`. `contract`: the composition contract, to read before writing a composition. `schema`: the JSON Schema of composition.json, by `section` (without one: the list of sections). `review`: the client review loop. `paid`: the paid-service protocol (never confirm a paid call by yourself).',
    input: {
      topic: z.enum(GUIDE_TOPICS),
      section: z.string().optional().describe('with topic `schema`: the section to read (`root` or a definition name)'),
    },
    run: async (_ctx, { topic, section }: { topic: GuideTopic; section?: string }) => {
      const text = guideText(topic, topic === 'schema' ? section : undefined);
      if (text === null) return errorResult(`No schema section "${section}". Sections: ${schemaSections().join(', ')}.`);
      return textResult(text);
    },
  });
}
