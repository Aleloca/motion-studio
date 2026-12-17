import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  mcpAuthorizeRequestSchema, oauthAuthorizeRequestSchema, type McpConnectionView, type OAuthAuthorizeResponse,
} from '@motion-studio/shared';
import { t } from '../../i18n.ts';
import { codeCheck, parseBody, userActor as actor, type PlatformContext } from '../auth-routes.ts';
import { PlatformError, requireTotpIfNeeded } from '../guards.ts';
import { PLUGIN_CLIENT_ID, pluginAuthorize, pluginToken } from '../oauth-routes.ts';
import { MCP_RESOURCE_PATH } from './connections.ts';
import { isAllowedRedirect, isCimdClientId, OAuthError, type OAuthClients } from './oauth-clients.ts';

const MINUTE = 60_000;
const SCOPE = 'projects';
const CHALLENGE = /^[\w-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

/** The plugin's approval in the consent screen's new body shape (its client name is optional there). */
const pluginAuthorizeSchema = mcpAuthorizeRequestSchema.extend({ clientName: z.string().trim().min(1).max(100).optional() });

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A field of a query or a form body: a string, or undefined (absent, or repeated). */
const str = (o: Record<string, unknown>, k: string): string | undefined => (typeof o[k] === 'string' ? o[k] : undefined);

/** A form body as an object; a repeated parameter becomes an array, which every string check refuses (RFC 6749 §3.1). */
function parseForm(body: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of new URLSearchParams(body)) {
    const had = out[k];
    out[k] = had === undefined ? v : [...(Array.isArray(had) ? had : [had]), v];
  }
  return out;
}

/**
 * The OAuth 2.1 authorization server of the connectors (claude.ai, the Claude apps, Claude Code), spec §5.2: discovery
 * documents, DCR, the authorize redirect to the consent screen, the consent itself, the token endpoint, and the account's
 * connections. The plugin's own sign-in (`client_id` `motion-studio-mcp`, or none) still goes through oauth-routes.ts.
 */
