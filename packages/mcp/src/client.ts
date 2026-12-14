import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { rename, rm, stat } from 'node:fs/promises';
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { pipeline } from 'node:stream/promises';
import { normalizeServer, readCredentials, type ServerCredentials } from './config.ts';

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
export const SIGNED_OUT_MESSAGE = 'The Motion Studio sign-in is not valid any more (revoked, expired or 2FA turned off). Use the login tool again.';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The server's error code (`plugin-signed-out`, `sync-behind`, `locked`, …), when it sent one. */
    readonly code?: string,
    /** Every problem the server listed (e.g. a refused push). */
    readonly problems?: string[],
    /** The server's whole answer (e.g. a 423's `lock`, who holds it). */
    readonly body?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function readAll(res: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of res) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The error of a non-2xx answer: a 401 always means «sign in again», whatever the server's text. */
function apiError(status: number, text: string): ApiError {
  const data = parse(text);
  const o = data && typeof data === 'object' ? (data as { error?: unknown; code?: unknown; problems?: unknown }) : {};
  if (status === 401) return new ApiError(401, SIGNED_OUT_MESSAGE, typeof o.code === 'string' ? o.code : 'plugin-signed-out');
  const msg = typeof o.error === 'string' ? o.error : typeof data === 'string' && data.trim() ? data.trim().slice(0, 200) : `HTTP ${status}`;
  const problems = Array.isArray(o.problems) ? o.problems.map(String) : undefined;
  return new ApiError(status, `Motion Studio: ${msg}`, typeof o.code === 'string' ? o.code : undefined, problems, data);
}

/** A request body: its type, its exact length, and its parts in order (a stream is opened when its turn comes). */
interface Payload {
  type: string;
  length: number;
  parts: Array<Buffer | (() => NodeJS.ReadableStream)>;
}

async function writePayload(req: ClientRequest, payload: Payload | undefined): Promise<void> {
  for (const part of payload?.parts ?? []) {
    if (Buffer.isBuffer(part)) {
      if (!req.write(part)) await new Promise<void>((r) => { req.once('drain', r); req.once('close', r); });
      continue;
    }
    await pipeline(part(), req, { end: false });
  }
  req.end();
}

/**
 * HTTP client for a Motion Studio server, authenticated as the signed-in person (Bearer token in the
 * `authorization` header, never in a URL). Over `node:http(s)`, not `fetch`: undici cuts a request whose answer
 * sends no headers for 5 minutes, and a push or a render can take longer.
 */
export class Api {
  constructor(
    readonly server: string,
    private readonly creds: ServerCredentials,
  ) {}

  get user(): { email: string; name: string } {
    return { email: this.creds.email, name: this.creds.name };
  }

  /** For git over HTTP (sent as a header through the environment, never written down). */
  get token(): string {
    return this.creds.token;
  }

  /** The API of a server (or the default one), from the credentials file. `MOTION_STUDIO_SERVER` + `MOTION_STUDIO_TOKEN` override it (tests). */
  static async connect(server?: string): Promise<Api> {
    if (process.env.MOTION_STUDIO_TOKEN && process.env.MOTION_STUDIO_SERVER) {
      return new Api(normalizeServer(process.env.MOTION_STUDIO_SERVER), { token: process.env.MOTION_STUDIO_TOKEN, email: '', name: '', expiresAt: '' });
    }
    const creds = await readCredentials();
    const url = server ? normalizeServer(server) : creds.default;
    if (!url) throw new Error('Not signed in to Motion Studio. Use the login tool with the server address (e.g. motion.example.com).');
    const c = creds.servers[url];
    if (!c) throw new Error(`Not signed in to ${url}. Use the login tool.`);
    if (Date.parse(c.expiresAt) < Date.now()) throw new Error(`The sign-in to ${url} expired. Use the login tool again.`);
    return new Api(url, c);
  }

  /** One request; resolves with the answer when it is 2xx and has headers. The caller consumes or discards the body. */
  private send(method: string, path: string, body: string | Payload | undefined, timeoutMs: number): Promise<IncomingMessage> {
    const url = new URL(path, this.server);
    const headers: Record<string, string> = { authorization: `Bearer ${this.creds.token}`, accept: 'application/json' };
    const payload: Payload | undefined = typeof body === 'string' ? { type: 'application/json', length: Buffer.byteLength(body), parts: [Buffer.from(body)] } : body;
    if (payload) Object.assign(headers, { 'content-type': payload.type, 'content-length': String(payload.length) });
    return new Promise((resolve, reject) => {
      const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method, headers });
      const timer = setTimeout(() => req.destroy(new Error(`Motion Studio did not answer in ${Math.round(timeoutMs / 60_000) || 1} min (${method} ${url.pathname}).`)), timeoutMs);
      req.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      req.on('response', (res) => {
        res.on('close', () => clearTimeout(timer));
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) return resolve(res);
        readAll(res).then((text) => reject(apiError(res.statusCode ?? 0, text)), reject);
      });
      writePayload(req, payload).catch((e: unknown) => req.destroy(e instanceof Error ? e : new Error(String(e))));
    });
  }

  async request<T>(method: string, path: string, body?: unknown, o: { timeoutMs?: number } = {}): Promise<T> {
    const res = await this.send(method, path, body === undefined ? undefined : JSON.stringify(body), o.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    return parse(await readAll(res)) as T;
  }

  /** Uploads a file as the one `field` of a multipart form (streamed, never held in memory). */
  async upload<T>(path: string, field: string, file: string, filename: string, o: { timeoutMs?: number } = {}): Promise<T> {
    const boundary = `----motion-studio-${randomBytes(12).toString('hex')}`;
    const safeName = filename.replace(/["\\\r\n]/g, '_');
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${safeName}"\r\nContent-Type: application/zip\r\n\r\n`);
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const size = (await stat(file)).size;
    const res = await this.send('POST', path, {
      type: `multipart/form-data; boundary=${boundary}`, length: head.length + size + tail.length, parts: [head, () => createReadStream(file), tail],
    }, o.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    return parse(await readAll(res)) as T;
  }

  /** Streams a GET to `dest` (through `dest.part`, so a failed download leaves nothing behind). */
  async download(path: string, dest: string, o: { timeoutMs?: number } = {}): Promise<void> {
    const res = await this.send('GET', path, undefined, o.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const part = `${dest}.part`;
    try {
      await pipeline(res, createWriteStream(part));
      await rename(part, dest);
    } catch (e) {
      await rm(part, { force: true });
      throw e;
    }
  }
}
