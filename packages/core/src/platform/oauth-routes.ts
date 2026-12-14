import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { oauthAuthorizeRequestSchema, type OAuthAuthorizeResponse, type User } from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { AccountError } from './accounts.ts';
import { parseBody, type PlatformContext } from './auth-routes.ts';
import { PlatformError, requireTotpIfNeeded } from './guards.ts';
import { isLoopbackRedirect, PLUGIN_TOKEN_DAYS } from './plugin-tokens.ts';

const MINUTE = 60_000;

const tokenRequestSchema = z.object({
  grant_type: z.literal('authorization_code'),
  code: z.string().max(200),
  code_verifier: z.string().min(43).max(128),
  redirect_uri: z.string().max(200),
});

const actor = (user: Pick<User, 'id' | 'email'>, req: FastifyRequest) =>
  ({ actorType: 'user' as const, actorId: user.id, actorLabel: user.email, ip: req.ip });

/**
 * The plugin's sign-in (phase 7): authorization code with PKCE and a loopback redirect (RFC 8252). The plugin opens
 * `/oauth/authorize` in the browser, which lands on the consent screen; approving it needs a complete session, the second
 * factor on and a fresh code. The plugin then exchanges the code at `/oauth/token` (no session) for a 90-day token.
 */
export function registerOAuthRoutes(app: FastifyInstance, ctx: PlatformContext): void {
  const { accounts, audit, pluginTokens } = ctx;

  app.get('/oauth/authorize', async (req, reply) => {
    const q = req.url.indexOf('?');
    const query = q < 0 ? '' : req.url.slice(q + 1);
    return reply.redirect(`/#/connect${query ? `?${query}` : ''}`, 302);
  });

  // Same-origin by the root's originCheck (a state-changing request).
  app.post('/api/auth/oauth/authorize', async (req): Promise<OAuthAuthorizeResponse> => {
    const s = requireTotpIfNeeded(req);
    ctx.rateLimit(`oauth-authorize:${s.userId}`, 20, MINUTE);
    const body = parseBody(oauthAuthorizeRequestSchema, req.body);
    if (!isLoopbackRedirect(body.redirectUri)) throw new PlatformError(400, 'invalid-redirect', t().platform.pluginInvalidRedirect);
    if (!s.user.totpEnabled) throw new PlatformError(403, 'totp-required', t().platform.pluginTotpRequired);
    let fresh: boolean;
    try {
      fresh = accounts.verifyUserTotp(s.userId, body.code);
    } catch (err) {
      if (err instanceof AccountError && err.accountCode === 'locked') {
        audit.append({ ...actor(s.user, req), action: 'auth.locked', target: s.user.email, details: { factor: 'totp' } });
      }
      throw err;
    }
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
  });

  // Called by the plugin, not a browser: no session. Every failure is the same `invalid_grant`.
  app.post('/oauth/token', async (req, reply) => {
    ctx.rateLimit(`oauth-token:${req.ip}`, 20, MINUTE);
    reply.header('Cache-Control', 'no-store');
    const body = tokenRequestSchema.safeParse(req.body ?? {});
    const out = body.success
      ? pluginTokens.exchange({ code: body.data.code, codeVerifier: body.data.code_verifier, redirectUri: body.data.redirect_uri })
      : null;
    if (!out) return reply.status(400).send({ error: 'invalid_grant' });
    audit.append({ ...actor(out.user, req), action: 'plugin.token.issued', target: out.user.email, details: { client: out.clientName } });
    return {
      access_token: out.token, token_type: 'Bearer', expires_in: PLUGIN_TOKEN_DAYS * 86_400, user: { email: out.user.email, name: out.user.name },
    };
  });
}
