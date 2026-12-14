import { z } from 'zod';
import type { RegisterTool } from '../index.ts';
import { keeperFor, lockHolder } from '../lock-keeper.ts';
import { linkedProject } from './projects.ts';

export function registerLockTools(registerTool: RegisterTool): void {
  registerTool(
    'lock',
    {
      title: 'Lock a creative',
      description:
        'Take the lock on a creative of this folder\'s project before editing it, so nobody else changes it meanwhile (the app shows you as its editor). The lock is kept while this Claude Code session is open; it expires 2 minutes after the session closes. A successful push releases the locks of the creatives it versioned. Pass `@project` to lock the brand kit.',
      inputSchema: { creative: z.string().describe('the creative\'s slug, or @project'), project_dir: z.string().optional() },
    },
    async ({ creative, project_dir }) => {
      const { root, link, api } = await linkedProject(project_dir);
      const keeper = keeperFor(root, api, link);
      try {
        const view = await keeper.hold(creative.trim());
        return [`You hold the lock on ${view.scope}. It is kept while this session is open; unlock it when you are done (a push of a new version releases it).`, ...keeper.drainNotes()].join('\n');
      } catch (e) {
        const who = lockHolder(e);
        if (who) return `${who} is editing ${creative} and holds its lock: ask them in the app, or wait.`;
        throw e;
      }
    },
  );

  registerTool(
    'unlock',
    {
      title: 'Unlock a creative',
      description: 'Let go of the lock on a creative (or @project) taken with lock, so others can edit it.',
      inputSchema: { creative: z.string().describe('the creative\'s slug, or @project'), project_dir: z.string().optional() },
    },
    async ({ creative, project_dir }) => {
      const { root, link, api } = await linkedProject(project_dir);
      const keeper = keeperFor(root, api, link);
      await keeper.release(creative.trim());
      return [`Released the lock on ${creative.trim()}.`, ...keeper.drainNotes()].join('\n');
    },
  );
}