export async function registerOAuthServerRoutes(
  app: FastifyInstance, ctx: PlatformContext, deps: { clients: OAuthClients; origin?: string | undefined },
): Promise<void> {
  const { accounts, audit, mcpConnections: conns } = ctx;
  const { clients } = deps;
  const configured = deps.origin ? new URL(deps.origin).origin : null;
  const originOf = (req: FastifyRequest) => configured ?? `${req.protocol}://${req.host}`;
  const resourceOf = (req: FastifyRequest) => `${originOf(req)}${MCP_RESOURCE_PATH}`;
  /** Whether a `resource` sent by the client names this server's MCP endpoint (absent: it does). */
  const resourceOk = (req: FastifyRequest, given: unknown) =>
    given === undefined || (typeof given === 'string' && given.replace(/\/$/, '') === resourceOf(req));

  // ---- discovery (RFC 9728, RFC 8414) ----

  const protectedResource = async (req: FastifyRequest) => ({
    resource: resourceOf(req),
    authorization_servers: [originOf(req)],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'Motion Studio',
  });
  app.get('/.well-known/oauth-protected-resource', protectedResource);
  app.get(`/.well-known/oauth-protected-resource${MCP_RESOURCE_PATH}`, protectedResource);
  app.get('/.well-known/oauth-authorization-server', async (req) => {
    const origin = originOf(req);
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [SCOPE],
      client_id_metadata_document_supported: true,
    };
  });

  // ---- authorize: the browser goes to the consent screen ----

  const errorPage = (reply: FastifyReply, message: string) => reply.status(400).header('Cache-Control', 'no-store')
    .type('text/html; charset=utf-8')
    .send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Motion Studio</title></head><body><p>${escapeHtml(message)}</p></body></html>`);

  app.get('/oauth/authorize', async (req, reply) => {
    const q = req.url.indexOf('?');
    const query = q < 0 ? '' : req.url.slice(q + 1);
    const params = req.query as Record<string, unknown>;
    const clientId = str(params, 'client_id');
    if (params.client_id === undefined || clientId === PLUGIN_CLIENT_ID) return reply.redirect(`/#/connect${query ? `?${query}` : ''}`, 302);
    ctx.rateLimit(`oauth-authorize-page:${req.ip}`, 30, MINUTE);
    // The client and its redirect are checked before anything is sent back there: a bad one is a page, never a redirect.
    const client = clientId ? await clients.resolve(clientId) : null;
    if (!client) return errorPage(reply, t().platform.connectorUnknownClient);
    const redirectUri = str(params, 'redirect_uri');
    if (!redirectUri || !isAllowedRedirect(redirectUri, client.redirectUris)) return errorPage(reply, t().platform.connectorInvalidRedirect);
    const state = str(params, 'state');
    const back = (error: string) => {
      const u = new URL(redirectUri);
      u.searchParams.set('error', error);
      if (state !== undefined) u.searchParams.set('state', state);
      return reply.redirect(u.toString(), 302);
    };
    const scope = str(params, 'scope');
    if (str(params, 'response_type') !== 'code' || str(params, 'code_challenge_method') !== 'S256'
      || !CHALLENGE.test(str(params, 'code_challenge') ?? '') || (params.state !== undefined && (state === undefined || state.length > 500))
      || !resourceOk(req, params.resource)) return back('invalid_request');
    if (params.scope !== undefined && (scope === undefined || scope.split(' ').some((s) => s !== '' && s !== SCOPE))) return back('invalid_scope');
    // The consent screen shows the client's own name, never one from the query.
    const shown = new URLSearchParams(query);
    shown.set('client_name', client.name);
    return reply.redirect(`/#/connect?${shown.toString()}`, 302);
  });

  /** What the consent screen shows about the client: its own name and where it goes back, never what the link says. */
  app.get('/api/auth/oauth/client', async (req): Promise<{ name: string; redirectHost: string }> => {
    const s = requireTotpIfNeeded(req);
    ctx.rateLimit(`oauth-client:${s.userId}`, 60, MINUTE);
    const params = req.query as Record<string, unknown>;
    const clientId = str(params, 'client_id');
    const client = clientId ? await clients.resolve(clientId) : null;
    if (!client) throw new PlatformError(400, 'invalid-client', t().platform.connectorUnknownClient);
    const redirectUri = str(params, 'redirect_uri');
    if (!redirectUri || !isAllowedRedirect(redirectUri, client.redirectUris)) throw new PlatformError(400, 'invalid-redirect', t().platform.connectorInvalidRedirect);
    return { name: client.name, redirectHost: new URL(redirectUri).hostname };
  });

  // ---- consent (same-origin by the root's originCheck: a state-changing request) ----

  app.post('/api/auth/oauth/authorize', async (req): Promise<OAuthAuthorizeResponse> => {
    const s = requireTotpIfNeeded(req);
    ctx.rateLimit(`oauth-authorize:${s.userId}`, 20, MINUTE);
    const raw = (req.body ?? {}) as Record<string, unknown>;
    if (raw.clientId === undefined) return pluginAuthorize(ctx, req, s, parseBody(oauthAuthorizeRequestSchema, raw));
    if (raw.clientId === PLUGIN_CLIENT_ID) {
      const b = parseBody(pluginAuthorizeSchema, raw);
      return pluginAuthorize(ctx, req, s, { ...b, clientName: b.clientName ?? 'Claude Code' });
    }
    const body = parseBody(mcpAuthorizeRequestSchema, raw);
    const client = await clients.resolve(body.clientId);
    if (!client) throw new PlatformError(400, 'invalid-request', t().platform.connectorUnknownClient);
    if (!isAllowedRedirect(body.redirectUri, client.redirectUris)) throw new PlatformError(400, 'invalid-redirect', t().platform.connectorInvalidRedirect);
    if (!resourceOk(req, body.resource)) throw new PlatformError(400, 'invalid-request', t().platform.invalidRequest);
    if (!s.user.totpEnabled) throw new PlatformError(403, 'totp-required', t().platform.pluginTotpRequired);
    const given = body.code;
    const fresh = given !== undefined && await codeCheck(audit, s.user, req, () => accounts.verifyUserTotp(s.userId, given));
    if (!fresh) {
      audit.append({ ...actor(s.user, req), action: 'mcp.mfa_failed', target: s.user.email, details: { client: client.name } });
      throw new PlatformError(400, 'bad-totp', t().platform.badTotp);
    }
    const code = conns.createCode({
      userId: s.userId, clientId: client.id, clientName: client.name, codeChallenge: body.codeChallenge, redirectUri: body.redirectUri,
      resource: resourceOf(req),
    });
    audit.append({ ...actor(s.user, req), action: 'mcp.authorized', target: s.user.email, details: { client: client.name, clientId: client.id } });
    const target = new URL(body.redirectUri);
    target.searchParams.set('code', code);
    target.searchParams.set('state', body.state);
    return { redirect: target.toString() };
  });

  // ---- registration and token: called by the clients, no session; form-encoded or JSON ----

  await app.register(async (scope) => {
    scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 16 * 1024 }, (_req, body, done) => {
      done(null, parseForm(body as string));
    });
    const oauthError = (reply: FastifyReply, error: string, status = 400) => reply.status(status).send({ error });

    scope.post('/oauth/register', async (req, reply) => {
      ctx.rateLimit(`oauth-register:${req.ip}`, 10, 60 * MINUTE);
      reply.header('Cache-Control', 'no-store');
      try {
        const c = clients.register(req.body);
        return reply.status(201).send({
          ...c, client_id_issued_at: Math.floor(ctx.now() / 1000), token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
        });
      } catch (err) {
        if (err instanceof OAuthError) return oauthError(reply, err.error, err.status);
        throw err;
      }
    });

    scope.post('/oauth/token', async (req, reply) => {
      ctx.rateLimit(`oauth-token:${req.ip}`, 20, MINUTE);
      reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const grant = str(body, 'grant_type');
      const clientId = str(body, 'client_id');
      if ((body.client_id === undefined || clientId === PLUGIN_CLIENT_ID) && grant === 'authorization_code') return pluginToken(ctx, req, reply, body);
      if (grant === undefined) return oauthError(reply, 'invalid_request');
      if (grant !== 'authorization_code' && grant !== 'refresh_token') return oauthError(reply, 'unsupported_grant_type');
      if (!clientId) return oauthError(reply, 'invalid_request');
      // A DCR client must exist; a CIMD client is bound through its code or connection (no fetch on every refresh).
      if (!isCimdClientId(clientId) && !(await clients.resolve(clientId))) return oauthError(reply, 'invalid_client', 401);
      if (!resourceOk(req, body.resource)) return oauthError(reply, 'invalid_request');
      if (grant === 'authorization_code') {
        const code = str(body, 'code');
        const verifier = str(body, 'code_verifier');
        const redirectUri = str(body, 'redirect_uri');
        if (!code || !verifier || !VERIFIER.test(verifier) || !redirectUri) return oauthError(reply, 'invalid_request');
        const pair = conns.exchangeCode({ code, codeVerifier: verifier, redirectUri, clientId });
        return pair ?? oauthError(reply, 'invalid_grant');
      }
      const refresh = str(body, 'refresh_token');
      if (!refresh) return oauthError(reply, 'invalid_request');
      return conns.refresh(refresh, clientId) ?? oauthError(reply, 'invalid_grant');
    });
  });

  // ---- the account's connections ----

  app.get('/api/auth/connections', async (req): Promise<McpConnectionView[]> => {
    const s = requireTotpIfNeeded(req);
    return conns.list(s.userId);
  });

  app.delete<{ Params: { id: string } }>('/api/auth/connections/:id', async (req, reply) => {
    const s = requireTotpIfNeeded(req);
    const conn = conns.list(s.userId).find((c) => c.id === req.params.id);
    if (!conn || !conns.revoke(s.userId, conn.id)) throw new PlatformError(404, 'not-found', t().errors.notFound);
    audit.append({ ...actor(s.user, req), action: 'mcp.connection.revoked', target: s.user.email, details: { client: conn.clientName } });
    return reply.status(204).send();
  });
}
