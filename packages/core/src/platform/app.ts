import { STATUS_CODES, type IncomingMessage } from 'node:http';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import type { PlatformActor, User } from '@motion-studio/shared';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { CompositionServer } from '../compositions/composition-server.ts';
import { t } from '../i18n.ts';
import { CodedError, WorkspaceError } from '../workspace-store.ts';
import { AccountError, Accounts } from './accounts.ts';
import { registerAdminRoutes, registerWorkspaceAdminRoutes } from './admin-routes.ts';
import { AuditLog, auditActorOf } from './audit.ts';
import { registerAuthRoutes, type PlatformContext } from './auth-routes.ts';
import { mcpMayReach } from './mcp/allow-list.ts';
import { createMcpCaller, MCP_INTERNAL_HEADER, mcpInternalSignIn } from './mcp/caller.ts';
import { McpConnections, MCP_RESOURCE_PATH } from './mcp/connections.ts';
import { registerMcpEndpoint } from './mcp/endpoint.ts';
import { registerPreviewLinks, registerTransferLinks, registerUploadLinkRoutes, setDownloadKey } from './mcp/links.ts';
import { registerVideoLinks, setVideoLinkKey } from './mcp/video-links.ts';
import { UploadLinks } from './mcp/upload-links.ts';
import { fetchClientMetadata, OAuthClients } from './mcp/oauth-clients.ts';
import { registerOAuthServerRoutes } from './mcp/oauth-server-routes.ts';
import type { AddMcpTool } from './mcp/tools/registry.ts';
import { WhisperAdmin, registerWhisperRoutes, type WhisperAdminDeps } from './whisper-admin.ts';
import { registerBudgetRoutes } from './budget-routes.ts';
import { registerLockRoutes } from './lock-routes.ts';
import { ReviewMediaSigner } from './review-media.ts';
import { registerReviewPublicRoutes } from './review-public-routes.ts';
import { registerReviewRoutes } from './review-routes.ts';
import { registerQueueLimitAdminRoutes, registerQueueLimitWorkspaceRoutes } from './queue-limit-routes.ts';
import { registerPreviewForward } from './preview-forward.ts';
import type { ServerJobGate } from './server-job-gate.ts';
import { registerClaudeAccountAdminRoutes, registerClaudeAccountWorkspaceRoutes } from './claude-account-routes.ts';
import { ClaudeAccounts, type ClaudeAccountsOptions } from './claude-accounts.ts';
import { registerServiceClientRoutes } from './svc/client-routes.ts';
import { createSvcCaller, SVC_INTERNAL_HEADER, svcInternalSignIn } from './svc/caller.ts';
import { recordSvcExportOutcome } from './svc/export-files.ts';
import { clientActor, ServiceClients, type ServiceClientRow } from './svc/clients.ts';
import { registerSvcFacade, SVC_PREFIX } from './svc/facade.ts';
import { svcLogError } from './svc/log.ts';
import { SvcIdempotency } from './svc/idempotency.ts';
import { DownloadArea } from '../creatives/download-area.ts';
import { ServiceObjects } from './svc/objects.ts';
import { SvcPurges } from './svc/purges.ts';
import type { PurgeStep } from '../purge/purge.ts';
import { jobEventProducer, startWebhookWorker, SvcOutbox } from './svc/webhooks.ts';
import './svc/routes-projects.ts'; // registers the service API's project routes (before the façade is built)
import './svc/routes-creatives.ts'; // and its creatives, turns, jobs and usage routes
import './svc/routes-export.ts'; // and its export route
import './svc/routes-purge.ts'; // and its true deletion routes
import { llmLimitsFromEnv, type LlmLimits } from './svc/routes-llm.ts'; // and /llm
import { LlmCalls } from './svc/llm-calls.ts';
import { WorkspaceVault } from './workspace-vault.ts';
import { anthropic as anthropicModule, makeAnthropic } from '../providers/llm/anthropic.ts';
import { gemini as geminiModule, makeGemini } from '../providers/llm/gemini.ts';
import { makeOpenAi, openai as openaiModule } from '../providers/llm/openai.ts';
import type { LlmModule, LlmProvider } from '../providers/llm/types.ts';
import type { LookupFn, Transport } from '../providers/safe-fetch.ts';
import { Budgets } from './budgets.ts';
import { registerCodebaseRoutes } from './codebase-routes.ts';
import { CodebaseStore, type CodebaseStoreOptions } from './codebases.ts';
import { randomToken } from './crypto.ts';
import { openPlatformDb, type PlatformDb } from './db.ts';
import { registerImportRoutes } from './import-routes.ts';
import {
  createRateLimit, isTotpRequired, originAllowed, originCheck, PLUGIN_TOKEN_PREFIX, PlatformError,
  pluginWorkspaceActor, readBearer, readSessionCookie, requestActor, requireTotpIfNeeded, totpRefusal,
} from './guards.ts';
import type { StorageService } from './storage/storage-service.ts';
import { registerTrashRoutes } from './trash-routes.ts';
import type { SafeFetchDeps } from '../providers/safe-fetch.ts';
import type { WorkspaceHost } from './workspace-host.ts';
import { DOWNLOAD_ROUTES } from '../server/download-routes.ts';
import { WorkspaceAccessError, Workspaces } from './workspaces.ts';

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
  /** The per-workspace cores; absent, `/api/w/*` past the platform's own routes answers 503 `workspaces-unavailable`. Closed with the platform. */
  workspaceHost?: WorkspaceHost;
  /** Routes mounted behind the guards of `/api/w` and `/api/admin` (later tasks; tests). */
  routes?: { workspace?: ScopeRoutes; admin?: ScopeRoutes };
  /** Where unexpected errors are reported (default `console.error`); clients only get `{ code: 'internal' }`. */
  logError?: (err: unknown) => void;
  /** Where the service API's errors are written, as sanitized lines (class, code, stack frames; never a message): default `console.error`. */
  svcLog?: (line: string) => void;
  /** The platform database, already open (the entry point reads its settings first); absent, opened here. Closed with the app. */
  store?: PlatformDb;
  /**
   * `PLATFORM_TRUST_PROXY`: Fastify's `trustProxy` as the reverse proxies' addresses and CIDRs (comma-separated), so
   * `req.ip` (rate limits, audit, sessions) is the client's behind them. Default off: `X-Forwarded-For` is ignored.
   */
  trustProxy?: string | false;
  /**
   * The workspaces' budgets: one instance with the cores' paid gate, so the reservations in flight are shared. Default: the
   * workspace host's, else one of its own.
   */
  budgets?: Budgets;
  /** The server's Whisper (program on the PATH, models in `<dataDir>/whisper/`); the seams are for tests (no real download or program). */
  whisper?: WhisperAdminDeps;
  /**
   * The workspaces' git credentials and codebases (`<dataDir>/workspaces/<id>/codebases/`): the store itself (shared with
   * the workspace cores), or the options of one built here (seams for tests: git runner, host resolver, `file://` URLs).
   */
  codebases?: CodebaseStore | CodebaseStoreOptions;
  /** The bucket mirror (server phase 3): flushed (at most 50 s) and stopped when the platform closes, after the cores. */
  storage?: StorageService;
  /** Where operational lines go (what the storage flush left pending). Default `console.log`. */
  log?: (line: string) => void;
  /**
   * The server's Claude accounts (server phase 4): the one instance the entry point made (shared with the agent runs), or
   * the options of one built here (tests inject `verify`: no test calls the real CLI).
   */
  claudeAccounts?: ClaudeAccounts | Omit<ClaudeAccountsOptions, 'audit'>;
  /**
   * Server phase 4, Task 7: the server's one queue gate (its limits are what the queue-limit routes change). Default: the
   * workspace host's, else one made here on the store. Closed with the platform.
   */
  jobGate?: ServerJobGate;
  /**
   * Server phase 6: the live previews' origin (`PREVIEW_ORIGIN`, read when a request comes) and the one composition server
   * every workspace core mints on. A request whose `Host` is that origin's goes to the composition server and nowhere else.
   * Absent: no forwarding, and `/api/server-info` names no preview origin (tests).
   */
  preview?: { origin: () => string; server: () => Promise<CompositionServer> };
  /** How a connector's Client ID Metadata Document is fetched (default: the safe fetch of oauth-clients.ts; tests stub it). */
  fetchClientMetadata?: (url: string) => Promise<unknown>;
  /** More remote MCP tool modules, beside the platform's own (tests). */
  mcpExtraTools?: Array<(add: AddMcpTool) => void>;
  /**
   * Service API webhooks (spec §8): the safe fetch's seams, the worker's interval and the pending jobs' sweep interval (tests;
   * default the real network, 5 s and 30 s).
   */
  webhooks?: { fetch?: SafeFetchDeps; intervalMs?: number; sweepMs?: number };
  /** Service API, test seam: after each step of each purge (a test makes one throw, as a crash would). */
  purgeAfterStep?: (step: PurgeStep) => Promise<void>;
  /** Service API, test seam: the wait before a purge answers 202 (default 30 s). */
  purgeWaitMs?: number;
  /** Service API, test seam: the first backoff before the sweep retries a failed purge (default 30 s). */
  purgeRetryBaseMs?: number;
  /**
   * Service API `/llm`, seams for tests: the provider modules (default: the real Gemini, Anthropic and OpenAI modules on `fetch`), the
   * fetch, the safe download's transport and lookup (the `url` parts), and limits over those of the environment.
   */
  llm?: {
    modules?: Partial<Record<LlmProvider, LlmModule>>; fetch?: typeof fetch;
    download?: { transport?: Transport; lookup?: LookupFn }; limits?: Partial<LlmLimits>;
  };
}

