import type { LockView } from '@motion-studio/shared';
import { z } from 'zod';
import { jsonResult, projectArg, routes, wsArg, wsPath, type AtProject, type AtWs } from './common.ts';
import { McpToolError, textResult, type AddMcpTool, type McpResult } from './registry.ts';

/**
 * Remote MCP, Task 7 (spec §5.4): the creative locks of a workspace. A lock says who is editing a creative (`@project`: the
 * brand kit) so nobody else changes it meanwhile. The draft tools take and keep it by themselves; these tools list them, take
 * or release one explicitly, and ask a holder for one (or answer such a request). A lock taken here is held `via: 'mcp'`: it
 * lapses after 15 minutes without a call of the person's Claude.
 */

const L = '/api/w/:ws/locks';
const scopeArg = z.string().describe('the creative slug, or @project for the brand kit');
type Target = AtProject & { scope: string };

const lockLine = (l: LockView) => `- ${l.project}/${l.scope}: ${l.holder.name}${l.via === 'mcp' ? ' (via Claude)' : l.via === 'plugin' ? ' (via plugin)' : ''}`
  + `, since ${new Date(l.since).toISOString()}${l.agentRunning ? ', the server\'s agent is running' : ''}`
  + `${l.takeover ? `; ${l.takeover.name} asked for it at ${new Date(l.takeover.askedAt).toISOString()}` : ''}`;

/** A lock held by someone else (423 `locked`): who holds it, and what to do. */
function heldBy(e: unknown, scope: string): McpResult | null {
  if (!(e instanceof McpToolError) || e.code !== 'locked') return null;
  const lock = (e.details as { lock?: LockView } | undefined)?.lock;
  if (!lock) return null;
  return textResult(`${lock.holder.name} is editing ${scope} and holds its lock: ask them with request_takeover, or wait.\n${JSON.stringify(lock)}`);
}

export function registerLockTools(add: AddMcpTool): void {
  const target = { workspace: wsArg, project: projectArg, scope: scopeArg };
  add({
    name: 'list_locks',
    description: 'Who is editing what in a workspace (`project`: only that project): each lock\'s creative, holder, since when, and any pending takeover request.',
    routes: routes(`GET ${L}`),
    input: { workspace: wsArg, project: projectArg.optional() },
    run: async (ctx, a: AtWs & { project?: string }) => {
      const all = await ctx.call<LockView[]>('GET', `${await wsPath(ctx, a)}/locks`);
      const shown = all.filter((l) => a.project === undefined || l.project === a.project);
      return textResult(shown.length ? shown.map(lockLine).join('\n') : 'Nobody is editing anything right now.');
    },
  });

  add({
    name: 'lock',
    description: 'Takes the lock on a creative (or @project) for the person, so nobody else changes it meanwhile. The draft tools do this by themselves; '
      + 'the lock lapses after 15 minutes without a call.',
    routes: routes(`POST ${L}`),
    input: target,
    run: async (ctx, a: Target) => {
      try {
        const l = await ctx.call<LockView>('POST', `${await wsPath(ctx, a)}/locks`, { project: a.project, scope: a.scope });
        return jsonResult(`You hold the lock on ${l.scope}.`, l);
      } catch (e) {
        const r = heldBy(e, a.scope);
        if (r) return { ...r, isError: true };
        throw e;
      }
    },
  });

  add({
    name: 'unlock',
    description: 'Releases the person\'s lock on a creative (or @project), so colleagues can edit it.',
    routes: routes(`DELETE ${L}`),
    input: target,
    run: async (ctx, a: Target) => {
      await ctx.call('DELETE', `${await wsPath(ctx, a)}/locks`, { project: a.project, scope: a.scope });
      return textResult(`Released the lock on ${a.scope}.`);
    },
  });

  add({
    name: 'request_takeover',
    description: 'Asks the holder of a lock for it. A free lock is taken at once; one idle for 10 minutes passes at once; otherwise the holder is asked, '
      + 'and with no answer in 2 minutes it passes to the person. Never while the server\'s agent works on it.',
    routes: routes(`POST ${L}/takeover`),
    input: target,
    run: async (ctx, a: Target) => {
      const l = await ctx.call<LockView>('POST', `${await wsPath(ctx, a)}/locks/takeover`, { project: a.project, scope: a.scope });
      const mine = l.holder.userId === ctx.user.id;
      return jsonResult(mine ? `You hold the lock on ${a.scope} now.` : `Asked ${l.holder.name} for ${a.scope}: they can give it or keep it; with no answer in 2 minutes it passes to you (call request_takeover again then).`, l);
    },
  });

  add({
    name: 'answer_takeover',
    description: 'Answers a colleague who asked for a lock the person holds: `give: true` hands it over, false keeps it. Ask the person first.',
    routes: routes(`POST ${L}/takeover/answer`),
    input: { ...target, give: z.boolean() },
    run: async (ctx, a: Target & { give: boolean }) => {
      const l = await ctx.call<LockView | null>('POST', `${await wsPath(ctx, a)}/locks/takeover/answer`, { project: a.project, scope: a.scope, give: a.give });
      return jsonResult(a.give ? `Gave the lock on ${a.scope}${l ? ` to ${l.holder.name}` : ''}.` : `Kept the lock on ${a.scope}.`, l);
    },
  });
}
