import { scrubPlatformEnv } from '../secrets/vault.ts';
import { failStart, runServer, serverConfigFromEnv } from './server.ts';

/**
 * The platform server from the source tree (`pnpm platform:dev`): the production entry (`server.ts`, which documents the
 * environment) plus two development-only switches, MS_DEV_UI_ORIGIN and PLATFORM_INSECURE_COOKIES (see CONTRIBUTING.md).
 * Run with node's `--disable-warning=ExperimentalWarning` (node:sqlite).
 */
// Read once, then removed from the process environment: no agent, MCP server or tool the server starts inherits them.
const env = { ...process.env };
scrubPlatformEnv();

async function main() {
  await runServer(serverConfigFromEnv(env, {
    insecureCookies: env.PLATFORM_INSECURE_COOKIES === '1',
    ...(env.MS_DEV_UI_ORIGIN ? { devUiOrigin: env.MS_DEV_UI_ORIGIN } : {}),
  }));
}

main().catch(failStart);
