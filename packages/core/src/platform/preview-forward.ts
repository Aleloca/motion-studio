import { request } from 'node:http';
import type { FastifyInstance } from 'fastify';
import type { CompositionServer } from '../compositions/composition-server.ts';

/**
 * Server phase 6: the request headers the composition server is given, and only these. Never `cookie`, `authorization` or
 * `x-forwarded-*` (the composition server serves agent-written code: no credential of the platform reaches it), nor the
 * hop-by-hop ones. `host` is kept (the composition server checks it), with the range, fetch-metadata and `origin` headers
 * its own checks read.
 */
const FORWARDED_HEADERS = [
  'host', 'range', 'if-range', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site', 'origin',
  'accept', 'accept-language', 'user-agent', 'cache-control', 'pragma',
] as const;

/** Response headers never passed back: those of one connection, and `set-cookie` (the preview host sets no cookie). */
const DROPPED_BACK = new Set(['set-cookie', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

export interface PreviewForwardOptions {
  /** The host of `PREVIEW_ORIGIN` (`preview.studio.example.com`, `preview.localhost:4400`), as a `Host` header names it. */
  previewHost: string | (() => string);
  /** The platform's one composition server (started on first use). */
  server: () => Promise<CompositionServer>;
}

/**
 * Server phase 6: a request whose `Host` is the preview host goes to the composition server on `127.0.0.1:<port>` and
 * nowhere else (no API, no static file, no cookie); every other host passes on. Registered first among the root app's
 * `onRequest` hooks, so nothing of the platform runs for a preview request. A composition server that is not running, or
 * does not answer, gives 502 with no body.
 */
export function registerPreviewForward(app: FastifyInstance, o: PreviewForwardOptions): void {
  const previewHost = typeof o.previewHost === 'function' ? o.previewHost : () => o.previewHost as string;
  app.addHook('onRequest', async (req, reply) => {
    if (req.headers.host?.toLowerCase() !== previewHost().toLowerCase()) return;
    reply.hijack();
    // No request body is forwarded (below): whatever one came is read and dropped now, so no unread byte is left on a
    // keep-alive socket for the next request on it to trip over.
    req.raw.resume();
    const res = reply.raw;
    const badGateway = () => {
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(502, { 'content-length': '0' });
      res.end();
    };
    const server = await o.server().catch(() => null);
    if (!server) return badGateway();
    const headers: Record<string, string | string[]> = {};
    for (const name of FORWARDED_HEADERS) {
      const v = req.headers[name];
      if (v !== undefined) headers[name] = v;
    }
    headers.host = previewHost().toLowerCase();
    // No request body: the composition server answers GET and HEAD only (405 to anything else).
    const out = request({ host: '127.0.0.1', port: server.port, method: req.method, path: req.raw.url ?? '/', headers }, (answer) => {
      const back: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(answer.headers)) if (v !== undefined && !DROPPED_BACK.has(k)) back[k] = v;
      res.writeHead(answer.statusCode ?? 502, back);
      answer.pipe(res);
      answer.on('error', () => res.destroy());
    });
    out.on('error', badGateway);
    res.on('close', () => { if (!res.writableFinished) out.destroy(); });
    out.end();
  });
}
