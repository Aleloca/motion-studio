import fastifyMultipart from '@fastify/multipart';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, type ZodType } from 'zod';
import type { DownloadArea } from '../../creatives/download-area.ts';
import { createRateLimit, readBearer } from '../guards.ts';
import type { McpCaller } from '../mcp/tools/registry.ts';
import { createSvcCaller } from './caller.ts';
import type { ServiceClientRow, ServiceClients } from './clients.ts';
import { SVC_MESSAGES, SvcError, svcErrorBody, toSvcError } from './errors.ts';
import { withIdempotency, type SvcIdempotency } from './idempotency.ts';
import type { ServiceObjects } from './objects.ts';
import type { SvcPurges } from './purges.ts';
import type { CreativeLocks } from '../creative-locks.ts';
import type { SvcLlmDeps } from './routes-llm.ts';

export { SvcError } from './errors.ts';
export { withIdempotency } from './idempotency.ts';

/** The service API's prefix: the only place a client key (`mss_...`) opens anything. */
export const SVC_PREFIX = '/api/svc/v1';
/** The largest file a multipart route takes (the library's own upload limit). */
export const SVC_MAX_FILE_BYTES = 200 * 1024 * 1024;
/** Per client, its own limiter (spec §1: 60 requests a minute). */
export const SVC_RATE_LIMIT = { max: 60, windowMs: 60_000 } as const;

/** What `openapi.json` says of one route beside its path, method and body schema. */
export interface OpenApiOp {
  summary: string;
  description?: string;
  /** By status; default `200: OK`. */
  responses?: Record<string, { description: string; schema?: ZodType }>;
}

/** What a service route works with: its client, the in-process caller acting as the client, and the ownership table. */
export interface SvcContext {
  client: ServiceClientRow;
  call: McpCaller;
  objects: ServiceObjects;
  /** The platform's origin (`PLATFORM_ORIGIN`, else the request's own): the signed download links are made on it. */
  origin: string;
  /** The export downloads of a workspace (the folder the signed links serve from). */
  downloads: (workspaceId: string) => DownloadArea;
  /** True deletion (spec §7): the purges of the clients' objects. */
  purges: SvcPurges;
  /** The creative locks (a purge respects them); absent without a workspace host. */
  locks?: Pick<CreativeLocks, 'peek'>;
  /**
   * The server's data folder: an asset's stored content is hashed there (a purge finds its copies even once the file is
   * gone), and uploads are staged in its `tmp/`. Absent (tests of the routes alone): neither.
   */
  dataDir?: string;
  /** What `/llm` calls the providers with; absent (tests of other routes alone): `/llm` answers 500. */
  llm?: SvcLlmDeps;
}

export interface SvcRouteDef {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Below the prefix, Fastify style (`/projects/:p`). */
  path: string;
  /** Validates the JSON body (the query for GET); the parsed value replaces it. A refusal is 400 `invalid-request`. */
  schema?: ZodType;
  openapi: OpenApiOp;
  /** This route's own body limit in bytes (Fastify's default otherwise). An oversize body is 413 `invalid-request`. */
  bodyLimit?: number;
  /** `false`: the route takes no `Idempotency-Key` (a sent one is 400) and a retry is a new call. */
  idempotency?: false;
  /** The route limits itself: the façade's per-client limiter skips it. */
  ownRateLimit?: true;
  /** `reply` is there to watch the connection (a client that goes away), never to send: the answer is what it returns. */
  handler: (ctx: SvcContext, req: FastifyRequest, reply: FastifyReply) => Promise<{ status: number; body: unknown }>;
}

declare module 'fastify' {
  interface FastifyContextConfig {
    /** The service route's definition (set on each route of the service API). */
    svcDef?: SvcRouteDef;
  }
}

const routes: SvcRouteDef[] = [];

/**
 * Adds a route to the service API (before the app is built). It runs behind the key check and the rate limit; POST and
 * DELETE run under `Idempotency-Key`; it is listed in `openapi.json`.
 */
