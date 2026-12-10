import type { IncomingMessage, ServerResponse } from 'node:http';
import { stat } from 'node:fs/promises';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { t } from '../i18n.ts';
import { errorReply } from '../server/app.ts';
import { WorkspaceError } from '../workspace-store.ts';
import { AccountError, Accounts } from './accounts.ts';
import { AuditLog } from './audit.ts';
import { registerAuthRoutes, type PlatformContext } from './auth-routes.ts';
import { openPlatformDb } from './db.ts';
import {
  createRateLimit, isTotpRequired, originCheck, PlatformError, readSessionCookie, requireTotpIfNeeded,
} from './guards.ts';
import { WorkspaceAccessError, Workspaces } from './workspaces.ts';

/** The per-workspace core host (Task 7); until then only its presence matters. */
export interface WorkspaceHost {
  forward(workspaceId: string, req: IncomingMessage, res: ServerResponse): Promise<void>;
}

export interface PlatformDeps {
  dataDir: string;
  secretKey: Buffer;
  /** `PLATFORM_ORIGIN`: the only `Origin` accepted on state-changing requests; unset, the request's own `Host`. */
  origin?: string;
  /** `PLATFORM_INSECURE_COOKIES=1`: the session cookie without `Secure` (dev and tests over plain HTTP). */
  insecureCookies?: boolean;
  now?: () => number;
  webDir?: string;
  workspaceHost?: WorkspaceHost;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const pathOf = (url: string) => url.split('?', 1)[0]!;
const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

/**
 * The platform's error responses: `{ code, error }` with the machine code of account, workspace-access and platform errors
 * (the UI branches on it); everything else as the core's `errorReply`.
 */
export function platformErrorReply(error: unknown, req: FastifyRequest, reply: FastifyReply): FastifyReply {
  const send = (status: number, code: string, message: string) => reply.status(status).send({ code, error: message });
  if (error instanceof AccountError) return send(error.status, error.accountCode, error.message);
  if (error instanceof WorkspaceAccessError) return send(error.status, error.accessCode, error.message);
  if (error instanceof PlatformError) {
    if (error.retryAfterSec !== undefined) reply.header('Retry-After', String(error.retryAfterSec));
    return send(error.status, error.platformCode, error.message);
  }
  if (error instanceof WorkspaceError && error.code !== undefined) {
    return send(error.status, error.code, error.message);
  }
  return errorReply(error, req, reply);
}

export async function buildPlatformApp(deps: PlatformDeps): Promise<FastifyInstance> {
  const now = deps.now ?? Date.now;
  const store = openPlatformDb(deps.dataDir);
  const ctx: PlatformContext = {
    store,
    accounts: new Accounts(store, deps.secretKey, now),
    workspaces: new Workspaces(store, deps.dataDir, now),
    audit: new AuditLog(store, now),
    rateLimit: createRateLimit(now),
    now,
    secureCookies: !deps.insecureCookies,
  };

  const app = Fastify({ logger: false });
  app.addHook('onClose', async () => store.close());
  app.setErrorHandler(platformErrorReply);
  app.decorateRequest('platform', null as never);

  app.addHook('onRequest', async (req) => {
    // Any workspace id that is not a UUID: 404 before anything else.
    const path = pathOf(req.url);
    if (path.startsWith('/api/w/')) {
      const id = path.slice('/api/w/'.length).split('/', 1)[0]!;
      if (!UUID.test(id)) throw new PlatformError(404, 'not-found', t().errors.notFound);
    }
  });
  app.addHook('onRequest', originCheck(deps.origin));
  app.addHook('onRequest', async (req) => {
    const raw = readSessionCookie(req.headers.cookie);
    const session = raw ? ctx.accounts.session(raw) : null;
    req.platform = { session, sessionId: session ? raw : null, totpRequired: session ? isTotpRequired(store) : false };
  });
  // Workspace and admin paths need a complete sign-in, whether a route exists there or not (Review Focus 5).
  app.addHook('onRequest', async (req) => {
    const path = pathOf(req.url);
    if (under(path, '/api/w') || under(path, '/api/admin')) requireTotpIfNeeded(req);
  });

  registerAuthRoutes(app, ctx);

  const serveWeb = Boolean(deps.webDir && (await stat(deps.webDir).catch(() => null))?.isDirectory());
  if (serveWeb) await app.register(fastifyStatic, { root: deps.webDir! });
  app.setNotFoundHandler((req, reply) => {
    const path = pathOf(req.url);
    // Past the guards: the workspace forwarder is not mounted yet (Task 7).
    if (under(path, '/api/w') && !deps.workspaceHost) {
      return reply.status(503).send({ code: 'workspaces-unavailable', error: t().platform.workspacesUnavailable });
    }
    if (!serveWeb || path.startsWith('/api/')) return reply.status(404).send({ code: 'not-found', error: t().errors.notFound });
    return reply.sendFile('index.html');
  });

  return app;
}
