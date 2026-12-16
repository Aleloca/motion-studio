// The guide's demo Motion Studio: the real platform server and web UI on a demo data folder, with the demo agent in place of
// Claude Code, plain-HTTP cookies (local only), an in-memory bucket (the tests' MemoryObjectStore: storage reads as set up,
// nothing leaves the process; S3_* unset) and a random SECRET_KEY per run. The server's Whisper is a demo one: the search
// answers a fixed whisper.cpp (never run: the demo transcribes nothing) and the Small model is a sparse placeholder of its
// exact size, so neither the capture computer's own programs nor a missing model show. Started by
// site/scripts/guide/demo.mjs with tsx; prints the start-up lines (the first admin invite among them), then
// `READY <url>` once it listens.
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { startPlatformServer } from '../../../packages/core/src/platform/main.ts';
import { WHISPER_MODELS } from '../../../packages/core/src/transcription/models.ts';
import { MemoryObjectStore } from '../../../packages/core/test/helpers/memory-object-store.ts';

const { GUIDE_DATA_DIR: dataDir, GUIDE_AGENT: agent, GUIDE_WEB_DIR: webDir, GUIDE_SECRET_KEY: secretKey, GUIDE_ADMIN_EMAIL: adminEmail } = process.env;
// The key leaves the environment at once: no agent or tool the server starts may inherit it.
delete process.env.GUIDE_SECRET_KEY;
if (!dataDir || !agent || !secretKey || !adminEmail) throw new Error('GUIDE_DATA_DIR, GUIDE_AGENT, GUIDE_SECRET_KEY and GUIDE_ADMIN_EMAIL are required');

// The Small model in `<data>/whisper/`, sparse (no real disk used), at the size the server checks.
const small = WHISPER_MODELS.small;
mkdirSync(join(dataDir, 'whisper'), { recursive: true });
const fd = openSync(join(dataDir, 'whisper', small.file), 'w');
ftruncateSync(fd, small.sizeBytes);
closeSync(fd);
const DEMO_WHISPER = { engine: 'whisper.cpp' as const, program: '/usr/local/bin/whisper-cli', version: '1.7.5', model: '', gpu: null, source: 'detected' as const };

const server = await startPlatformServer({
  dataDir, secretKey, port: 0, host: '127.0.0.1', insecureCookies: true, adminEmail, claudeCommand: [agent], systemLocales: ['en-US'],
  ...(webDir && existsSync(webDir) ? { webDir } : {}),
  log: (line) => console.log(line),
  objectStore: new MemoryObjectStore(),
  // Only what Server status shows of the bucket: the store above takes precedence, nothing ever connects there.
  s3: { endpoint: 'https://s3.example.test', bucket: 'studio-demo', accessKey: 'demo', secretKey: 'demo', region: 'auto', pathStyle: true },
  whisperDetect: async () => [DEMO_WHISPER],
});
console.log(`READY ${server.url}`);
const stop = () => { server.close().then(() => process.exit(0), () => process.exit(1)); };
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, stop);
