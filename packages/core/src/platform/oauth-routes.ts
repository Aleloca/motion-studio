import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { OAuthAuthorizeResponse, SessionView } from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { codeCheck, userActor as actor, type PlatformContext } from './auth-routes.ts';
import { PlatformError } from './guards.ts';
import { isLoopbackRedirect, PLUGIN_TOKEN_DAYS } from './plugin-tokens.ts';

/** The `client_id` of the plugin for local Claude Code (phase 7); a request without one is the plugin's too. */
export const PLUGIN_CLIENT_ID = 'motion-studio-mcp';

const tokenRequestSchema = z.object({
  grant_type: z.literal('authorization_code'),
  code: z.string().max(200),
  code_verifier: z.string().min(43).max(128),
  redirect_uri: z.string().max(200),
});

/**
 * The plugin's sign-in (phase 7), until it is retired: authorization code with PKCE and a loopback redirect (RFC 8252).
 * `/oauth/authorize` (oauth-server-routes.ts) lands the browser on the consent screen; approving it needs a complete
 * session, the second factor on and a fresh code. The plugin then exchanges the code at `/oauth/token` (no session) for a
 * 90-day token.
 */
export async function pluginAuthorize(
  ctx: PlatformContext, req: FastifyRequest, s: SessionView,
  body: { redirectUri: string; codeChallenge: string; state: string; clientName: string; code?: string | undefined },
): Promise<OAuthAuthorizeResponse> {
  const { accounts, audit, pluginTokens } = ctx;
  if (!isLoopbackRedirect(body.redirectUri)) throw new PlatformError(400, 'invalid-redirect', t().platform.pluginInvalidRedirect);
  if (!s.user.totpEnabled) throw new PlatformError(403, 'totp-required', t().platform.pluginTotpRequired);
  const given = body.code;
  const fresh = given !== undefined && await codeCheck(audit, s.user, req, () => accounts.verifyUserTotp(s.userId, given));
  if (!fresh) {
    audit.append({ ...actor(s.user, req), action: 'plugin.mfa_failed', target: s.user.email });
    throw new PlatformError(400, 'bad-totp', t().platform.badTotp);
  }
  const code = pluginTokens.createCode({
    userId: s.userId, codeChallenge: body.codeChallenge, redirectUri: body.redirectUri, clientName: body.clientName,
  });
  audit.append({ ...actor(s.user, req), action: 'plugin.authorized', target: s.user.email, details: { client: body.clientName } });
  const target = new URL(body.redirectUri);
  target.searchParams.set('code', code);
  target.searchParams.set('state', body.state);
  return { redirect: target.toString() };
}

/** The plugin's code exchange (called by the plugin, not a browser: no session). Every failure is the same `invalid_grant`. */
export function pluginToken(ctx: PlatformContext, req: FastifyRequest, reply: FastifyReply, raw: unknown) {
  const body = tokenRequestSchema.safeParse(raw ?? {});
  const out = body.success
    ? ctx.pluginTokens.exchange({ code: body.data.code, codeVerifier: body.data.code_verifier, redirectUri: body.data.redirect_uri })
    : null;
  if (!out) return reply.status(400).send({ error: 'invalid_grant' });
  ctx.audit.append({ ...actor(out.user, req), action: 'plugin.token.issued', target: out.user.email, details: { client: out.clientName } });
  return {
    access_token: out.token, token_type: 'Bearer', expires_in: PLUGIN_TOKEN_DAYS * 86_400, user: { email: out.user.email, name: out.user.name },
  };
}
