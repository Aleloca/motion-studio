import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  lockAnswerSchema, lockHeartbeatSchema, lockTargetSchema, type LockView, type PlatformActor,
} from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { parseBody, type PlatformContext } from './auth-routes.ts';
import { LockError, type CreativeLocks } from './creative-locks.ts';
import { actingRole, PlatformError, pluginVia, requireTotpIfNeeded } from './guards.ts';

/**
 * Server phase 4, Task 8 (spec §11): the creative and project locks of a workspace, for members, workspace admins and
 * server admins. Viewers may only read them (GET, Task 9) and get 403 `role` on the rest (they never take a lock), strangers 404. A lock held by someone else answers 423
 * `locked` with the holder's view (`lock`), so the page can say who edits and since when. A take, heartbeat or takeover on a
 * project that does not exist (deleted meanwhile) answers 404 `not-found`.
 */
export function registerLockRoutes(
  scope: FastifyInstance, ctx: PlatformContext, locks: CreativeLocks,
  /** 404 unless the project exists: a take, heartbeat or takeover never creates a lock row for a deleted project. */
  assertProject: (ws: string, project: string) => Promise<void>,
): void {
  const reader = (req: FastifyRequest, id: string) => {
    const s = requireTotpIfNeeded(req);
    const role = ctx.workspaces.roleOf(s.user, id);
    if (role === null) throw new PlatformError(404, 'not-found', t().errors.notFound);
    try { ctx.workspaces.get(id); } catch { throw new PlatformError(404, 'not-found', t().errors.notFound); }
    return { s, role };
  };
  const editor = (req: FastifyRequest, id: string): PlatformActor => {
    const { s, role } = reader(req, id);
    if (role === 'viewer' && !s.user.isAdmin) throw new PlatformError(403, 'role', t().platform.roleTooLow);
    return { userId: s.user.id, label: s.user.email, role: actingRole(req, role), ...pluginVia(req) };
  };
  const answer = <T>(reply: FastifyReply, fn: () => T): T | FastifyReply => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof LockError) return reply.status(423).send({ code: err.platformCode, error: err.message, lock: err.lock });
      throw err;
    }
  };
  type Req = { Params: { id: string } };

  // Task 9: a viewer may read the locks (who edits what, as the workspace socket already tells them), never take one.
  scope.get<Req>('/:id/locks', async (req): Promise<LockView[]> => {
    reader(req, req.params.id);
    return locks.list(req.params.id);
  });

  scope.post<Req>('/:id/locks', async (req, reply) => {
    const user = editor(req, req.params.id);
    const { project, scope: s } = parseBody(lockTargetSchema, req.body);
    await assertProject(req.params.id, project);
    return answer(reply, () => locks.acquire(req.params.id, project, s, user));
  });

  scope.post<Req>('/:id/locks/heartbeat', async (req, reply) => {
    const user = editor(req, req.params.id);
    const { project, scope: s, active } = parseBody(lockHeartbeatSchema, req.body);
    await assertProject(req.params.id, project);
    return answer(reply, () => locks.heartbeat(req.params.id, project, s, user, active));
  });

  scope.delete<Req>('/:id/locks', async (req) => {
    const user = editor(req, req.params.id);
    const { project, scope: s } = parseBody(lockTargetSchema, req.body);
    locks.release(req.params.id, project, s, user);
    return { ok: true };
  });

  scope.post<Req>('/:id/locks/takeover', async (req) => {
    const user = editor(req, req.params.id);
    const { project, scope: s } = parseBody(lockTargetSchema, req.body);
    await assertProject(req.params.id, project);
    return locks.requestTakeover(req.params.id, project, s, user);
  });

  scope.post<Req>('/:id/locks/takeover/answer', async (req) => {
    const user = editor(req, req.params.id);
    const { project, scope: s, give } = parseBody(lockAnswerSchema, req.body);
    return locks.answerTakeover(req.params.id, project, s, user, give);
  });
}