/** The server's version: the root `package.json`'s `version`, read once ('0.0.0' when it has none). */
function readServerVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version !== '' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}
let serverVersion: string | null = null;

/** How long closing waits for the bucket (the dev entry point cuts a close that hangs after 60 s). */
const FLUSH_TIMEOUT_MS = 50_000;

/** The routes of the `/api/w` scope that forward to a workspace's core (the only ones a service client's call may reach). */
const FORWARDING_ROUTES = new Set(['/api/w/:id', '/api/w/:id/*']);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const pathOf = (url: string) => url.split('?', 1)[0]!;

/** The service API's paths: their own key check, no cookie and no Origin check (svc/facade.ts). */
const isSvcPath = (url: string) => { const p = pathOf(url); return p === SVC_PREFIX || p.startsWith(`${SVC_PREFIX}/`); };

/** The paths only the guarded scopes may serve (see the `onRoute` tripwire). */
const GUARDED_PATH = /^\/api\/(?:w|admin)(?:\/|$)/;
/** Set on the two guarded scope instances; their child plugins see it through the prototype Fastify gives them. */
const GUARDED = Symbol('platform.guardedScope');
const markGuarded = (scope: FastifyInstance) => { (scope as { [GUARDED]?: boolean })[GUARDED] = true; };

/**
 * The web UI's own paths (client-side routes): a GET there that matches no file answers `index.html`. The agent bridge's
 * `/w/<id>/api/…` is never one of them, nor anything under `/api/`.
 */
const SPA_PATH = /^\/(?:|w\/[^/]+(?:\/.*)?|invite\/.*|account(?:\/.*)?|admin(?:\/.*)?)$/;
export function isSpaPath(path: string): boolean {
  return SPA_PATH.test(path) && !/^\/w\/[^/]+\/api(?:\/|$)/.test(path);
}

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

