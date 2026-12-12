import { fileURLToPath } from 'node:url';
import { scrubPlatformEnv } from '../secrets/vault.ts';
import { parseTrustProxy, startPlatformServer } from './main.ts';
import { parseS3Env } from './storage/s3-config.ts';

/**
 * The platform server from the source tree (`pnpm platform:dev`). Run with node's `--disable-warning=ExperimentalWarning`
 * (node:sqlite). Environment: DATA_DIR, SECRET_KEY, PORT, PLATFORM_ORIGIN, PREVIEW_ORIGIN, MS_DEV_UI_ORIGIN, ADMIN_EMAIL, PLATFORM_INSECURE_COOKIES,
 * PLATFORM_TRUST_PROXY, ADMIN_INVITE_REISSUE, S3_ENDPOINT/S3_BUCKET/S3_ACCESS_KEY/S3_SECRET_KEY/S3_REGION (+ S3_PATH_STYLE) (see CONTRIBUTING.md). The web build is served from `packages/web/dist` when it exists.
 */
// Read once, then removed from the process environment: no agent, MCP server or tool the server starts inherits them.
const env = { ...process.env };
scrubPlatformEnv();
const WEB_DIR = fileURLToPath(new URL('../../../web/dist', import.meta.url));

async function main() {
  if (!env.DATA_DIR) throw new Error('DATA_DIR is required: the folder of the platform database and the workspaces');
  if (!env.SECRET_KEY) throw new Error('SECRET_KEY is required: 32 random bytes as 64 hex characters (e.g. `openssl rand -hex 32`)');
  const port = env.PORT ? Number(env.PORT) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) throw new Error(`PORT must be a port number; got "${env.PORT}"`);
  const trustProxy = parseTrustProxy(env.PLATFORM_TRUST_PROXY);
  const s3 = parseS3Env(env); // throws on a partial set, naming the missing variables
  const server = await startPlatformServer({
    dataDir: env.DATA_DIR,
    secretKey: env.SECRET_KEY,
    ...(port !== undefined ? { port } : {}),
    ...(env.PLATFORM_ORIGIN ? { origin: env.PLATFORM_ORIGIN } : {}),
    ...(env.PREVIEW_ORIGIN ? { previewOrigin: env.PREVIEW_ORIGIN } : {}),
    ...(env.MS_DEV_UI_ORIGIN ? { devUiOrigin: env.MS_DEV_UI_ORIGIN } : {}),
    ...(env.ADMIN_EMAIL ? { adminEmail: env.ADMIN_EMAIL } : {}),
    insecureCookies: env.PLATFORM_INSECURE_COOKIES === '1',
    reissueAdminInvite: env.ADMIN_INVITE_REISSUE === '1',
    ...(trustProxy ? { trustProxy } : {}),
    webDir: WEB_DIR,
    s3,
  });
  console.log(`Motion Studio platform at ${server.url}`);
  // A clean close exits 0; a failed one exits 1; one that hangs is cut after 60 s (the bucket flush may take up to 50 s).
  const stop = () => {
    setTimeout(() => { console.error('Shutdown timed out after 60 s'); process.exit(1); }, 60_000).unref();
    server.close().then(() => process.exit(0), (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
