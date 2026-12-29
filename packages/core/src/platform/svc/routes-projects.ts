import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyRequest } from 'fastify';
import type { AssetEntry, BrandKit, ProjectFile } from '@motion-studio/shared';
import { z } from 'zod';
import { KeyedMutex } from '../../keyed-mutex.ts';
import { McpToolError, type McpCallOptions } from '../mcp/tools/registry.ts';
import { purgedError, refPurgedError, refTakenError, SVC_MESSAGES, SvcError } from './errors.ts';
import { registerSvcRoute, SVC_MAX_FILE_BYTES, type SvcContext } from './facade.ts';
import type { SvcObject } from './objects.ts';

/**
 * Service API (spec §3–§4): projects, their brand and their assets. Every handler resolves the client's own project first
 * (`ctx.objects.get`, else 404) and calls the core only inside it, as the client's actor.
 */

const enc = encodeURIComponent;
const MAX_ASSET_MB = SVC_MAX_FILE_BYTES / 1024 / 1024;
const externalRef = z.string().trim().min(1).max(200);
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a color is #RRGGBB');

const projectBody = z.object({ externalRef, name: z.string().trim().min(1).max(200), description: z.string().max(2000).optional() }).strict();
const brandBody = z.object({
  colors: z.array(z.object({ name: z.string().trim().min(1).max(60).optional(), hex }).strict()).max(40),
  fonts: z.array(z.object({ family: z.string().trim().min(1).max(60), role: z.enum(['heading', 'body', 'accent', 'other']).optional() }).strict()).max(20),
  tone: z.string().trim().min(1).max(2000).optional(),
  logoAssetId: z.string().min(1).max(100).optional(),
}).strict();
const assetUrlBody = z.object({ url: z.string().min(1).max(2000), externalRef, fileName: z.string().trim().min(1).max(200).optional() }).strict();
const assetsQuery = z.object({ externalRef: externalRef.optional() });

const projectOut = z.object({ projectId: z.string(), externalRef: z.string(), name: z.string(), description: z.string(), createdAt: z.string(), updatedAt: z.string() });
const assetOut = z.object({
  assetId: z.string(), externalRef: z.string().nullable(), kind: z.enum(['image', 'video', 'svg', 'font', 'audio', 'other']),
  width: z.number().optional(), height: z.number().optional(), durationSec: z.number().optional(),
});

const notFound = () => new SvcError(404, 'not-found', 'Not found.');

/** The sha256 of a file's bytes, read as a stream. */
const sha256OfFile = (abs: string): Promise<string> => new Promise((resolve, reject) => {
  const h = createHash('sha256');
  createReadStream(abs).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')));
});
const invalid = (message: string) => new SvcError(400, 'invalid-request', message);

/** The client's own project behind a public id (404 for anything else), and the core's path to it. */
function ownProject(ctx: SvcContext, req: FastifyRequest): { object: SvcObject; path: string } {
  const object = ctx.objects.getAny(ctx.client.id, 'project', (req.params as { p: string }).p);
  if (!object || object.workspaceId !== ctx.client.workspaceId) throw notFound();
  if (object.purgedAt !== null) throw purgedError();
  return { object, path: `/api/w/${enc(object.workspaceId)}/projects/${enc(object.projectSlug)}` };
}

const projectView = (o: SvcObject, p: ProjectFile) => ({
  projectId: o.publicId, externalRef: o.externalRef ?? '', name: p.name, description: p.description, createdAt: p.createdAt, updatedAt: p.updatedAt,
});

const assetView = (o: SvcObject, a: AssetEntry | undefined) => ({
  assetId: o.publicId, externalRef: o.externalRef, kind: a?.kind ?? 'other',
  ...(a?.width ? { width: a.width } : {}), ...(a?.height ? { height: a.height } : {}),
  ...(typeof a?.durationSec === 'number' ? { durationSec: a.durationSec } : {}),
});

/** Two requests with one externalRef never both create (the check and the add are one step per client and reference). */
const creating = new KeyedMutex();