/** Route params that are credentials (e.g. a preview session's `:token`): never written to the audit. */
const SECRET_PARAM = /token|secret/i;
const redactParams = (params: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(params).map(([k, v]) => [k, SECRET_PARAM.test(k) ? '[redacted]' : v]));

/** Every method a workspace core may serve; HEAD listed so Fastify does not add its own. */
const FORWARDED_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

/** Leaves the body stream untouched: the workspace core reads and parses it itself (JSON, multipart, raw uploads). */
const passBodyThrough = (_req: unknown, _payload: unknown, done: (err: Error | null, body?: unknown) => void) => done(null);

const LOOPBACK_ADDRESS = /^(127(?:\.\d{1,3}){3}|::1|::ffff:127(?:\.\d{1,3}){3})$/;

/** The user's role in a workspace that exists, or 404 (unknown workspace and stranger alike). */
function workspaceActor(ctx: PlatformContext, user: User, id: string): PlatformActor {
  const role = ctx.workspaces.roleOf(user, id);
  if (role === null) throw notFound();
  try { ctx.workspaces.get(id); } catch { throw notFound(); }
  return { userId: user.id, label: user.email, role };
}

/** Answers a refused WebSocket upgrade with a plain HTTP response (`{ code, error }`) and closes the socket. */
function refuseUpgrade(socket: Duplex, status: number, code: string, message: string): void {
  const body = JSON.stringify({ code, error: message });
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\n`
    + `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    () => socket.destroy(),
  );
}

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

/**
 * 0.3.0 (spec §5.10): the local plugin's quarantine repositories (`<dataDir>/plugin-git/`) are no longer used. The first
 * start that finds them deletes them, and says so; a failure is logged and left for the next start.
 */
