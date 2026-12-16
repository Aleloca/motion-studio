// Starts the guide's demo Motion Studio (demo-server.ts under tsx: the multi-user platform server) in a folder whose path
// names no user, and seeds it through the HTTP API as the UI would: the server admin from the first admin invite (password,
// then TOTP), the workspace, a member from a workspace invite, and the Claude account the demo agent answers for. Only demo
// people (`@example.test`) and no real token. Only the process started here is ever stopped; nothing is ever deleted.
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = join(HERE, '..', '..', '..');
const TSX = join(REPO, 'packages', 'core', 'node_modules', '.bin', 'tsx');

export const DEMO = {
  admin: { email: 'ada@example.test', name: 'Ada Park' },
  member: { email: 'leo@example.test', name: 'Leo Marin' },
  workspace: 'Studio North',
  account: 'Demo account',
};

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** The RFC 6238 code (SHA-1, 6 digits, 30 s) of a base32 secret at `now`. */
export function totpCode(secret, now = Date.now()) {
  let bits = 0, value = 0;
  const bytes = [];
  for (const ch of secret.replace(/=+$/, '').toUpperCase()) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; value &= (1 << bits) - 1; }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / 30)));
  const h = createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const off = h[h.length - 1] & 15;
  const n = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(n % 1_000_000).padStart(6, '0');
}