registerSvcRoute({
  method: 'POST', path: '/projects', schema: projectBody,
  openapi: {
    summary: 'Create a project',
    description: 'One project per externalRef: a second call with the same externalRef answers 200 with the existing project (the name is ignored). The project is automatic: no media enters its history and it is never trashed. The externalRef of a purged project stays taken: a new project with it is refused (409 external-ref-taken).',
    responses: { 201: { description: 'Created', schema: projectOut }, 200: { description: 'Already there', schema: projectOut } },
  },
  handler: async (ctx, req) => {
    const b = req.body as z.infer<typeof projectBody>;
    const ws = `/api/w/${enc(ctx.client.workspaceId)}`;
    return creating.run(`${ctx.client.id}\0project\0${b.externalRef}`, async () => {
      const existing = ctx.objects.byRefAny(ctx.client.id, 'project', b.externalRef);
      if (existing?.purgedAt) throw refPurgedError();
      if (existing) {
        const p = await ctx.call<{ project: ProjectFile }>('GET', `${ws}/projects/${enc(existing.projectSlug)}`);
        return { status: 200, body: projectView(existing, p.project) };
      }
      const made = await ctx.call<{ slug: string; project: ProjectFile }>('POST', `${ws}/projects`, {
        name: b.name, ...(b.description !== undefined ? { description: b.description } : {}), automatic: { clientId: ctx.client.id },
      });
      const object = ctx.objects.add({
        clientId: ctx.client.id, kind: 'project', externalRef: b.externalRef, workspaceId: ctx.client.workspaceId, projectSlug: made.slug, internalId: made.slug,
      });
      return { status: 201, body: projectView(object, made.project) };
    });
  },
});

registerSvcRoute({
  method: 'GET', path: '/projects/:p',
  openapi: { summary: 'Read a project', responses: { 200: { description: 'The project', schema: projectOut } } },
  handler: async (ctx, req) => {
    const { object, path } = ownProject(ctx, req);
    const p = await ctx.call<{ project: ProjectFile }>('GET', path);
    return { status: 200, body: projectView(object, p.project) };
  },
});

const FONT_WEIGHTS = [400, 700];
/** The kit's colors, fonts, tone and logo, replaced by the client's; the rest of the kit (dos, donts...) stays. */
function nextKit(current: BrandKit, b: z.infer<typeof brandBody>, logoFile: string | null): BrandKit {
  const manual = { kind: 'manual' as const, ref: null };
  const used = new Set<string>();
  const idOf = (base: string): string => {
    const stem = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'item';
    let id = stem;
    for (let n = 2; used.has(id); n++) id = `${stem}-${n}`;
    used.add(id);
    return id;
  };
  return {
    ...current,
    colors: b.colors.map((c) => ({ id: idOf(`color-${c.name ?? c.hex}`), name: c.name ?? c.hex.toUpperCase(), hex: c.hex.toUpperCase(), role: 'other' as const, source: manual })),
    fonts: b.fonts.map((f) => {
      const same = current.fonts.find((x) => x.family.toLowerCase() === f.family.toLowerCase());
      return { id: idOf(`font-${f.family}`), family: f.family, role: f.role ?? same?.role ?? 'other', weights: same?.weights ?? FONT_WEIGHTS, file: same?.file ?? null, source: manual };
    }),
    logos: logoFile ? [{ id: idOf('logo'), file: `assets/${logoFile}`, variant: 'primary' as const, background: 'any' as const, source: manual }] : [],
    tone: b.tone ? { id: 'tone', text: b.tone, source: manual } : null,
  };
}

registerSvcRoute({
  method: 'PUT', path: '/projects/:p/brand', schema: brandBody,
  openapi: {
    summary: 'Set the brand',
    description: 'Replaces the brand kit\'s colors, fonts, tone and logo. Font families are fetched from Google Fonts when they exist there (`fetched`); others stay as names. logoAssetId is an asset of this project.',
    responses: { 200: { description: 'The brand as stored' } },
  },
  handler: async (ctx, req) => {
    const { object, path } = ownProject(ctx, req);
    const b = req.body as z.infer<typeof brandBody>;
    let logoFile: string | null = null;
    if (b.logoAssetId !== undefined) {
      const logo = ctx.objects.get(ctx.client.id, 'asset', b.logoAssetId);
      if (!logo || logo.projectSlug !== object.projectSlug || logo.workspaceId !== object.workspaceId) throw notFound();
      logoFile = logo.internalId;
    }
    const current = await ctx.call<{ kit: BrandKit; kitError: string | null }>('GET', `${path}/brand`);
    if (current.kitError) throw new SvcError(409, 'conflict', 'The brand kit cannot be read.');
    await ctx.call('PUT', `${path}/brand/kit`, { kit: nextKit(current.kit, b, logoFile) });
    // The Google fetch updates the family already in the kit; a family it does not know stays as a name (file null).
    const fetched: Record<string, boolean> = {};
    for (const f of b.fonts) {
      try {
        await ctx.call('POST', `${path}/brand/fonts/google`, { family: f.family, weights: FONT_WEIGHTS, italic: false, role: f.role ?? 'other' });
        fetched[f.family] = true;
      } catch (err) {
        if (!(err instanceof McpToolError) || err.status === 401 || err.status === 403) throw err;
        fetched[f.family] = false;
      }
    }
    const after = await ctx.call<{ kit: BrandKit }>('GET', `${path}/brand`);
    return {
      status: 200,
      body: {
        colors: after.kit.colors.map((c) => ({ name: c.name, hex: c.hex })),
        fonts: after.kit.fonts.map((f) => ({ family: f.family, role: f.role, fetched: fetched[f.family] ?? false })),
        tone: after.kit.tone?.text ?? null,
        logoAssetId: b.logoAssetId ?? null,
      },
    };
  },
});

