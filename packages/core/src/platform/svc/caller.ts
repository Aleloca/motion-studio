import type { FastifyInstance, FastifyRequest } from 'fastify';
import { t } from '../../i18n.ts';
import { PlatformError } from '../guards.ts';
import { createInternalCaller, injected, safeEqual } from '../mcp/caller.ts';
import type { McpCaller } from '../mcp/tools/registry.ts';
import type { ServiceClientRow } from './clients.ts';

/**
 * Service API (spec §2): a façade route's call to a core route goes through `app.inject` with this header,
 * `<boot secret>.<client id>`, like the remote MCP's (mcp/caller.ts). The root hook signs it in as the client's actor
 * (`svcInternalSignIn`), and the `/api/w` scope lets it reach only its own workspace's core.
 */
export const SVC_INTERNAL_HEADER = 'x-ms-svc';

/**
 * The client an internal service call acts for: the secret must match (constant time), the request must come through
 * `app.inject`, and the client must still be live (`live`: not revoked, its workspace still there), re-checked on every
 * call. Anything else: 401 `signed-out`.
 */
export function svcInternalSignIn(
  req: FastifyRequest, value: string | string[] | undefined, secret: string, live: (clientId: string) => ServiceClientRow | null,
): ServiceClientRow {
  const refused = () => new PlatformError(401, 'signed-out', t().platform.signedOut);
  if (typeof value !== 'string' || !injected(req)) throw refused();
  const dot = value.indexOf('.');
  if (dot < 0 || !safeEqual(value.slice(0, dot), secret)) throw refused();
  const client = live(value.slice(dot + 1));
  if (!client) throw refused();
  return client;
}

/** The caller of one service request: in-process requests as `clientId`'s actor, with the client's address and host. */
export function createSvcCaller(
  app: FastifyInstance, opts: { secret: string; clientId: string; ip: string; host: string | undefined },
): McpCaller {
  return createInternalCaller(app, { header: SVC_INTERNAL_HEADER, value: `${opts.secret}.${opts.clientId}`, ip: opts.ip, host: opts.host });
}
