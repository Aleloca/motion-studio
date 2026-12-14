import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { scrubPlatformEnv } from '../secrets/vault.ts';
import { loadSecretKey } from './crypto.ts';
import { checkOrigin, parsePreviewOrigin, parseTrustProxy, startPlatformServer, type PlatformServerOptions } from './main.ts';
import { parseS3Env } from './storage/s3-config.ts';

/**
 * The platform server's production entry (server phase 8a): `pnpm --filter @motion-studio/core start`, or the image's
 * command. It runs through `tsx` (the core uses TS parameter properties, which Node's type stripping refuses), with node's
 * `--disable-warning=ExperimentalWarning` (node:sqlite).
 *
 * Environment: DATA_DIR, SECRET_KEY, PORT, PLATFORM_ORIGIN, PREVIEW_ORIGIN, ADMIN_EMAIL, ADMIN_INVITE_REISSUE,
 * PLATFORM_TRUST_PROXY, S3_ENDPOINT/S3_BUCKET/S3_ACCESS_KEY/S3_SECRET_KEY/S3_REGION (+ S3_PATH_STYLE), and for the programs
 * MOTION_STUDIO_CLAUDE_COMMAND and CHROME_PATH (see docs/self-hosting.md). Cookies are always Secure here: the development
 * switches (PLATFORM_INSECURE_COOKIES, MS_DEV_UI_ORIGIN) are read by `dev.ts` only. The web build is served from
 * `packages/web/dist`.
 */

const WEB_DIR = fileURLToPath(new URL('../../../web/dist', import.meta.url));

/** The development-only options `dev.ts` adds; the production entry never sets them. */
export type DevServerOptions = Pick<PlatformServerOptions, 'insecureCookies' | 'devUiOrigin'>;

/**
 * The server's options from `env`, checked in full before anything starts: a missing or wrong value throws an `Error` whose
 * one-line message names the variable (and never quotes a secret). `dev` carries `dev.ts`'s development switches.
 */
export function serverConfigFromEnv(env: NodeJS.ProcessEnv, dev: DevServerOptions = {}): PlatformServerOptions {
  if (!env.DATA_DIR) throw new Error('DATA_DIR is required: the folder of the platform database and the workspaces');
  if (!env.SECRET_KEY) throw new Error('SECRET_KEY is required: 32 random bytes as 64 hex characters (e.g. `openssl rand -hex 32`)');
  loadSecretKey(env.SECRET_KEY); // throws on a key that is not 32 bytes
  const port = env.PORT ? Number(env.PORT) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) throw new Error(`PORT must be a port number; got "${env.PORT}"`);
  const origin = checkOrigin({ ...(env.PLATFORM_ORIGIN ? { origin: env.PLATFORM_ORIGIN } : {}), ...dev });
  parsePreviewOrigin(env.PREVIEW_ORIGIN, { ...(origin ? { origin } : {}), insecureCookies: dev.insecureCookies === true });
  const trustProxy = parseTrustProxy(env.PLATFORM_TRUST_PROXY);
  const s3 = parseS3Env(env); // throws on a partial set, naming the missing variables
  return {
    dataDir: env.DATA_DIR,
    secretKey: env.SECRET_KEY,
    ...(port !== undefined ? { port } : {}),
    ...(env.PLATFORM_ORIGIN ? { origin: env.PLATFORM_ORIGIN } : {}),
    ...(env.PREVIEW_ORIGIN ? { previewOrigin: env.PREVIEW_ORIGIN } : {}),
    ...(env.ADMIN_EMAIL ? { adminEmail: env.ADMIN_EMAIL } : {}),
    reissueAdminInvite: env.ADMIN_INVITE_REISSUE === '1',
    // Checked once the database is open (after a restore from the bucket): no admin and no live admin invite.
    requireAdminEmail: true,
    ...(trustProxy ? { trustProxy } : {}),
    webDir: WEB_DIR,
    s3,
    ...dev,
  };
}

/** Starts the server with `opts` and stops it on SIGINT or SIGTERM. */
export async function runServer(opts: PlatformServerOptions): Promise<void> {
  const server = await startPlatformServer(opts);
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

/** A start error as one line, exit code 1. */
export function failStart(err: unknown): void {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}

export async function main(): Promise<void> {
  // Read once, then removed from the process environment: no agent, MCP server or tool the server starts inherits them.
  const env = { ...process.env };
  scrubPlatformEnv();
  await runServer(serverConfigFromEnv(env));
}

const isEntry = (() => {
  try { return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
})();
if (isEntry) main().catch(failStart);
