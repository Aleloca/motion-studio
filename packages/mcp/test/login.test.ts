import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile }));

const { beginLogin, pendingLogin } = await import('../src/login.ts');
const { readCredentials } = await import('../src/config.ts');

const tokenBodies: Record<string, string>[] = [];
let http: Server;
let server: string;

beforeAll(async () => {
  http = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c));
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/oauth/token') return void res.writeHead(404).end();
      tokenBodies.push(JSON.parse(raw));
      res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ access_token: 'ms_issued', token_type: 'Bearer', expires_in: 7776000, user: { email: 'ada@example.com', name: 'Ada' } }));
    });
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  server = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  process.env.MOTION_STUDIO_NO_BROWSER = '1';
});
afterAll(() => {
  delete process.env.MOTION_STUDIO_NO_BROWSER;
  http.close();
});

describe('beginLogin', () => {
  it('opens nothing with MOTION_STUDIO_NO_BROWSER=1, and builds a PKCE S256 URL with a loopback redirect', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const login = await beginLogin(server);
    expect(execFile).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(`Motion Studio login: open ${login.url}`);
    stderr.mockRestore();
    const u = new URL(login.url);
    expect(u.origin + u.pathname).toBe(`${server}/oauth/authorize`);
    const q = u.searchParams;
    expect(q.get('response_type')).toBe('code');
    expect(q.get('client_id')).toBe('motion-studio-mcp');
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('code_challenge')).toMatch(/^[\w-]{43}$/);
    expect(q.get('client_name')).toMatch(/^Claude Code on .+/);
    const redirect = new URL(q.get('redirect_uri')!);
    expect(redirect.protocol).toBe('http:');
    expect(redirect.hostname).toBe('127.0.0.1');
    expect(redirect.port).toMatch(/^\d+$/);
    expect(redirect.pathname).toBe('/callback');
    expect(pendingLogin()?.url).toBe(login.url);
    expect(await beginLogin(server)).toBe(login);
  });

  it('answers 400 to a callback with the wrong state, and saves nothing', async () => {
    const q = new URL(pendingLogin()!.url).searchParams;
    const r = await fetch(`${q.get('redirect_uri')}?code=c1&state=wrong`);
    expect(r.status).toBe(400);
    expect(tokenBodies).toEqual([]);
    expect((await readCredentials()).servers).toEqual({});
  });

  it('exchanges the code on the right callback, saves the token and resolves done', async () => {
    const login = pendingLogin()!;
    const q = new URL(login.url).searchParams;
    const r = await fetch(`${q.get('redirect_uri')}?code=c1&state=${q.get('state')}`);
    expect(r.status).toBe(200);
    await expect(login.done).resolves.toEqual({ server, email: 'ada@example.com', name: 'Ada' });
    expect(tokenBodies).toHaveLength(1);
    const body = tokenBodies[0]!;
    expect(body).toMatchObject({ grant_type: 'authorization_code', code: 'c1', redirect_uri: q.get('redirect_uri') });
    expect(createHash('sha256').update(body.code_verifier!).digest('base64url')).toBe(q.get('code_challenge'));
    const creds = await readCredentials();
    expect(creds.default).toBe(server);
    expect(creds.servers[server]).toMatchObject({ token: 'ms_issued', email: 'ada@example.com', name: 'Ada' });
    expect(Date.parse(creds.servers[server]!.expiresAt)).toBeGreaterThan(Date.now() + 89 * 86_400_000);
    expect(pendingLogin()).toBeUndefined();
  });
});
