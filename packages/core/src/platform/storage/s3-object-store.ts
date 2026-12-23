import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AwsClient } from 'aws4fetch';
import { StorageError, type ObjectInfo, type ObjectStore } from './object-store.ts';
import type { S3Config } from './s3-config.ts';

/** A single PUT holds at most 5 GiB. */
export const MAX_OBJECT_BYTES = 5 * 1024 ** 3;

const unescapeXml = (s: string) =>
  s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, e: string) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[e] ?? '';
  });
const tag = (block: string, name: string) => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block);
  return m ? unescapeXml(m[1]!) : undefined;
};
const encodeKey = (key: string) => key.split('/').map((s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');

/** S3-compatible bucket (Hetzner, MinIO, AWS) over `fetch`, signed with SigV4 (aws4fetch). */
export class S3ObjectStore implements ObjectStore {
  /** Keys per ListObjectsV2 page (S3's own maximum is 1000). */
  pageSize = 1000;
  private readonly client: AwsClient;

  constructor(private readonly config: S3Config, private readonly fetchImpl: typeof fetch = fetch) {
    this.client = new AwsClient({ accessKeyId: config.accessKey, secretAccessKey: config.secretKey, service: 's3', region: config.region });
  }

  private url(key: string, query = ''): string {
    const base = new URL(this.config.endpoint);
    const path = key === '' ? '' : `/${encodeKey(key)}`;
    const prefix = base.pathname === '/' ? '' : base.pathname;
    if (this.config.pathStyle) return `${base.origin}${prefix}/${encodeURIComponent(this.config.bucket)}${path}${query}`;
    return `${base.protocol}//${this.config.bucket}.${base.host}${prefix}${path === '' ? '/' : path}${query}`;
  }

  private async send(method: string, url: string, init: { body?: Buffer | ReadableStream; headers?: Record<string, string> } = {}): Promise<Response> {
    try {
      const signed = await this.client.sign(url, { method, ...(init.body ? { body: init.body as BodyInit } : {}), headers: init.headers ?? {}, ...(init.body instanceof Buffer ? {} : init.body ? { duplex: 'half' } : {}) } as RequestInit);
      return await this.fetchImpl(signed);
    } catch (err) {
      throw new StorageError('unreachable', `The bucket could not be reached (${method}): ${err instanceof Error ? err.message : String(err)}`.replaceAll(this.config.secretKey, '***'));
    }
  }

  private async fail(res: Response, what: string): Promise<never> {
    let code = '';
    try { code = tag(await res.text(), 'Code') ?? ''; } catch { /* no body */ }
    const detail = `${what} failed: HTTP ${res.status}${code ? ` ${code}` : ''}`;
    if (res.status === 401 || res.status === 403) throw new StorageError('auth', `${detail} (the bucket refused the credentials)`);
    if (res.status === 404) throw new StorageError('not-found', detail);
    if (res.status === 413 || code === 'EntityTooLarge') throw new StorageError('too-large', detail);
    if (res.status >= 500 || res.status === 429) throw new StorageError('unreachable', detail);
    throw new StorageError('protocol', detail);
  }

  private async isNoSuchKey(res: Response): Promise<boolean> {
    if (res.status !== 404) return false;
    const text = await res.text().catch(() => '');
    if (tag(text, 'Code') === 'NoSuchKey') return true;
    throw new StorageError('not-found', `HTTP 404${tag(text, 'Code') ? ` ${tag(text, 'Code')}` : ''}: the bucket or object is not there as expected`);
  }

  private async assertBucket(): Promise<void> {
    const res = await this.send('GET', this.url('', '?list-type=2&max-keys=1'));
    if (!res.ok) await this.fail(res, 'bucket check');
    await res.body?.cancel();
  }

  async put(key: string, body: Buffer | { handle: FileHandle; size: number }): Promise<void> {
    const size = Buffer.isBuffer(body) ? body.length : body.size;
    if (size > MAX_OBJECT_BYTES) throw new StorageError('too-large', `"${key}" is ${size} bytes: one upload holds at most 5 GiB`);
    if (Buffer.isBuffer(body) || size === 0) {
      const bytes = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
      const res = await this.send('PUT', this.url(key), { body: bytes, headers: { 'content-length': String(size) } });
      if (!res.ok) await this.fail(res, `PUT ${key}`);
      await res.body?.cancel();
      return;
    }
    // Streamed from the caller's handle (opened without following links; it hashed the same handle): from offset 0, at
    // most `size` bytes, and the handle is left open for the caller to close.
    // Never destroyed here: destroying a handle's stream closes the handle, even with `autoClose: false`.
    const stream = body.handle.createReadStream({ start: 0, end: size - 1, autoClose: false });
    const res = await this.send('PUT', this.url(key), {
      body: Readable.toWeb(stream) as ReadableStream,
      headers: { 'content-length': String(size), 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' },
    });
    if (!res.ok) await this.fail(res, `PUT ${key}`);
    await res.body?.cancel();
  }

  async get(key: string): Promise<Buffer | null> {
    const res = await this.send('GET', this.url(key));
    if (!res.ok) { if (await this.isNoSuchKey(res)) return null; await this.fail(res, `GET ${key}`); }
    try { return Buffer.from(await res.arrayBuffer()); } catch (err) {
      throw new StorageError('unreachable', `GET ${key} was cut short: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async getToFile(key: string, file: string): Promise<boolean> {
    const res = await this.send('GET', this.url(key));
    if (!res.ok) { if (await this.isNoSuchKey(res)) return false; await this.fail(res, `GET ${key}`); }
    await mkdir(dirname(file), { recursive: true });
    const part = join(dirname(file), `.${basename(file)}.${process.pid}.${Date.now()}.part`);
    try {
      if (res.body) await pipeline(Readable.fromWeb(res.body as never), createWriteStream(part));
      else await pipeline(Readable.from([]), createWriteStream(part));
      await rename(part, file);
    } catch (err) {
      await rm(part, { force: true });
      // A local file-system error (disk full, no permission) is not the bucket's fault: it surfaces as it is.
      if (err instanceof Error && typeof (err as NodeJS.ErrnoException).syscall === 'string') throw err;
      throw new StorageError('unreachable', `GET ${key} was cut short: ${err instanceof Error ? err.message : String(err)}`);
    }
    return true;
  }

  async head(key: string): Promise<ObjectInfo | null> {
    const res = await this.send('HEAD', this.url(key));
    if (res.status === 404) {
      // A HEAD has no body to tell a missing key from a missing bucket: look at the bucket before saying "absent".
      await this.assertBucket();
      return null;
    }
    if (!res.ok) await this.fail(res, `HEAD ${key}`);
    const size = Number(res.headers.get('content-length'));
    const modified = Date.parse(res.headers.get('last-modified') ?? '');
    if (!Number.isFinite(size) || !Number.isFinite(modified)) throw new StorageError('protocol', `HEAD ${key}: the answer has no size or date`);
    return { size, lastModified: modified };
  }

  async *list(prefix: string): AsyncIterable<ObjectInfo & { key: string }> {
    let token: string | undefined;
    do {
      const q = `?list-type=2&max-keys=${this.pageSize}&prefix=${encodeURIComponent(prefix)}${token ? `&continuation-token=${encodeURIComponent(token)}` : ''}`;
      const res = await this.send('GET', this.url('', q));
      if (!res.ok) await this.fail(res, `LIST ${prefix}`);
      const xml = await res.text();
      if (!/<ListBucketResult[\s>]/.test(xml)) throw new StorageError('protocol', `LIST ${prefix}: not a listing`);
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const block = m[1]!;
        const key = tag(block, 'Key');
        const size = Number(tag(block, 'Size'));
        const modified = Date.parse(tag(block, 'LastModified') ?? '');
        if (key === undefined || !Number.isFinite(size) || !Number.isFinite(modified)) throw new StorageError('protocol', `LIST ${prefix}: a malformed entry`);
        yield { key, size, lastModified: modified };
      }
      if (tag(xml, 'IsTruncated') === 'true') {
        token = tag(xml, 'NextContinuationToken');
        if (!token) throw new StorageError('protocol', `LIST ${prefix}: truncated listing without a continuation token`);
      } else token = undefined;
    } while (token);
  }

  async *versions(prefix: string): AsyncIterable<{ key: string; versionId: string }> {
    let marker: { key: string; version: string } | undefined;
    do {
      const q = `?versions&max-keys=${this.pageSize}&prefix=${encodeURIComponent(prefix)}${marker ? `&key-marker=${encodeURIComponent(marker.key)}&version-id-marker=${encodeURIComponent(marker.version)}` : ''}`;
      const res = await this.send('GET', this.url('', q));
      if (!res.ok) await this.fail(res, `LIST VERSIONS ${prefix}`);
      const xml = await res.text();
      if (!/<ListVersionsResult[\s>]/.test(xml)) throw new StorageError('protocol', `LIST VERSIONS ${prefix}: not a listing`);
      for (const m of xml.matchAll(/<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g)) {
        const key = tag(m[2]!, 'Key');
        const versionId = tag(m[2]!, 'VersionId');
        if (key === undefined || versionId === undefined) throw new StorageError('protocol', `LIST VERSIONS ${prefix}: a malformed entry`);
        yield { key, versionId };
      }
      if (tag(xml, 'IsTruncated') === 'true') {
        const key = tag(xml, 'NextKeyMarker');
        const version = tag(xml, 'NextVersionIdMarker');
        if (!key || version === undefined) throw new StorageError('protocol', `LIST VERSIONS ${prefix}: truncated listing without a marker`);
        marker = { key, version };
      } else marker = undefined;
    } while (marker);
  }

  async deleteVersion(key: string, versionId: string): Promise<void> {
    const res = await this.send('DELETE', this.url(key, `?versionId=${encodeURIComponent(versionId)}`));
    if (!res.ok && res.status !== 404) await this.fail(res, `DELETE ${key} (a version)`);
    await res.body?.cancel();
  }

  async delete(key: string): Promise<void> {
    const res = await this.send('DELETE', this.url(key));
    if (!res.ok && res.status !== 404) await this.fail(res, `DELETE ${key}`);
    await res.body?.cancel();
  }
}
