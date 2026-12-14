import type { FastifyInstance, FastifyRequest } from 'fastify';
import { budgetCapsSchema, type BudgetView } from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { parseBody, type PlatformContext } from './auth-routes.ts';
import type { Budgets } from './budgets.ts';
import { PlatformError, pluginVia, requireTotpIfNeeded } from './guards.ts';

/**
 * `GET/PUT /api/w/:id/budget` (spec §2.7, §16), run by the platform itself. Every member reads the caps and the month's
 * spend (plan call: everyone sees the spend); only a workspace administrator (or a server administrator) changes the caps.
 * Strangers to the workspace get 404, like every other workspace route.
 */
export function registerBudgetRoutes(scope: FastifyInstance, ctx: PlatformContext, budgets: Budgets): void {
  const roleIn = (req: FastifyRequest, id: string) => {
    const s = requireTotpIfNeeded(req);
    const role = ctx.workspaces.roleOf(s.user, id);
    if (role === null) throw new PlatformError(404, 'not-found', t().errors.notFound);
    ctx.workspaces.get(id);
    return { s, role };
  };

  scope.get<{ Params: { id: string } }>('/:id/budget', async (req): Promise<BudgetView> => {
    roleIn(req, req.params.id);
    return budgets.view(req.params.id);
  });

  scope.put<{ Params: { id: string } }>('/:id/budget', async (req): Promise<BudgetView> => {
    const { s, role } = roleIn(req, req.params.id);
    if (role !== 'admin' && role !== 'server-admin') throw new PlatformError(403, 'role', t().platform.roleRequired);
    const caps = parseBody(budgetCapsSchema, req.body);
    budgets.setCaps(req.params.id, caps, { userId: s.user.id, label: s.user.email, ip: req.ip, ...pluginVia(req) });
    return budgets.view(req.params.id);
  });
}
