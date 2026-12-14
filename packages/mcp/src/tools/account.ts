import type { MeResponse, ProjectListItem } from '@motion-studio/shared';
import { z } from 'zod';
import { Api } from '../client.ts';
import { normalizeServer, projectRoot, readCredentials, readProjectLink } from '../config.ts';
import type { RegisterTool } from '../index.ts';
import { beginLogin, pendingLogin } from '../login.ts';

type MeWorkspace = MeResponse['workspaces'][number];

/** How long the login tool waits for the browser before answering with the link (the flow goes on in the background). */
const LOGIN_WAIT_MS = 120_000;

export function pickWorkspace(me: MeResponse, wanted: string): MeWorkspace {
  const w = me.workspaces.find((x) => x.id === wanted || x.name.toLowerCase() === wanted.toLowerCase());
  if (!w) throw new Error(`No workspace "${wanted}". Yours: ${me.workspaces.map((x) => x.name).join(', ') || 'none'}.`);
  if (w.role === 'viewer') throw new Error(`You are a viewer in "${w.name}": viewers cannot work on it from Claude Code.`);
  return w;
}

export function registerAccountTools(registerTool: RegisterTool): void {
  registerTool(
    'login',
    {
      title: 'Sign in to Motion Studio',
      description:
        'Sign in to a Motion Studio server through the browser (you approve it there with a fresh two-factor code). Needed once per computer, and again when the sign-in is revoked, expires or 2FA is turned off; afterwards every tool acts as you. `server` is the server address, e.g. motion.example.com (defaults to the last one used).',
      inputSchema: { server: z.string().optional() },
    },
    async ({ server: s }) => {
      const target = s ? normalizeServer(s) : (pendingLogin()?.server ?? (await readCredentials()).default);
      if (!target) throw new Error('Which Motion Studio server? Pass `server`, its address (e.g. motion.example.com).');
      const login = await beginLogin(target);
      const result = await Promise.race([login.done, new Promise<undefined>((r) => setTimeout(() => r(undefined), LOGIN_WAIT_MS).unref())]);
      if (!result) {
        return `I opened the browser to sign in to ${target}. Finish there (sign in if asked, then enter a fresh 2FA code and approve); the login completes by itself.\nIf the browser didn't open, open this link:\n${login.url}`;
      }
      return `Signed in to ${result.server} as ${result.name || result.email} (${result.email}).`;
    },
  );

  registerTool(
    'whoami',
    {
      title: 'Motion Studio account',
      description: 'The server you are signed in to, your email, your workspaces with your role in each, and the project this folder is linked to.',
      inputSchema: { project_dir: z.string().optional() },
    },
    async ({ project_dir }) => {
      const link = await readProjectLink(projectRoot(project_dir));
      const api = await Api.connect(link?.server);
      const me = await api.request<MeResponse>('GET', '/api/auth/me');
      const lines = [`Signed in to ${api.server} as ${me.user.name || me.user.email} (${me.user.email}).`, '', 'Workspaces:'];
      if (!me.workspaces.length) lines.push('- none yet: ask a workspace admin to add you.');
      for (const w of me.workspaces) {
        lines.push(`- ${w.name} (id ${w.id}): ${w.role}${w.role === 'viewer' ? ' (viewers cannot work from Claude Code)' : ''}`);
      }
      lines.push('', link ? `This folder is linked to project "${link.name ?? link.project}" (${link.project}) in workspace ${link.workspaceId}.` : 'This folder is not linked to a Motion Studio project.');
      return lines.join('\n');
    },
  );

  registerTool(
    'list_projects',
    {
      title: 'List Motion Studio projects',
      description: 'The projects of one workspace, or of every workspace where you are not a viewer.',
      inputSchema: { workspace: z.string().optional().describe('workspace name or id'), project_dir: z.string().optional() },
    },
    async ({ workspace, project_dir }) => {
      // A linked folder works with its own server; otherwise the default sign-in.
      const api = await Api.connect((await readProjectLink(projectRoot(project_dir)))?.server);
      const me = await api.request<MeResponse>('GET', '/api/auth/me');
      const workspaces = workspace ? [pickWorkspace(me, workspace)] : me.workspaces.filter((w) => w.role !== 'viewer');
      if (!workspaces.length) return 'You have no workspace you can work on from Claude Code (none, or only as a viewer).';
      const sections: string[] = [];
      for (const w of workspaces) {
        const projects = await api.request<ProjectListItem[]>('GET', `/api/w/${encodeURIComponent(w.id)}/projects`);
        const rows = projects.map((p) => (p.ok ? `- ${p.project.name} (project ${p.slug})` : `- ${p.slug}: cannot be read (${p.error})`));
        sections.push([`${w.name} (workspace ${w.id}, ${w.role}):`, ...(rows.length ? rows : ['- no projects yet'])].join('\n'));
      }
      return sections.join('\n\n');
    },
  );
}