export function retirePluginGit(dataDir: string, log: (line: string) => void): void {
  const dir = join(dataDir, 'plugin-git');
  if (!existsSync(dir)) return;
  try {
    rmSync(dir, { recursive: true, force: true });
    log(`plugin: the retired plugin's git repositories (${dir}) were deleted`);
  } catch (err) {
    log(`plugin: the retired plugin's git repositories (${dir}) could not be deleted: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function buildPlatformApp(deps: PlatformDeps): Promise<FastifyInstance> {
  const now = deps.now ?? Date.now;
  const store = deps.store ?? openPlatformDb(deps.dataDir);
  retirePluginGit(deps.dataDir, deps.log ?? ((line: string) => console.log(line)));
  // Workspaces and memberships live only in the database: a change asks for a backup soon (no-op with storage off or held).
  const backupSoon = () => deps.storage?.scheduleBackup();
  const ctx: PlatformContext = {
    store,
    accounts: new Accounts(store, deps.secretKey, now, backupSoon),
    workspaces: new Workspaces(store, deps.dataDir, now, backupSoon),
    audit: new AuditLog(store, now),
    mcpConnections: new McpConnections(store, now),
    rateLimit: createRateLimit(now),
    now,
    secureCookies: !deps.insecureCookies,
    ...(deps.workspaceHost ? { closeSocketsOf: deps.workspaceHost.closeSocketsOf.bind(deps.workspaceHost) } : {}),
    ...(deps.workspaceHost ? { releaseLocksOf: (userId: string, workspaceId?: string) => deps.workspaceHost?.locks.releaseAllOf(userId, workspaceId) } : {}),
  };
  const host = deps.workspaceHost;
  const whisper = new WhisperAdmin(deps.dataDir, ctx.audit, deps.whisper);
  const budgets = deps.budgets ?? host?.budgets ?? new Budgets(store, ctx.audit, now);
  // A codebase that changed changes its workspace's root unit (server phase 3): the mirror is told.
  const codebaseOpts = deps.codebases instanceof CodebaseStore ? null : deps.codebases;
  const codebases = deps.codebases instanceof CodebaseStore
    ? deps.codebases
    : new CodebaseStore(store, deps.secretKey, deps.dataDir, ctx.audit, {
      now, ...codebaseOpts,
      onChanged: (ws) => {
        codebaseOpts?.onChanged?.(ws);
        deps.storage?.markDirty(join(deps.dataDir, 'workspaces', ws));
      },
    });

  // The accounts live only in the database: a change asks for a backup soon, like workspaces and members.
  const claudeOpts = deps.claudeAccounts instanceof ClaudeAccounts ? null : deps.claudeAccounts;
  const claudeAccounts = deps.claudeAccounts instanceof ClaudeAccounts
    ? deps.claudeAccounts
    : new ClaudeAccounts(store, deps.secretKey, deps.dataDir, {
      now, ...claudeOpts, audit: ctx.audit, onChanged: () => { claudeOpts?.onChanged?.(); backupSoon(); },
    });

  // The platforms that call the service API with their own key (keys and webhook secrets live only in the database).
  const serviceClients = new ServiceClients(store.db, deps.secretKey, now, backupSoon);
  const serviceObjects = new ServiceObjects(store.db, now);
  // Service API (spec §8): the events waiting for the clients' webhooks.
  const svcOutbox = new SvcOutbox(store.db, now);
  const workspaceExists = (id: string) => { try { ctx.workspaces.get(id); return true; } catch { return false; } };
  const downloadsOf = (id: string) => new DownloadArea(join(deps.dataDir, 'downloads', id), now);

  // The queue limits (spec §17): the gate the cores wait at, the one the routes change. Final review B1-M4: only a gate the
  // cores really wait at (the deps' or the host's); without one the limit routes are not registered (no limits that
  // nothing enforces).
  const jobGate: ServerJobGate | null = deps.jobGate ?? host?.jobGate ?? null;

  const logError = deps.logError ?? ((err: unknown) => console.error(err));
  // Service API (spec §7): true deletion of the clients' assets, creatives and projects (recoverable jobs).
  const svcPurges = new SvcPurges({
    dataDir: deps.dataDir, objects: serviceObjects, outbox: svcOutbox, db: store.db, audit: ctx.audit, host: host ?? null,
    storage: deps.storage ?? null, downloads: downloadsOf, logError, ...(deps.purgeAfterStep ? { afterStep: deps.purgeAfterStep } : {}),
    ...(deps.purgeWaitMs !== undefined ? { waitMs: deps.purgeWaitMs } : {}),
    ...(deps.purgeRetryBaseMs !== undefined ? { retryBaseMs: deps.purgeRetryBaseMs } : {}),
  });
  const onError = platformErrorReply(logError);
  // `frameworkErrors`: a URL that does not decode is answered by the router itself (before any hook); it gets the same
  // `{ code, error }` shape, except on the preview host, which the platform never answers with its own: a bare 400 there.
  const isPreviewHost = (host: string | undefined) => deps.preview !== undefined && host?.toLowerCase() === new URL(deps.preview.origin()).host.toLowerCase();
  // Decision 2245: a file name in a route parameter may be long (Fastify's default, 100 characters, answers 414).
  // `requestTimeout` and `connectionTimeout` 0 (Fastify's defaults, set on purpose): no server cut of its own, since a `/llm`
  // call with audio may last 600 s and has its own deadline.
  const app = Fastify({
    maxParamLength: 2048, requestTimeout: 0, connectionTimeout: 0,
    logger: false, ...(deps.trustProxy ? { trustProxy: deps.trustProxy } : {}),
    frameworkErrors: (err, req, reply) => {
      if (!isPreviewHost(req.headers.host)) { onError(err, req, reply); return; }
      reply.hijack();
      reply.raw.writeHead(400, { 'content-length': '0' });
      reply.raw.end();
    },
  });
  app.addHook('onClose', async () => store.close());
  // After the cores have closed (preClose): what they last wrote goes to the bucket before the process exits.
  const storage = deps.storage;
  if (storage) {
    const log = deps.log ?? ((line: string) => console.log(line));
    app.addHook('onClose', async () => {
      try {
        if (!storage.status().configured) return;
        const { pending } = await storage.flush(FLUSH_TIMEOUT_MS);
        log(`storage: flushed on close, ${pending} ${pending === 1 ? 'unit' : 'units'} still pending`);
        // The database last (onClose runs last-added first: the store closes after this hook).
        await storage.backupOnClose();
      } finally { storage.close(); }
    });
  }
  // Service API webhooks: before the cores close, the jobs still waiting for their final cost stop waiting (they stay pending:
  // the next start's sweep writes their events; a job the cores cut on the way out reads interrupted) and the deliveries in
  // flight are given up (still due after a restart).
  const webhooksClosing = new AbortController();
  const webhookWorker = startWebhookWorker({ outbox: svcOutbox, clients: serviceClients, fetch: deps.webhooks?.fetch ?? {}, now, ...(deps.webhooks?.intervalMs ? { intervalMs: deps.webhooks.intervalMs } : {}) });
  app.addHook('preClose', async () => { webhooksClosing.abort(); await webhookWorker.stop(); });
  // The cores first (they cancel their jobs and close their sockets), so the platform's server is not held open by them.
  if (host) app.addHook('preClose', async () => host.close());
  // After the cores (their queues have let go of it): the reset timer stops.
  if (jobGate) app.addHook('preClose', async () => jobGate.close());
  // Syncs in progress are stopped (their staging folders removed) before the database closes.
  app.addHook('preClose', async () => codebases.close());
  app.setErrorHandler(onError);
  app.decorateRequest('platform', null as never);

  // Tripwire: a route under `/api/w` or `/api/admin` registered anywhere but inside the two guarded scopes (or their child
  // plugins, which inherit the mark) would skip the sign-in and role guards: registering it throws, so the build fails.
  // Hooks of the root are inherited by every instance created after this line, which is all of them.
  app.addHook('onRoute', function tripwire(this: FastifyInstance, route) {
    if (GUARDED_PATH.test(route.url) && !(this as { [GUARDED]?: boolean })[GUARDED]) {
      throw new Error(`${route.method} ${route.url}: a route under /api/w or /api/admin must be registered inside its guarded scope`);
    }
  });

  // First of the root's `onRequest` hooks: a preview request never reaches the platform's own (cookie, origin, routes).
  const preview = deps.preview;
  const previewHost = preview ? () => new URL(preview.origin()).host : null;
  if (preview && previewHost) registerPreviewForward(app, { previewHost, server: preview.server });
  // The service API is called by servers with a key, never by a browser with a cookie: no Origin check there.
  const checkOrigin = originCheck(deps.origin);
  app.addHook('onRequest', async (req, reply) => { if (!isSvcPath(req.url)) await checkOrigin(req, reply); });
  // Remote MCP: the secret of the tools' in-process calls (caller.ts), made here and never logged nor sent anywhere.
  const mcpSecret = randomToken();
  // Service API: the same for the façade's in-process calls (svc/caller.ts).
  const svcSecret = randomToken();
  const liveClient = (id: string): ServiceClientRow | null => {
    const c = serviceClients.get(id);
    return c && c.revokedAt === null && workspaceExists(c.workspaceId) ? c : null;
  };
  app.addHook('onRequest', async (req) => {
    req.platform = { session: null, sessionId: null, totpRequired: false, plugin: null, service: null };
    const internal = req.headers[MCP_INTERNAL_HEADER];
    const svcInternal = req.headers[SVC_INTERNAL_HEADER];
    if (internal !== undefined && svcInternal !== undefined) throw new PlatformError(401, 'signed-out', t().platform.signedOut);
    // A service API route's in-process call: signed in as the client (re-checked live), with no session. The `/api/w` scope
    // lets it reach its own workspace's core and nothing else; every other route needs a person and refuses it.
    if (svcInternal !== undefined) {
      req.platform.service = svcInternalSignIn(req, svcInternal, svcSecret, liveClient);
      return;
    }
    // The service API checks its own key (Bearer mss_...): no cookie session there, ever.
    if (isSvcPath(req.url)) return;
    // A remote MCP tool's in-process call: signed in as the connection's person (re-checked live), and only where the
    // allow-list lets the tools go, for admins too. The header from anywhere else is refused (401).
    if (internal !== undefined) {
      const { user, connectionId, clientName } = mcpInternalSignIn(req, internal, mcpSecret, ctx.mcpConnections);
      if (!mcpMayReach(req.method, pathOf(req.url))) throw new PlatformError(403, 'mcp-not-allowed', t().platform.mcpNotAllowed);
      req.platform = {
        session: { userId: user.id, user, totpVerified: true, expiresAt: now() + 60_000 }, sessionId: null,
        totpRequired: isTotpRequired(store), plugin: { tokenId: connectionId, tokenName: clientName, via: 'mcp' }, service: null,
      };
      return;
    }
    // A Bearer token signs in nowhere but the MCP endpoint, which checks whatever token it is sent by itself (a bad one gets
    // its 401 with the metadata pointer). WebSocket upgrades never come here: they take the cookie alone.
    const bearer = readBearer(req.headers.authorization);
    if (bearer !== undefined) {
      if (pathOf(req.url) === MCP_RESOURCE_PATH) return;
      if (/^ms[ar]_/.test(bearer)) throw new PlatformError(403, 'connector-not-allowed', t().platform.connectorNotAllowed);
      // 0.3.0 (spec §5.10): the local plugin's tokens all ended; its Claude Code adds the connector instead. Any other
      // token signs in nowhere (as before: a Bearer header always won over the cookie).
      if (bearer.startsWith(PLUGIN_TOKEN_PREFIX)) throw new PlatformError(401, 'plugin-retired', t().platform.pluginRetired);
      throw new PlatformError(401, 'signed-out', t().platform.signedOut);
    }
    const raw = readSessionCookie(req.headers.cookie);
    const session = raw ? ctx.accounts.session(raw) : null;
    req.platform = { session, sessionId: session ? raw : null, totpRequired: session ? isTotpRequired(store) : false, plugin: null, service: null };
  });

  // Public, no session and no rate limit: what the desktop shell and the settings read before anyone signs in.
  serverVersion ??= readServerVersion();
  const version = serverVersion;
  app.get('/api/server-info', async () => ({ version, previewOrigin: preview?.origin() ?? '' }));

  registerAuthRoutes(app, ctx);
  await registerOAuthServerRoutes(app, ctx, {
    clients: new OAuthClients(store, now, deps.fetchClientMetadata ?? fetchClientMetadata), origin: deps.origin,
  });
  // Remote MCP (spec §5.1): the one place a connector's access token signs in.
  registerMcpEndpoint(app, {
    conns: ctx.mcpConnections, origin: deps.origin, secret: mcpSecret, version, logError, extraTools: deps.mcpExtraTools, rateLimit: ctx.rateLimit,
  });
  // The service API (`/api/svc/v1`): the other platforms' entry, with their own keys.
  const llmFetch: typeof fetch = deps.llm?.fetch ?? ((input, init) => fetch(input, init));
  const svcLogger = svcLogError(deps.svcLog ?? ((l) => console.error(l)));
  await registerSvcFacade(app, {
    clients: serviceClients, objects: serviceObjects, idempotency: new SvcIdempotency(store.db, now),
    secret: svcSecret, origin: deps.origin, downloads: downloadsOf, purges: svcPurges, ...(host ? { locks: host.locks } : {}), workspaceExists, now, version, logError: svcLogger,
    dataDir: deps.dataDir,
    llm: {
      // The host's vault when there is one; else (tests of the platform alone) one on the same table, which reads the same keys.
      keyOf: (ws, p) => (host ? host.vaultOf(ws) : new WorkspaceVault(store, deps.secretKey, ws)).get(p),
      budgets, calls: new LlmCalls(store.db), fetch: llmFetch, now, logError: svcLogger,
      modules: {
        gemini: deps.llm?.modules?.gemini ?? (deps.llm?.fetch ? makeGemini({ fetch: llmFetch }) : geminiModule),
        anthropic: deps.llm?.modules?.anthropic ?? (deps.llm?.fetch ? makeAnthropic({ fetch: llmFetch }) : anthropicModule),
        openai: deps.llm?.modules?.openai ?? (deps.llm?.fetch ? makeOpenAi({ fetch: llmFetch }) : openaiModule),
      },
      ...(deps.llm?.download ? { download: deps.llm.download } : {}),
      limits: { ...llmLimitsFromEnv(process.env), ...deps.llm?.limits },
    },
  });
  // Spec §8: each settled job of a client becomes its event (with the body `GET /jobs/:j` answers), from every core.
  if (host) {
    /** The signed download links of an export's event: on `PLATFORM_ORIGIN`, else the address the platform listens on. */
    const eventOrigin = () => {
      if (deps.origin) return new URL(deps.origin).origin;
      const a = app.server.address();
      return a && typeof a === 'object' ? `http://${a.family === 'IPv6' ? `[${a.address}]` : a.address}:${a.port}` : 'http://localhost';
    };
    const jobEvents = jobEventProducer({
      outbox: svcOutbox, objects: serviceObjects, clients: serviceClients, signal: webhooksClosing.signal, now, logError,
      contextFor: (client) => ({
        client, objects: serviceObjects, origin: eventOrigin(), downloads: downloadsOf, purges: svcPurges,
        call: createSvcCaller(app, { secret: svcSecret, clientId: client.id, ip: '127.0.0.1', host: undefined }),
      }),
    });
    // Final review I3: an export's outcome is kept in its job object first (the queue forgets jobs), then its event follows.
    const unrecord = host.onServiceJobSettled((ws, jobId) => {
      try { recordSvcExportOutcome(serviceObjects, ws, host.jobSummary(ws, jobId)); } catch (err) { logError(err); }
    });
    const unsubscribe = host.onServiceJobSettled(jobEvents.settled);
    // The jobs still without their event (settled while the server was down, cut by a shutdown, left by an error): once the
    // app is ready (its in-process calls need it), then every `sweepMs`.
    const sweep = () => { if (!webhooksClosing.signal.aborted) jobEvents.sweep().catch(logError); };
    let sweepTimer: NodeJS.Timeout | null = null;
    app.addHook('onReady', async () => {
      setImmediate(sweep);
      // M4: and the purges that failed are tried again (each after its backoff; one running is never started twice).
      sweepTimer = setInterval(() => {
        sweep();
        if (!webhooksClosing.signal.aborted) svcPurges.resume().catch(logError);
      }, deps.webhooks?.sweepMs ?? 30_000);
      sweepTimer.unref();
    });
    app.addHook('preClose', async () => { unrecord(); unsubscribe(); if (sweepTimer) clearInterval(sweepTimer); });
  }
  // Spec §7: the purges a restart cut (or that failed) run again from where they stopped, once the app is ready.
  if (host) app.addHook('onReady', async () => { setImmediate(() => { svcPurges.resume().catch(logError); }); });
  // Spec §5.6: the preview links' page (no session: the token is the capability; it never sets a cookie).
  registerPreviewLinks(app, { origin: deps.origin, preview });
  // Spec §5.7, §5.8: the upload and signed download links (no session either), through the cores' own routes.
  setDownloadKey(deps.secretKey);
  setVideoLinkKey(deps.secretKey);
  const uploads = new UploadLinks(store, now);
  if (host) {
    await registerTransferLinks(app, {
      origin: deps.origin, now, uploads, host, audit: ctx.audit, logError,
      callerFor: (connectionId, req) => createMcpCaller(app, { secret: mcpSecret, connectionId, ip: req.ip, host: req.headers.host }),
      workspaceExists,
    });
    // A video's analysis: its signed page and files.
    registerVideoLinks(app, { now, host, audit: ctx.audit, logError, workspaceExists });
  }
  // Phase 5: the client's side of a review link (no session: the token is the capability) and its signed media.
  if (host) registerReviewPublicRoutes(app, ctx, { host, signer: new ReviewMediaSigner(deps.secretKey, now), dataDir: deps.dataDir, onChanged: backupSoon });

  /** Who an audit row of a forwarded request names: the person (requestActor), or the service client. */
  type AuditWho = ReturnType<typeof requestActor>;
  const clientWho = (req: FastifyRequest, c: ServiceClientRow): AuditWho => {
    const a = clientActor(c);
    return { ...auditActorOf({ userId: a.userId, label: a.label, ip: req.ip, via: 'service', tokenName: c.name }), client: 'service' };
  };

  /**
   * `core.request` (spec §13): a state-changing request a workspace core served, written once it is answered (or the
   * client went away). The route pattern and its params only: never a body, a URL or a query string (signed URLs and
   * tokens travel there).
   */
  const auditWhenAnswered = (req: FastifyRequest, reply: FastifyReply, workspaceId: string, who: AuditWho) => {
    let written = false;
    const write = () => {
      if (written || !host) return;
      written = true;
      const m = host.matched.get(req.raw);
      const res = reply.raw;
      try {
        ctx.audit.append({
          ...who, workspaceId, action: 'core.request',
          target: m?.pattern ?? null,
          details: { method: req.method, status: res.statusCode, params: redactParams(m?.params ?? {}), ...(res.writableFinished ? {} : { aborted: true }) },
        });
      } catch (err) { logError(err); }
    };
    reply.raw.once('finish', write);
    reply.raw.once('close', write);
  };

  /**
   * Server phase 6: `export.downloaded`, once a download's file or zip is answered from its start (200, or 206 from byte 0: a
   * later range of a resumed download is not a new download). The download id, the file's name (or `zip`) and the status:
   * never a path of the server.
   */
  const auditDownloadWhenAnswered = (req: FastifyRequest, reply: FastifyReply, workspaceId: string, who: AuditWho) => {
    let written = false;
    const write = () => {
      if (written || !host) return;
      written = true;
      const m = host.matched.get(req.raw);
      if (!m || m.method !== 'GET' || (m.pattern !== DOWNLOAD_ROUTES.file && m.pattern !== DOWNLOAD_ROUTES.zip)) return;
      const status = reply.raw.statusCode;
      if (status !== 200 && !(status === 206 && /^bytes=0-/.test(String(req.headers.range ?? '').trim()))) return;
      try {
        ctx.audit.append({
          ...who, workspaceId, action: 'export.downloaded', target: m.params.id ?? null,
          details: { project: m.params.slug, download: m.params.id, file: m.pattern === DOWNLOAD_ROUTES.zip ? 'zip' : m.params.name, status },
        });
      } catch (err) { logError(err); }
    };
    reply.raw.once('finish', write);
    reply.raw.once('close', write);
  };

  // Workspace and admin paths need a complete sign-in, whether a route exists there or not (Review Focus 5). The guards are
  // hooks of encapsulated scopes, so they follow the router's match (percent-encoded paths included), not a URL string test;
  // each scope's not-found handler keeps unmatched paths inside the scope, behind its hooks.
  await app.register(async (scope) => {
    markGuarded(scope);
    scope.addHook('onRequest', async (req) => {
      // Any workspace id that is not a UUID: 404 before the guards.
      const id = workspaceIdOf(req);
      if (!UUID.test(id)) throw notFound();
      // A service client's in-process call reaches its own workspace's core (the forwarding routes) and nothing else: not
      // another workspace, not the platform's own routes of this one (members, budgets, its own client settings...).
      const service = req.platform.service;
      if (service) {
        if (id !== service.workspaceId || !FORWARDING_ROUTES.has(req.routeOptions.url ?? '')) throw notFound();
        return;
      }
      requireTotpIfNeeded(req);
    });
    // Tripwire: whatever the path parsing above, a handler never sees an `:id` that is not a UUID.
    scope.addHook('preHandler', async (req) => {
      const id = (req.params as { id?: unknown } | undefined)?.id;
      if (id !== undefined && (typeof id !== 'string' || !UUID.test(id))) throw notFound();
    });
    registerWorkspaceAdminRoutes(scope, ctx, deps.origin);
    registerBudgetRoutes(scope, ctx, budgets);
    registerClaudeAccountWorkspaceRoutes(scope, ctx, claudeAccounts);
    registerServiceClientRoutes(scope, ctx, serviceClients, svcOutbox, {
      objects: serviceObjects, purges: svcPurges,
      monthUsd: (c) => budgets.costOfActor(c.workspaceId, `client:${c.id}`),
      // A revoked client's running jobs are cancelled as a person's cancel (spec §1).
      cancelJobs: async (ws, jobIds) => { await host?.cancelJobs(ws, jobIds); },
      logError,
    });
    if (jobGate) registerQueueLimitWorkspaceRoutes(scope, ctx, jobGate);
    await registerCodebaseRoutes(scope, ctx, codebases, join(deps.dataDir, 'tmp', 'codebase-uploads'));
    // Importing a project of the local app (server phase 3) places it in a workspace's core folder: only with the cores.
    if (host) await registerImportRoutes(scope, ctx, deps.dataDir, host, deps.storage);
    // The creative and project locks (Task 8) live with the cores' route policy, which enforces them.
    if (host) registerLockRoutes(scope, ctx, host.locks, (ws, project) => host.assertProject(ws, project), (ws, project) => host.isClientProject(ws, project));
    // Remote MCP (spec §5.7): the upload links the person's Claude asks for.
    if (host) registerUploadLinkRoutes(scope, ctx, { uploads, assertProject: (ws, project) => host.assertProject(ws, project), clientProject: (ws, project) => host.isClientProject(ws, project) });
    // Phase 5: the team's side of the client review links (the platform's review store; the cores only publish).
    if (host) registerReviewRoutes(scope, ctx, { host, dataDir: deps.dataDir, origin: deps.origin, logError, onChanged: backupSoon });
    await deps.routes?.workspace?.(scope, ctx);
    // Everything else of a workspace goes to its own core, behind the guards above. The platform's specific routes win
    // (static path segments beat the wildcard). A child context, so its body pass-through leaves the platform's JSON
    // parsing of its own routes alone.
    if (host) {
      await scope.register(async (fwd) => {
        fwd.removeAllContentTypeParsers();
        fwd.addContentTypeParser('*', passBodyThrough);
        const handler = async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
          const id = req.params.id;
          const service = req.platform.service;
          if (service) {
            // The client acts as a member of its workspace (the scope's hook has checked it is its own), audited as itself.
            if (id !== service.workspaceId) throw notFound();
            await host.get(id);
            host.actors.set(req.raw, clientActor(service));
            host.policyRoles.set(req.raw, 'member');
            if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') auditWhenAnswered(req, reply, id, clientWho(req, service));
            else if (req.method === 'GET') auditDownloadWhenAnswered(req, reply, id, clientWho(req, service));
            return forward(id, req, reply);
          }
          const s = requireTotpIfNeeded(req);
          // The route policy needs the core's own router (the pattern it matches is what decides): it runs inside the core,
          // before any body or handler (WorkspaceHost.authorize). A server admin keeps that reach as a member too, except
          // through the remote MCP: there the membership role counts, and a server admin who is no member is a workspace admin.
          const plugin = req.platform.plugin;
          const { actor, policyRole } = plugin
            ? pluginWorkspaceActor(ctx.workspaces, s.user, id, plugin)
            : (() => { const a = workspaceActor(ctx, s.user, id); return { actor: a, policyRole: s.user.isAdmin ? 'server-admin' as const : a.role }; })();
          await host.get(id); // a failed build is answered here, as a platform error
          host.actors.set(req.raw, actor);
          host.policyRoles.set(req.raw, policyRole);
          // State-changing requests only: reads and CORS preflights (OPTIONS) change nothing.
          if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') auditWhenAnswered(req, reply, id, requestActor(req, s.user));
          else if (req.method === 'GET') auditDownloadWhenAnswered(req, reply, id, requestActor(req, s.user));
          return forward(id, req, reply);
        };
        const forward = async (id: string, req: FastifyRequest, reply: FastifyReply) => {
          reply.hijack();
          await host.forward(id, req.raw, reply.raw).catch((err: unknown) => {
            // The reply is the core's now: an unexpected failure is answered by hand, never by Fastify a second time.
            logError(err);
            if (!reply.raw.headersSent) reply.raw.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
            reply.raw.end(JSON.stringify({ code: 'internal', error: t().platform.internal }));
          });
        };
        fwd.route({ method: FORWARDED_METHODS, url: '/:id', handler });
        fwd.route({ method: FORWARDED_METHODS, url: '/:id/*', handler });
      });
    }
    scope.setNotFoundHandler((_req, reply) => host
      ? reply.status(404).send({ code: 'not-found', error: t().errors.notFound })
      : reply.status(503).send({ code: 'workspaces-unavailable', error: t().platform.workspacesUnavailable }));
  }, { prefix: '/api/w' });

  await app.register(async (scope) => {
    markGuarded(scope);
    scope.addHook('onRequest', async (req) => { requireTotpIfNeeded(req); });
    registerAdminRoutes(scope, ctx, deps.origin, deps.storage, host ? () => host.agentStatus() : undefined);
    registerWhisperRoutes(scope, whisper);
    registerClaudeAccountAdminRoutes(scope, claudeAccounts);
    if (jobGate) registerQueueLimitAdminRoutes(scope, jobGate);
    // The projects' Cestino: the deleted projects live with the cores' host, which deletes them.
    if (host) registerTrashRoutes(scope, ctx, host);
    await deps.routes?.admin?.(scope, ctx);
    scope.setNotFoundHandler((_req, reply) => reply.status(404).send({ code: 'not-found', error: t().errors.notFound }));
  }, { prefix: '/api/admin' });

  if (host) {
    // The `studio` MCP server of a workspace's agent calls back here (its bridge origin is `http://127.0.0.1:<port>/w/<id>`):
    // loopback only, no session (the per-job bridge token is checked by the core), and only to a core that is running.
    await app.register(async (b) => {
      b.removeAllContentTypeParsers();
      b.addContentTypeParser('*', passBodyThrough);
      b.post<{ Params: { id: string; tool: string } }>('/w/:id/api/bridge/:tool', async (req, reply) => {
        const id = req.params.id;
        if (!LOOPBACK_ADDRESS.test(req.socket.remoteAddress ?? '') || !UUID.test(id)) throw notFound();
        reply.hijack();
        if (!(await host.forwardBridge(id, req.raw, reply.raw))) {
          reply.raw.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
          reply.raw.end(JSON.stringify({ code: 'not-found', error: t().errors.notFound }));
        }
      });
    });

    // The events WebSocket of a workspace (`/api/w/<id>/events`): the core skips its own checks behind the platform, so the
    // upgrade is authenticated here like an HTTP request — Origin, session cookie, second factor, membership.
    const handleUpgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const m = /^\/api\/w\/([^/?#]+)\/events(?:\?.*)?$/.exec(req.url ?? '');
      const id = m?.[1];
      // The preview host is the composition server's alone, which takes no upgrade.
      const toPreview = previewHost !== null && req.headers.host?.toLowerCase() === previewHost().toLowerCase();
      if (!id || !UUID.test(id) || toPreview) return refuseUpgrade(socket, 404, 'not-found', t().errors.notFound);
      if (!originAllowed(deps.origin, req.headers.origin, req.headers.host)) {
        return refuseUpgrade(socket, 403, 'cross-origin', t().platform.crossOrigin);
      }
      const raw = readSessionCookie(req.headers.cookie);
      const session = raw ? ctx.accounts.session(raw) : null;
      if (!session) return refuseUpgrade(socket, 401, 'signed-out', t().platform.signedOut);
      const refusal = totpRefusal(session, isTotpRequired(store));
      if (refusal) return refuseUpgrade(socket, refusal.status, refusal.platformCode, refusal.message);
      let actor: PlatformActor;
      try { actor = workspaceActor(ctx, session.user, id); } catch { return refuseUpgrade(socket, 404, 'not-found', t().errors.notFound); }
      host.actors.set(req, actor);
      // The core's route policy decides on the upgrade too (`GET /api/events`: every role).
      host.policyRoles.set(req, session.user.isAdmin ? 'server-admin' : actor.role);
      await host.upgrade(id, req, socket, head);
    };
    app.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      // Node removes its own error listener before 'upgrade': a reset socket must not crash the process.
      socket.on('error', () => {});
      handleUpgrade(req, socket, head).catch((err: unknown) => {
        logError(err);
        if (!socket.destroyed) refuseUpgrade(socket, 500, 'internal', t().platform.internal);
      });
    });
  }

  const serveWeb = Boolean(deps.webDir && (await stat(deps.webDir).catch(() => null))?.isDirectory());
  // `wildcard: false`: one route per built file, so no catch-all GET route shadows the guarded scopes' not-found handlers.
  if (serveWeb) await app.register(fastifyStatic, { root: deps.webDir!, wildcard: false });
  // Without a web build, `reply.sendFile` still serves the review media (no route of its own).
  else if (host) await app.register(fastifyStatic, { root: deps.dataDir, serve: false });
  // Phase 5: the client review page, an entry of its own (no shell, no session). `SPA_PATH` stays the app's.
  if (serveWeb) {
    app.get<{ Params: { token: string } }>('/r/:token', async (_req, reply) => {
      const page = await stat(join(deps.webDir!, 'review.html')).catch(() => null);
      if (!page?.isFile()) return reply.status(404).send({ code: 'not-found', error: t().errors.notFound });
      // The token is in this page's URL: never sent on as a referrer.
      return reply.header('Referrer-Policy', 'no-referrer').header('Cache-Control', 'no-store').sendFile('review.html', { cacheControl: false });
    });
  }
  app.setNotFoundHandler((req, reply) => {
    const spa = serveWeb && (req.method === 'GET' || req.method === 'HEAD') && isSpaPath(pathOf(req.url));
    if (!spa) return reply.status(404).send({ code: 'not-found', error: t().errors.notFound });
    return reply.sendFile('index.html');
  });

  return app;
}