export async function startDemo({ root }) {
  // Never deletes anything: a demo folder from an earlier run must be removed by hand (or another GUIDE_DEMO chosen).
  if (existsSync(root) && readdirSync(root).length > 0) throw new Error(`${root} is not empty: remove it, or set GUIDE_DEMO to a new folder`);
  const dirs = { data: join(root, 'data'), home: join(root, 'home'), config: join(root, 'config'), bin: join(root, 'bin'), files: join(root, 'files') };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  // The agent is copied next to the demo, so any path the app shows is the demo's, never the repository's.
  const agent = join(dirs.bin, 'claude');
  copyFileSync(join(HERE, 'demo-agent.mjs'), agent);
  chmodSync(agent, 0o755);
  const hold = join(root, 'hold');
  const approve = join(root, 'approve');
  // Only what the server and the demo agent need: no provider key, no S3_*, no Claude token, HOME and config inside the demo.
  const keep = ['PATH', 'LANG', 'TERM', 'USER', 'SHELL', 'TMPDIR'];
  const env = {
    ...Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])),
    HOME: dirs.home, XDG_CONFIG_HOME: dirs.config, MOTION_STUDIO_CONFIG_DIR: dirs.config,
    GUIDE_DATA_DIR: dirs.data, GUIDE_AGENT: agent, GUIDE_SECRET_KEY: randomBytes(32).toString('hex'), GUIDE_ADMIN_EMAIL: DEMO.admin.email,
    GUIDE_HOLD: hold, GUIDE_APPROVE: approve, ...(process.env.GUIDE_AGENT_LOG ? { GUIDE_AGENT_LOG: process.env.GUIDE_AGENT_LOG } : {}),
    GUIDE_WEB_DIR: join(REPO, 'packages', 'web', 'dist'),
    GUIDE_COMPOSITIONS: join(REPO, 'site', 'compositions'), GUIDE_FONTS: join(REPO, 'site', 'src', 'assets', 'fonts'),
  };
  const proc = spawn(TSX, [join(HERE, 'demo-server.ts')], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stderr.on('data', (d) => { log += d; });
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`demo server did not start:\n${log.slice(-2000)}`)), 60_000);
    proc.stdout.on('data', (d) => {
      log += d;
      const m = /^READY (\S+)$/m.exec(log);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`demo server exited (${code}):\n${log.slice(-2000)}`)); });
  });

  async function stop() {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    const gone = new Promise((r) => proc.once('exit', r));
    proc.kill('SIGTERM');
    let timer;
    await Promise.race([gone, new Promise((r) => { timer = setTimeout(r, 15_000); })]);
    clearTimeout(timer);
    if (proc.exitCode === null && proc.signalCode === null) { proc.kill('SIGKILL'); await gone; }
  }

  /** One request as the UI sends it (same origin); `cookie` null: signed out. Returns the JSON body and the new cookie. */
  const send = async (cookie, method, path, body) => {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        origin: url, ...(cookie ? { cookie } : {}),
        ...(body === undefined || body instanceof FormData ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data)}`);
    return { data, cookie: res.headers.get('set-cookie')?.split(';')[0] ?? null };
  };
  const tokenOf = (link) => /\/invite\/([^/?#\s]+)/.exec(link)?.[1];

  try {
    // The first server admin, from the invite the server printed once: a password, then TOTP with the secret kept here.
    const adminInvite = /First admin invite: (\S+)/.exec(log)?.[1];
    if (!adminInvite) throw new Error(`no first admin invite was printed:\n${log.slice(-2000)}`);
    const password = `demo-${randomBytes(9).toString('base64url')}`;
    const accepted = await send(null, 'POST', `/api/auth/invite/${tokenOf(adminInvite)}`, { name: DEMO.admin.name, password });
    const cookie = accepted.cookie;
    if (!cookie) throw new Error('accepting the admin invite gave no session cookie');
    const { secret } = (await send(cookie, 'POST', '/api/account/totp/begin', { password })).data;
    // The server refuses a code whose 30 s step is not newer than the last one used: remember the step enrolment used.
    let lastStep = Math.floor(Date.now() / 30_000);
    await send(cookie, 'POST', '/api/account/totp/confirm', { code: totpCode(secret, lastStep * 30_000) });
    /** A code of a step newer than the last one used (waits up to 30 s for it), so any caller may sign in with it. */
    const totp = async () => {
      const step = Math.max(lastStep + 1, Math.floor(Date.now() / 30_000));
      const wait = step * 30_000 - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait + 200));
      lastStep = step;
      return totpCode(secret, step * 30_000 + 1000);
    };

    const api = async (method, path, body) => (await send(cookie, method, path, body)).data;

    const ws = await api('POST', '/api/admin/workspaces', { name: DEMO.workspace });
    // The member, as the workspace's Members screen invites them; the link is opened signed out.
    const { link } = await api('POST', `/api/w/${ws.id}/invites`, { email: DEMO.member.email, role: 'member' });
    const memberPassword = `demo-${randomBytes(9).toString('base64url')}`;
    await send(null, 'POST', `/api/auth/invite/${tokenOf(link)}`, { name: DEMO.member.name, password: memberPassword });
    // The Claude account: the server checks the token by running its `claude` command, the demo agent, which accepts it.
    const account = await api('POST', '/api/admin/claude-accounts', { label: DEMO.account, kind: 'oauth-token', secret: 'demo-token-not-a-real-one' });
    await api('PUT', `/api/admin/workspaces/${ws.id}/claude-accounts`, { accountIds: [account.id] });

    return {
      url,
      admin: { email: DEMO.admin.email, password, totp },
      member: { email: DEMO.member.email, password: memberPassword },
      // The workspace's pages live at `/w/<id>/`: its id is its path segment.
      workspace: { id: ws.id, slug: ws.id },
      api, stop,
      /** A project's folder on disk (the platform keeps each workspace's projects under its data folder). */
      projectDir: (slug) => join(dirs.data, 'workspaces', ws.id, 'projects', slug),
      /** Runs a seeding script of this folder under tsx (it uses the app's own writers), with the server's own environment. */
      seed(script, ...args) {
        const r = spawnSync(TSX, [join(HERE, script), ...args], { env, encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`${script} failed: ${r.stderr.slice(-1500)}`);
        return r.stdout.trim();
      },
      dirs, hold, approve, log: () => log,
    };
  } catch (err) {
    await stop();
    throw err;
  }
}
