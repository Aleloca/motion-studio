import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Api, ApiError } from '../src/client.ts';

const TOKEN = 'ms_secret-token-value';
const seen: IncomingMessage[] = [];
let http: Server;
let api: Api;

beforeAll(async () => {
  http = createServer((req, res) => {
    seen.push(req);
    const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.url === '/api/auth/me') return json(200, { user: { email: 'a@b.c', name: 'A' }, workspaces: [] });
    if (req.url === '/api/w/w1/gone') return json(401, { code: 'plugin-signed-out', error: 'Signed out' });
    if (req.url === '/api/w/w1/push') return json(422, { code: 'sync-problems', error: 'The push has problems', problems: ['a'] });
    if (req.url === '/api/w/w1/missing') return json(404, { code: 'not-found', error: 'No such project' });
    if (req.url === '/api/w/w1/file') return res.writeHead(200, { 'content-type': 'application/zip' }).end(Buffer.from('zip-bytes'));
    json(500, { error: 'unexpected' });
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  process.env.MOTION_STUDIO_SERVER = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  process.env.MOTION_STUDIO_TOKEN = TOKEN;
  api = await Api.connect();
});
afterAll(() => {
  delete process.env.MOTION_STUDIO_SERVER;
  delete process.env.MOTION_STUDIO_TOKEN;
  http.close();
});

describe('Api', () => {
  it('sends the token in the authorization header and nowhere in the URL', async () => {
    expect(await api.request('GET', '/api/auth/me')).toEqual({ user: { email: 'a@b.c', name: 'A' }, workspaces: [] });
    const req = seen.at(-1)!;
    expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(req.url).not.toContain(TOKEN);
    expect(api.token).toBe(TOKEN);
  });

  it('turns a 401 into the sign-in-again message', async () => {
    const err = await api.request('GET', '/api/w/w1/gone').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 401, message: 'The Motion Studio sign-in is not valid any more (revoked, expired or 2FA turned off). Use the login tool again.' });
  });

  it("carries the server's code and problems", async () => {
    const err = await api.request('POST', '/api/w/w1/push', { x: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 422, code: 'sync-problems', problems: ['a'], message: 'Motion Studio: The push has problems' });
  });

  it('streams a download to disk, and leaves nothing behind when it fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-mcp-dl-'));
    await api.download('/api/w/w1/file', join(dir, 'out.zip'));
    expect(await readFile(join(dir, 'out.zip'), 'utf8')).toBe('zip-bytes');
    expect(seen.at(-1)!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const err = await api.download('/api/w/w1/missing', join(dir, 'bad.zip')).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 404, code: 'not-found', message: 'Motion Studio: No such project' });
    expect(await readdir(dir)).toEqual(['out.zip']);
  });
});