/** Final review I5: the most multipart uploads at once, per client and on the whole server (more: 429 `rate-limited`). */
export const SVC_UPLOADS_PER_CLIENT = 1;
export const SVC_UPLOADS_PER_SERVER = 2;
const uploading = new Map<string, number>();
let uploadingTotal = 0;

/** A place for one upload of the client, or 429; returns its release (idempotent). */
function takeUploadSlot(clientId: string): () => void {
  if ((uploading.get(clientId) ?? 0) >= SVC_UPLOADS_PER_CLIENT || uploadingTotal >= SVC_UPLOADS_PER_SERVER) {
    throw new SvcError(429, 'rate-limited', 'Too many uploads at once: retry when the current one ends.', { retryAfter: 5 }, 5);
  }
  uploading.set(clientId, (uploading.get(clientId) ?? 0) + 1);
  uploadingTotal++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    uploadingTotal--;
    const n = (uploading.get(clientId) ?? 1) - 1;
    if (n > 0) uploading.set(clientId, n); else uploading.delete(clientId);
  };
}

/** A `filename` parameter as browsers encode it (the HTML form encoding: `"`, CR and LF escaped). */
const formFileName = (name: string) => name.replace(/"/g, '%22').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/** One file part of `multipart/form-data`, read from `file` as it streams, with its exact length. */
function multipartStream(file: string, meta: { name: string; type: string; size: number }): NonNullable<McpCallOptions['stream']> {
  const boundary = `----svc${randomBytes(12).toString('hex')}`;
  const type = /^[\w.+-]+\/[\w.+-]+$/.test(meta.type) ? meta.type : 'application/octet-stream';
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${formFileName(meta.name)}"\r\nContent-Type: ${type}\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  async function* parts() {
    yield head;
    yield* createReadStream(file);
    yield tail;
  }
  return { body: Readable.from(parts()), contentType: `multipart/form-data; boundary=${boundary}`, contentLength: String(head.length + meta.size + tail.length) };
}

/** The core answers a file too big with 413: the API says 400. */
function sizeRefusal(err: unknown): never {
  if (err instanceof McpToolError && err.status === 413) throw invalid(`The file is larger than ${MAX_ASSET_MB} MB.`);
  throw err;
}

async function entryOf(ctx: SvcContext, path: string, file: string): Promise<AssetEntry | undefined> {
  const lib = await ctx.call<{ assets: AssetEntry[] }>('GET', `${path}/assets`);
  return lib.assets.find((a) => a.file === file);
}

const assetPath = (path: string, file: string) => `${path}/assets/item/${file.split('/').map(enc).join('/')}`;

/** One asset registered by the client: idempotent by externalRef within the client. */
async function registered(ctx: SvcContext, project: SvcObject, path: string, ref: string, add: () => Promise<{ file: string }>) {
  return creating.run(`${ctx.client.id}\0asset\0${ref}`, async () => {
    const existing = ctx.objects.byRefAny(ctx.client.id, 'asset', ref);
    if (existing?.purgedAt) throw refPurgedError();
    if (existing) {
      if (existing.projectSlug !== project.projectSlug) throw refTakenError('This externalRef is already used for an asset of another project.');
      return { status: 200, body: assetView(existing, await entryOf(ctx, path, existing.internalId)) };
    }
    if (ctx.purges.busy(project.workspaceId, project.projectSlug)) throw new SvcError(409, 'conflict', SVC_MESSAGES.purging);
    const { file } = await add();
    // Final review I2: the stored content's hash, so a purge still finds every copy once the file itself is gone.
    const sha256 = ctx.dataDir !== undefined ? await sha256OfFile(join(ctx.dataDir, 'workspaces', project.workspaceId, 'projects', project.projectSlug, 'assets', ...file.split('/'))).catch(() => null) : null;
    const object = ctx.objects.add({
      clientId: ctx.client.id, kind: 'asset', externalRef: ref, workspaceId: project.workspaceId, projectSlug: project.projectSlug, internalId: file,
      ...(sha256 ? { meta: { sha256 } } : {}),
    });
    return { status: 201, body: assetView(object, await entryOf(ctx, path, file)) };
  });
}

