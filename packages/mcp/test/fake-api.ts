import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

export interface SeenRequest {
  method: string;
  path: string;
  body: unknown;
}
export type Route = (req: SeenRequest, res: ServerResponse) => void | Promise<void>;

/**
 * A fake Motion Studio API on 127.0.0.1 for the plugin's tools: `routes` by `METHOD /path` (the path decoded once, no query);
 * every request is recorded. `use()` points the plugin at it (`MOTION_STUDIO_SERVER` + `MOTION_STUDIO_TOKEN`).
 */
export async function fakeApi(routes: Record<string, Route>) {
  const seen: SeenRequest[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
    const r: SeenRequest = { method: req.method ?? 'GET', path, body: text ? JSON.parse(text) : undefined };
    seen.push(r);
    const route = routes[`${r.method} ${path}`];
    if (!route) {
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not found' }));
      return;
    }
    await route(r, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  const url = `http://127.0.0.1:${addr.port}`;
  const saved = { server: process.env.MOTION_STUDIO_SERVER, token: process.env.MOTION_STUDIO_TOKEN };
  return {
    url,
    seen,
    use() {
      process.env.MOTION_STUDIO_SERVER = url;
      process.env.MOTION_STUDIO_TOKEN = 'ms_test';
    },
    async close() {
      for (const [k, v] of [['MOTION_STUDIO_SERVER', saved.server], ['MOTION_STUDIO_TOKEN', saved.token]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export const json = (status: number, body: unknown): Route => (_req, res) => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};
