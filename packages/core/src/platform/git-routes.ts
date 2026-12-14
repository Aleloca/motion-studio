import { dirname, join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { User } from '@motion-studio/shared';
import { inspectGitSafety } from '../git-safety.ts';
import { t } from '../i18n.ts';
import { ProjectQuarantinedError } from '../project-integrity.ts';
import { auditActorOf } from './audit.ts';
import type { PlatformContext } from './auth-routes.ts';
import { GitGateway, PLUGIN_GIT_RATE } from './git-gateway.ts';
import { PlatformError, pluginSignIn, pluginWorkspaceActor, type PluginSignIn } from './guards.ts';
import type { WorkspaceHost } from './workspace-host.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const notFound = () => new PlatformError(404, 'not-found', t().errors.notFound);

/** The media type of a Content-Type header, lowercased and without parameters. */
const mediaType = (header: string | undefined) => (header ?? '').split(';', 1)[0]!.trim().toLowerCase();

/** The `Authorization: Basic` password (the token; the user name is ignored), or undefined. */
function basicPassword(header: string | undefined): string | undefined {
  const m = /^Basic[ \t]+([A-Za-z0-9+/=]+)\s*$/i.exec(header?.trim() ?? '');
  if (!m) return undefined;
  const pair = Buffer.from(m[1]!, 'base64').toString('utf8');
  const colon = pair.indexOf(':');
  return colon < 0 ? undefined : pair.slice(colon + 1);
}

/**
 * Who sends a git request: the plugin token as `Authorization: Bearer` (already resolved by the platform's first hook) or as
 * the password of HTTP Basic (for a plain `git clone`). A cookie session alone is not enough: git is the plugin's only.
 */
function gitSignIn(ctx: PlatformContext, req: FastifyRequest): { user: User; plugin: PluginSignIn } {
  const { plugin, session } = req.platform;
  if (plugin && session) return { user: session.user, plugin };
  const password = basicPassword(req.headers.authorization);
  if (password) {
    const out = pluginSignIn(ctx.pluginTokens, password);
    return { user: out.user, plugin: out.plugin };
  }
  throw new PlatformError(401, 'plugin-signed-out', t().platform.pluginGitSignIn);
}

/**
 * Server phase 7: the project sources over git's smart HTTP, `/git/<ws>/<slug>.git`, for the plugin of a local Claude Code.
 * Fetches (`git-upload-pack`) come from the project's own repository, after the same safety checks as every core git call;
 * pushes (`git-receive-pack`) go to the project's quarantine repository (GitGateway), in `refs/incoming/<id>` only. The
 * person's role rules are the plugin's (a viewer is refused, a server admin who is no member is a workspace admin).
 */
export async function registerGitRoutes(
  app: FastifyInstance, ctx: PlatformContext, o: { host: WorkspaceHost; gateway: GitGateway },
): Promise<void> {
  const { host, gateway } = o;
  await app.register(async (r) => {
    // Pack data is streamed to git as it arrives, never buffered.
    r.addContentTypeParser(
      ['application/x-git-upload-pack-request', 'application/x-git-receive-pack-request'],
      (_req, payload, done) => done(null, payload),
    );
    // Any sign-in refusal (none, revoked, expired, 2FA off) is the challenge git understands: it then fails, or asks its
    // credential helper, instead of reading a JSON body. Everything else is the platform's `{ code, error }`.
    r.setErrorHandler((error, _req, reply) => {
      if (error instanceof PlatformError && error.status === 401) {
        return reply.code(401).header('WWW-Authenticate', 'Basic realm="Motion Studio"').type('text/plain; charset=utf-8')
          .send(`${t().platform.pluginGitSignIn}\n`);
      }
      throw error;
    });

    r.route({
      method: ['GET', 'POST'],
      url: '/git/:ws/:repo/*',
      handler: async (req, reply) => {
        const { ws, repo, '*': rest } = req.params as { ws: string; repo: string; '*': string };
        const service = GitGateway.service(rest, req.query as Record<string, string | undefined>, req.method);
        if (!UUID.test(ws) || !repo.endsWith('.git') || !service) throw notFound();
        const slug = repo.slice(0, -4);
        // A POST carries the service's own request type, streamed to git: any other body (JSON, text, none) never reaches it.
        if (req.method === 'POST' && mediaType(req.headers['content-type']) !== `application/x-${service}-request`) {
          return reply.code(415).send({ code: 'invalid-request', error: t().platform.invalidRequest });
        }

        const { user, plugin } = gitSignIn(ctx, req);
        ctx.rateLimit(`plugin-git:${plugin.tokenId}`, PLUGIN_GIT_RATE.max, PLUGIN_GIT_RATE.windowMs);
        const { actor } = pluginWorkspaceActor(ctx.workspaces, user, ws, plugin);
        const projectDir = await host.projectDirOf(ws, slug);
        if (!(await gateway.available())) throw new PlatformError(503, 'git-unavailable', t().platform.gitUnavailable);

        // The project's repository is read (a fetch, or the objects a push borrows): it must pass the core's checks first.
        try { await host.integrity.assertUsable(projectDir); } catch (err) {
          if (err instanceof ProjectQuarantinedError) throw new PlatformError(409, 'git-unsafe', err.message);
          throw err;
        }
        const problem = await inspectGitSafety(projectDir);
        if (problem !== null) throw new PlatformError(409, 'git-unsafe', problem);

        if (req.method === 'POST') {
          ctx.audit.append({
            ...auditActorOf({ ...actor, ip: req.ip }), workspaceId: ws, target: slug,
            action: service === 'git-upload-pack' ? 'source.fetch' : 'source.upload',
          });
        }
        if (service === 'git-upload-pack') {
          // GIT_PROJECT_ROOT is the workspace's projects folder; hooks and the fsmonitor never run, and it never takes a push.
          await gateway.serve(req, reply, {
            gitDir: join(projectDir, '.git'), root: dirname(projectDir), rest, remoteUser: user.email,
            config: [['core.hooksPath', '/dev/null'], ['core.fsmonitor', 'false'], ['http.receivepack', 'false']],
          });
        } else {
          const gitDir = await gateway.ensureIncoming(ws, slug, projectDir);
          await gateway.serve(req, reply, { gitDir, rest, remoteUser: user.email });
        }
      },
    });
  });
}