registerSvcRoute({
  method: 'POST', path: '/projects/:p/assets',
  openapi: {
    summary: 'Add an asset',
    description: `Either JSON { url, externalRef, fileName? } (an https address, fetched by the server; no private addresses; at most ${MAX_ASSET_MB} MB) or multipart/form-data with the part \`file\` and the field \`externalRef\` (one multipart upload at a time per client, two on the server: 429 rate-limited). One asset per externalRef: a repeat answers 200 with the existing asset; the externalRef of a purged asset, or of an asset of another project, stays taken (409 external-ref-taken). DELETE /assets/:a purges an asset.`,
    responses: { 201: { description: 'Added', schema: assetOut }, 200: { description: 'Already there', schema: assetOut } },
  },
  handler: async (ctx, req) => {
    const { object, path } = ownProject(ctx, req);
    if (req.isMultipart()) {
      // Final review I5: one upload per client and two per server at once; the file goes to a temp file and on to the core
      // as a stream (never held in memory), and the temp file is always removed.
      const release = takeUploadSlot(ctx.client.id);
      const tmpDir = join(ctx.dataDir ?? tmpdir(), 'tmp', 'svc-uploads');
      let tmp: string | null = null;
      try {
        let ref: string | null = null;
        let file: { name: string; type: string; size: number } | null = null;
        for await (const part of req.parts()) {
          if (part.type === 'field') {
            if (part.fieldname === 'externalRef' && typeof part.value === 'string') ref = part.value.trim();
            continue;
          }
          if (part.fieldname !== 'file' || file) { part.file.resume(); continue; }
          await mkdir(tmpDir, { recursive: true, mode: 0o700 });
          tmp = join(tmpDir, `${randomBytes(12).toString('hex')}.part`);
          const ok = await pipeline(part.file, createWriteStream(tmp, { mode: 0o600 })).then(() => true, () => false);
          if (!ok || part.file.truncated) throw invalid(`The file is larger than ${MAX_ASSET_MB} MB.`);
          file = { name: part.filename || 'file', type: part.mimetype, size: (await stat(tmp)).size };
        }
        const parsedRef = externalRef.safeParse(ref ?? '');
        if (!parsedRef.success) throw invalid('externalRef: a reference of 1 to 200 characters is required.');
        if (!file || tmp === null) throw invalid('file: the file is missing.');
        const upload = file;
        const staged = tmp;
        return await registered(ctx, object, path, parsedRef.data, async () => {
          const r = await ctx.call<{ assets: AssetEntry[] }>('POST', `${path}/assets`, undefined, { stream: multipartStream(staged, upload) }).catch(sizeRefusal);
          return { file: r.assets[0]!.file };
        });
      } finally {
        release();
        if (tmp !== null) await rm(tmp, { force: true }).catch(() => {});
      }
    }
    const parsed = assetUrlBody.safeParse(req.body);
    if (!parsed.success) throw invalid('body: { url, externalRef } or a multipart upload is required.');
    const b = parsed.data;
    let url: URL;
    try { url = new URL(b.url); } catch { throw invalid('url: not a valid address.'); }
    if (url.protocol !== 'https:') throw invalid('url: only https addresses are accepted.');
    return registered(ctx, object, path, b.externalRef, async () => {
      const r = await ctx.call<{ asset: AssetEntry }>('POST', `${path}/assets/import-url`, { url: url.href }).catch(sizeRefusal);
      let file = r.asset.file;
      if (b.fileName && b.fileName !== file) {
        try {
          file = (await ctx.call<AssetEntry>('PATCH', assetPath(path, file), { name: b.fileName })).file;
        } catch (err) {
          // Nothing the client could find again: take the file out before reporting.
          await ctx.call('DELETE', assetPath(path, file)).catch(() => {});
          throw err;
        }
      }
      return { file };
    });
  },
});

registerSvcRoute({
  method: 'GET', path: '/projects/:p/assets', schema: assetsQuery,
  openapi: { summary: 'List the project\'s assets', description: 'Only the assets this client added; `?externalRef=` narrows to one.', responses: { 200: { description: 'The assets', schema: z.object({ assets: z.array(assetOut) }) } } },
  handler: async (ctx, req) => {
    const { object, path } = ownProject(ctx, req);
    const { externalRef: ref } = req.query as z.infer<typeof assetsQuery>;
    const mine = ctx.objects.listForProject(ctx.client.id, object.projectSlug).filter((o) => o.kind === 'asset' && (ref === undefined || o.externalRef === ref));
    if (mine.length === 0) return { status: 200, body: { assets: [] } };
    const lib = await ctx.call<{ assets: AssetEntry[] }>('GET', `${path}/assets`);
    return { status: 200, body: { assets: mine.map((o) => assetView(o, lib.assets.find((a) => a.file === o.internalId))) } };
  },
});
