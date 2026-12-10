import type { IncomingMessage, ServerResponse } from 'node:http';
import { stat } from 'node:fs/promises';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { t } from '../i18n.ts';
import { CodedError, WorkspaceError } from '../workspace-store.ts';
import { AccountError, Accounts } from './accounts.ts';
import { registerAdminRoutes, registerWorkspaceAdminRoutes } from './admin-routes.ts';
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

/** Registers routes inside a guarded scope (its prefix already applied). */
export type ScopeRoutes = (scope: FastifyInstance, ctx: PlatformContext) => void | Promise<void>;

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
  /** Routes mounted behind the guards of `/api/w` and `/api/admin` (later tasks; tests). */
  routes?: { workspace?: ScopeRoutes; admin?: ScopeRoutes };
  /** Where unexpected errors are reported (default `console.error`); clients only get `{ code: 'internal' }`. */
  logError?: (err: unknown) => void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const pathOf = (url: string) => url.split('?', 1)[0]!;

/**
 * The workspace id of a `/api/w/...` request as the router binds it: the raw third path segment (up to the next raw `/`),
 * percent-decoded on its own, so an encoded `/` stays inside the id (and fails the UUID rule). 400 when it does not decode.
 */
function workspaceIdOf(req: FastifyRequest): string {
  const raw = pathOf(req.url).split('/')[3] ?? '';
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new PlatformError(400, 'invalid-request', t().platform.invalidRequest);
  }
}

const notFound = () => new PlatformError(404, 'not-found', t().errors.notFound);

/**
 * The platform's error responses, always `{ code, error }`: the machine code of account, workspace-access, platform and
 * coded errors (the UI branches on it); Fastify's own 4xx as `invalid-request`; anything else logged and sent as `internal`,
 * without its message (no SQL or crypto detail reaches a client).
 */
export function platformErrorReply(logError: (err: unknown) => void) {
  return (error: unknown, _req: FastifyRequest, reply: FastifyReply): FastifyReply => {
    const send = (status: number, code: string, message: string) => reply.status(status).send({ code, error: message });
    if (error instanceof AccountError) return send(error.status, error.accountCode, error.message);
    if (error instanceof WorkspaceAccessError) return send(error.status, error.accessCode, error.message);
    if (error instanceof PlatformError || error instanceof CodedError) {
      if (error.retryAfterSec !== undefined) reply.header('Retry-After', String(error.retryAfterSec));
      return send(error.status, error instanceof PlatformError ? error.platformCode : error.apiCode, error.message);
    }
    if (error instanceof WorkspaceError && error.status < 500) return send(error.status, error.code ?? 'invalid-request', error.message);
    const status = (error as { statusCode?: unknown } | null)?.statusCode;
    if (!(error instanceof WorkspaceError) && typeof status === 'number' && status >= 400 && status < 500) {
      return send(status, 'invalid-request', t().platform.invalidRequest);
    }
    logError(error);
    return send(500, 'internal', t().platform.internal);
  };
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

  const onError = platformErrorReply(deps.logError ?? ((err) => console.error(err)));
  // `frameworkErrors`: a URL that does not decode is answered by the router itself; it gets the same `{ code, error }` shape.
  const app = Fastify({ logger: false, frameworkErrors: (err, req, reply) => { onError(err, req, reply); } });
  app.addHook('onClose', async () => store.close());
  app.setErrorHandler(onError);
  app.decorateRequest('platform', null as never);

  app.addHook('onRequest', originCheck(deps.origin));
  app.addHook('onRequest', async (req) => {
    const raw = readSessionCookie(req.headers.cookie);
    const session = raw ? ctx.accounts.session(raw) : null;
    req.platform = { session, sessionId: session ? raw : null, totpRequired: session ? isTotpRequired(store) : false };
  });

  registerAuthRoutes(app, ctx);

  // Workspace and admin paths need a complete sign-in, whether a route exists there or not (Review Focus 5). The guards are
  // hooks of encapsulated scopes, so they follow the router's match (percent-encoded paths included), not a URL string test;
  // each scope's not-found handler keeps unmatched paths inside the scope, behind its hooks.
  await app.register(async (scope) => {
    scope.addHook('onRequest', async (req) => {
      // Any workspace id that is not a UUID: 404 before the guards.
      if (!UUID.test(workspaceIdOf(req))) throw notFound();
      requireTotpIfNeeded(req);
    });
    // Tripwire: whatever the path parsing above, a handler never sees an `:id` that is not a UUID.
    scope.addHook('preHandler', async (req) => {
      const id = (req.params as { id?: unknown } | undefined)?.id;
      if (id !== undefined && (typeof id !== 'string' || !UUID.test(id))) throw notFound();
    });
    registerWorkspaceAdminRoutes(scope, ctx, deps.origin);
    await deps.routes?.workspace?.(scope, ctx);
    // Past the guards: the workspace forwarder is not mounted yet (Task 7).
    scope.setNotFoundHandler((_req, reply) => deps.workspaceHost
      ? reply.status(404).send({ code: 'not-found', error: t().errors.notFound })
      : reply.status(503).send({ code: 'workspaces-unavailable', error: t().platform.workspacesUnavailable }));
  }, { prefix: '/api/w' });

  await app.register(async (scope) => {
    scope.addHook('onRequest', async (req) => { requireTotpIfNeeded(req); });
    registerAdminRoutes(scope, ctx, deps.origin);
    await deps.routes?.admin?.(scope, ctx);
    scope.setNotFoundHandler((_req, reply) => reply.status(404).send({ code: 'not-found', error: t().errors.notFound }));
  }, { prefix: '/api/admin' });

  const serveWeb = Boolean(deps.webDir && (await stat(deps.webDir).catch(() => null))?.isDirectory());
  // `wildcard: false`: one route per built file, so no catch-all GET route shadows the guarded scopes' not-found handlers.
  if (serveWeb) await app.register(fastifyStatic, { root: deps.webDir!, wildcard: false });
  app.setNotFoundHandler((req, reply) => {
    if (!serveWeb || pathOf(req.url).startsWith('/api/')) return reply.status(404).send({ code: 'not-found', error: t().errors.notFound });
    return reply.sendFile('index.html');
  });

  return app;
}
