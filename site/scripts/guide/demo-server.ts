// The guide's demo Motion Studio: the real platform server and web UI on a demo data folder, with the demo agent in place of
// Claude Code, plain-HTTP cookies (local only), no bucket (S3_* unset) and a random SECRET_KEY per run. Started by
// site/scripts/guide/demo.mjs with tsx; prints the start-up lines (the first admin invite among them), then
// `READY <url>` once it listens.
import { existsSync } from 'node:fs';
import { startPlatformServer } from '../../../packages/core/src/platform/main.ts';

const { GUIDE_DATA_DIR: dataDir, GUIDE_AGENT: agent, GUIDE_WEB_DIR: webDir, GUIDE_SECRET_KEY: secretKey, GUIDE_ADMIN_EMAIL: adminEmail } = process.env;
// The key leaves the environment at once: no agent or tool the server starts may inherit it.
delete process.env.GUIDE_SECRET_KEY;
if (!dataDir || !agent || !secretKey || !adminEmail) throw new Error('GUIDE_DATA_DIR, GUIDE_AGENT, GUIDE_SECRET_KEY and GUIDE_ADMIN_EMAIL are required');

const server = await startPlatformServer({
  dataDir, secretKey, port: 0, host: '127.0.0.1', insecureCookies: true, adminEmail, claudeCommand: [agent], systemLocales: ['en-US'],
  ...(webDir && existsSync(webDir) ? { webDir } : {}),
  log: (line) => console.log(line),
});
console.log(`READY ${server.url}`);
const stop = () => { server.close().then(() => process.exit(0), () => process.exit(1)); };
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, stop);