export function registerSvcRoute(def: SvcRouteDef): void {
  if (routes.some((r) => r.method === def.method && r.path === def.path)) throw new Error(`${def.method} ${SVC_PREFIX}${def.path}: registered twice`);
  routes.push(def);
}

/** Every route registered so far. */
export function svcRoutes(): readonly SvcRouteDef[] {
  return routes;
}

/** `/projects/:p` → `/projects/{p}`. */
export const openApiPath = (path: string): string => path.replace(/:(\w+)/g, '{$1}');

// The client's own check that its key works.
registerSvcRoute({
  method: 'GET', path: '/ping',
  openapi: { summary: 'Check the key', description: 'Answers the name of the client the key belongs to.', responses: { 200: { description: 'The client', schema: z.object({ name: z.string() }) } } },
  handler: async (ctx) => ({ status: 200, body: { name: ctx.client.name } }),
});

const jsonSchema = (s: ZodType, io: 'input' | 'output'): unknown => z.toJSONSchema(s, { io, unrepresentable: 'any' });

/** The OpenAPI 3.1 document of every registered route. */
export function openApiDocument(version: string): Record<string, unknown> {
  const errorRef = { $ref: '#/components/schemas/Error' };
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of routes) {
    const parameters: unknown[] = [...r.path.matchAll(/:(\w+)/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    if ((r.method === 'POST' || r.method === 'DELETE') && r.idempotency !== false) {
      parameters.push({ name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', maxLength: 255 }, description: 'Repeats within 24 hours answer the stored answer.' });
    }
    const responses: Record<string, unknown> = {};
    for (const [status, res] of Object.entries(r.openapi.responses ?? { 200: { description: 'OK' } })) {
      responses[status] = { description: res.description, ...(res.schema ? { content: { 'application/json': { schema: jsonSchema(res.schema, 'output') } } } : {}) };
    }
    responses.default = { description: 'A refusal', content: { 'application/json': { schema: errorRef } } };
    const op: Record<string, unknown> = {
      summary: r.openapi.summary,
      ...(r.openapi.description ? { description: r.openapi.description } : {}),
      ...(parameters.length ? { parameters } : {}),
      ...(r.schema && r.method !== 'GET' ? { requestBody: { required: true, content: { 'application/json': { schema: jsonSchema(r.schema, 'input') } } } } : {}),
      responses,
    };
    (paths[openApiPath(r.path)] ??= {})[r.method.toLowerCase()] = op;
  }
  return {
    openapi: '3.1.0',
    info: { title: 'Motion Studio service API', version },
    servers: [{ url: SVC_PREFIX }],
    security: [{ bearer: [] }],
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', description: 'The client key, mss_...' } },
      schemas: {
        Error: {
          type: 'object', required: ['error'],
          properties: { error: { type: 'object', required: ['code', 'message'], properties: { code: { type: 'string' }, message: { type: 'string' } } } },
        },
      },
    },
    paths,
  };
}

export interface SvcFacadeDeps {
  clients: ServiceClients;
  objects: ServiceObjects;
  idempotency: SvcIdempotency;
  /** The boot secret of the inner calls (caller.ts). */
  secret: string;
  /** `PLATFORM_ORIGIN`; unset, each request's own origin. */
  origin?: string | undefined;
  downloads: (workspaceId: string) => DownloadArea;
  purges: SvcPurges;
  locks?: Pick<CreativeLocks, 'peek'>;
  /** See `SvcContext.dataDir`. */
  dataDir?: string;
  /** See `SvcContext.llm`. */
  llm?: SvcLlmDeps;
  workspaceExists: (id: string) => boolean;
  now: () => number;
  version: string;
  logError: (err: unknown) => void;
}

/**
 * `/api/svc/v1` (spec §2): `Authorization: Bearer mss_...` only (no cookie, no CSRF), JSON only, a rate limit per client,
 * errors as `{ error: { code, message } }`, and `GET /openapi.json` (public: it holds no secret).
 */
export async function registerSvcFacade(app: FastifyInstance, deps: SvcFacadeDeps): Promise<void> {
  const limit = createRateLimit(deps.now);
  const openApiUrl = `${SVC_PREFIX}/openapi.json`;
  deps.idempotency.dropPending();
  await app.register(async (scope) => {
    scope.decorateRequest('svc', null);
    // JSON, and multipart for the routes that take a file (one file of at most 200 MB, a few small fields).
    scope.removeContentTypeParser('text/plain');
    await scope.register(fastifyMultipart, { limits: { fileSize: SVC_MAX_FILE_BYTES, files: 1, fields: 4, fieldSize: 1024, parts: 6 } });
    scope.setErrorHandler((err, _req, reply) => {
      const e = toSvcError(err);
      if (e.code === 'internal') deps.logError(err);
      if (e.retryAfterSec !== undefined) reply.header('Retry-After', String(e.retryAfterSec));
      return reply.status(e.status).send(svcErrorBody(e));
    });
    scope.setNotFoundHandler((_req, reply) => reply.status(404).send(svcErrorBody(new SvcError(404, 'not-found', SVC_MESSAGES.notFound))));
    scope.addHook('onRequest', async (req) => {
      if (req.routeOptions.url === openApiUrl) return;
      const bearer = readBearer(req.headers.authorization);
      const found = bearer !== undefined ? deps.clients.authenticate(bearer) : null;
      const client = found && deps.workspaceExists(found.workspaceId) ? found : null;
      if (!client) throw new SvcError(401, 'unauthorized', SVC_MESSAGES.unauthorized);
      const def = req.routeOptions.config?.svcDef;
      if (!def?.ownRateLimit) try { limit(client.id, SVC_RATE_LIMIT.max, SVC_RATE_LIMIT.windowMs); } catch (err) { throw toSvcError(err); }
      req.svc = { client, idempotency: deps.idempotency };
    });

    scope.get('/openapi.json', async () => openApiDocument(deps.version));

    for (const def of routes) {
      scope.route({
        method: def.method, url: def.path, config: { svcDef: def },
        ...(def.bodyLimit !== undefined ? { bodyLimit: def.bodyLimit } : {}),
        handler: async (req: FastifyRequest, reply: FastifyReply) => {
          const client = req.svc!.client;
          const ctx: SvcContext = {
            client, objects: deps.objects, downloads: deps.downloads, purges: deps.purges, ...(deps.locks ? { locks: deps.locks } : {}),
            ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
            ...(deps.llm ? { llm: deps.llm } : {}),
            origin: deps.origin ? new URL(deps.origin).origin : `${req.protocol}://${req.host}`,
            call: createSvcCaller(app, { secret: deps.secret, clientId: client.id, ip: req.ip, host: req.headers.host }),
          };
          if (def.idempotency === false && req.headers['idempotency-key'] !== undefined) {
            throw new SvcError(400, 'invalid-request', 'Idempotency-Key is not accepted on this route: a retry is a new call.');
          }
          const run = async () => {
            if (def.schema) {
              const parsed = def.schema.safeParse(def.method === 'GET' ? req.query : req.body);
              if (!parsed.success) {
                const issue = parsed.error.issues[0];
                throw new SvcError(400, 'invalid-request', issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : SVC_MESSAGES.invalidRequest);
              }
              if (def.method === 'GET') req.query = parsed.data; else req.body = parsed.data;
            }
            return def.handler(ctx, req, reply);
          };
          if ((def.method === 'POST' || def.method === 'DELETE') && def.idempotency !== false) {
            await withIdempotency(req, reply, run);
            return reply;
          }
          const out = await run();
          return reply.status(out.status).send(out.body);
        },
      });
    }
  }, { prefix: SVC_PREFIX });
}
