import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { User } from '@motion-studio/shared';
import { t } from '../../i18n.ts';
import { PlatformError } from '../guards.ts';
import type { McpConnections } from './connections.ts';
import { McpToolError, type McpCaller, type McpCallOptions, type McpRawResponse } from './tools/registry.ts';

/**
 * Remote MCP (spec §5.1): a tool's call to a platform route goes through `app.inject`, so it meets the same hooks, route
 * policy and lock gate as the UI's request. It carries this header, `<boot secret>.<connection id>`: the root hook signs it
 * in as the connection's person (see `mcpInternalSignIn`). The boot secret is made when the app is built and never leaves
 * the process.
 */
export const MCP_INTERNAL_HEADER = 'x-ms-mcp';

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Whether the request was made by `app.inject` (light-my-request marks its fake request): one from the network never is,
 * whatever its headers. A second fence beside the secret.
 */
export const injected = (req: FastifyRequest): boolean => Object.prototype.hasOwnProperty.call(req.raw, '_lightMyRequest');

/**
 * The person an internal MCP call acts for: the secret must match (compared in constant time) and the request must come
 * through `app.inject`, and the connection must still be live (revoked, user disabled or without 2FA: refused, even in the
 * middle of a tool). Anything else: 401 `signed-out`.
 */
export function mcpInternalSignIn(
  req: FastifyRequest, value: string | string[] | undefined, secret: string, conns: McpConnections,
): { connectionId: string; clientName: string; user: User } {
  const refused = () => new PlatformError(401, 'signed-out', t().platform.signedOut);
  if (typeof value !== 'string' || !injected(req)) throw refused();
  const dot = value.indexOf('.');
  if (dot < 0 || !safeEqual(value.slice(0, dot), secret)) throw refused();
  const live = conns.liveAccess(value.slice(dot + 1));
  if (!live) throw refused();
  return live;
}

const METHODS_WITH_BODY = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * The caller of one MCP request's tools: in-process requests as `connectionId`'s person. `ip` (the MCP client's address)
 * and `host` (the MCP request's own) are passed on, so the audit and any origin rule see what the UI's request would.
 */
export function createMcpCaller(
  app: FastifyInstance, opts: { secret: string; connectionId: string; ip: string; host: string | undefined },
): McpCaller {
  return createInternalCaller(app, { header: MCP_INTERNAL_HEADER, value: `${opts.secret}.${opts.connectionId}`, ip: opts.ip, host: opts.host });
}

/**
 * An in-process caller that signs each request with one internal header (`x-ms-mcp`, `x-ms-svc`): the request goes through
 * `app.inject` and meets every hook and policy a network request would. A non-2xx answer throws `McpToolError`.
 */
export function createInternalCaller(
  app: FastifyInstance, opts: { header: string; value: string; ip: string; host: string | undefined },
): McpCaller {
  return async <T>(method: string, path: string, body?: unknown, callOpts: McpCallOptions = {}): Promise<T> => {
    const headers: Record<string, string> = { [opts.header]: opts.value };
    if (opts.host) headers.host = opts.host;
    let payload: Buffer | string | NodeJS.ReadableStream | undefined;
    if (callOpts.stream) {
      payload = callOpts.stream.body;
      headers['content-type'] = callOpts.stream.contentType;
      if (callOpts.stream.contentLength !== undefined) headers['content-length'] = callOpts.stream.contentLength;
    } else if (callOpts.multipart) {
      // The form's own encoding (its boundary in the content type), as a browser would send it.
      const encoded = new Response(callOpts.multipart);
      payload = Buffer.from(await encoded.arrayBuffer());
      headers['content-type'] = encoded.headers.get('content-type')!;
    } else if (body !== undefined && METHODS_WITH_BODY.has(method)) {
      payload = JSON.stringify(body);
      headers['content-type'] = 'application/json';
    }
    const res = await app.inject({
      method: method as 'GET', url: path, headers, remoteAddress: opts.ip, ...(payload !== undefined ? { payload: payload as Buffer } : {}),
    });
    const json = () => { try { return JSON.parse(res.body) as unknown; } catch { return undefined; } };
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const parsed = json();
      const { code, error, ...rest } = (parsed && typeof parsed === 'object' ? parsed : {}) as { code?: unknown; error?: unknown };
      throw new McpToolError(
        res.statusCode, typeof code === 'string' ? code : 'error',
        typeof error === 'string' ? error : (res.body.trim() || `HTTP ${res.statusCode}`),
        Object.keys(rest).length ? rest : undefined,
      );
    }
    if (callOpts.raw) return { status: res.statusCode, headers: res.headers, body: res.rawPayload } satisfies McpRawResponse as T;
    if (res.body === '') return undefined as T;
    return (/\bjson\b/.test(String(res.headers['content-type'] ?? '')) ? json() : res.body) as T;
  };
}
