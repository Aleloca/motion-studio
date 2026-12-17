import { randomBytes } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, posix } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { isCreativeReference, webUrlSchema, type AssetEntry, type ServerMessage } from '@motion-studio/shared';
import { z } from 'zod';
import type { BrandService } from '../brand/brand-analysis.ts';
import { BrandStore } from '../brand/brand-store.ts';
import type { Git } from '../git.ts';
import { JsonFileError } from '../json-file.ts';
import { LibraryStore } from '../library/library-store.ts';
import { claimName, sanitizeFileName, saveUploads, UPLOAD_LIMITS } from '../library/upload.ts';
import { isAgentConfigName } from '../agent/nested-config.ts';
import { jobHttp } from '../bridge/provider-tools.ts';
import { ProviderError } from '../providers/http.ts';
import { BlockedUrlError, type LookupFn, type Transport } from '../providers/safe-fetch.ts';
import { downloadBytes } from '../providers/safe-url.ts';
import { assetWaveform } from '../library/asset-meta.ts';
import type { MediaTools } from '../media/media-tools.ts';
import { CodedError, WorkspaceError, type WorkspaceStore } from '../workspace-store.ts';
import { CreativeStore } from '../creatives/creative-store.ts';
import { downscaledImage } from '../creatives/drafts.ts';
import { listCreativeReferences } from '../library/creative-references.ts';
import { sendConfinedFile } from './serve-file.ts';
import { t } from '../i18n.ts';
import type { VideoAnalysisService } from '../analysis/video-analysis.ts';

export interface LibraryRoutesContext {
  requireWorkspace: () => WorkspaceStore; brand: BrandService; media: MediaTools; git: Git; broadcast: (m: ServerMessage) => void;
  /** Decision 1495: a renamed or deleted video's running analysis stops. */
  analyses?: Pick<VideoAnalysisService, 'cancel'>;
  /** Network of `assets/import-url` (default: the real one through the pinned-DNS transport; tests inject a transport). */
  importHttp?: { fetch?: typeof fetch; transport?: Transport; lookup?: LookupFn };
}

const assetPatch = z.object({
  name: z.string().min(1).max(200).optional(), description: z.string().max(2000).optional(), tags: z.array(z.string().min(1).max(40)).max(30).optional(),
  /** Report 62: true makes the file a creative reference only (while no creative uses it), false saves it into the library. */
  reference: z.boolean().optional(),
});
const uploadQuery = z.object({
  scope: z.enum(['library', 'reference']).default('library'),
  /** Remote MCP (spec §5.7): an upload link's files left (it never holds more than 50); only ever lowers the upload's cap. */
  maxFiles: z.coerce.number().int().min(1).max(UPLOAD_LIMITS.files).optional(),
});
const importBody = z.object({ url: z.string().min(1).max(2000), scope: z.enum(['library', 'reference']).default('library') }).strict();
/** An imported file's extension when its URL names none, from the answer's content type. */
const EXT_OF_TYPE: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/avif': '.avif', 'image/svg+xml': '.svg',
  'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm', 'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav',
  'audio/ogg': '.ogg', 'audio/mp4': '.m4a', 'font/woff2': '.woff2', 'font/woff': '.woff', 'font/ttf': '.ttf', 'font/otf': '.otf',
};
/** The name an imported file is saved under: the URL's last path segment (decoded), with an extension from its type if it has none. */
function importName(url: URL, contentType: string): string {
  let last = url.pathname.split('/').pop() ?? '';
  try { last = decodeURIComponent(last); } catch { /* kept as sent */ }
  const name = sanitizeFileName(last || 'file');
  const ext = EXT_OF_TYPE[contentType.split(';', 1)[0]!.trim().toLowerCase()];
  return extname(name) === '' && ext ? `${name}${ext}` : name;
}
/** The images `?max=` brings down (as `downscaledImage`). */
const SCALABLE_EXT = /\.(png|jpe?g|webp|gif)$/;
const refPatch = z.object({ note: z.string().max(2000).optional(), useForBrand: z.boolean().optional() });
const filesBody = z.object({ files: z.array(z.string()).min(1).max(500) });
const describeBody = z.object({ files: z.array(z.string()).max(500).optional() });
const parse = <T>(s: z.ZodType<T>, b: unknown): T => { const r = s.safeParse(b ?? {}); if (!r.success) throw new WorkspaceError(400, t().errors.invalidRequest); return r.data; };
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function registerLibraryRoutes(app: FastifyInstance, ctx: LibraryRoutesContext) {
  const project = async (slug: string) => {
    const ws = ctx.requireWorkspace();
    await ws.getProject(slug);
    const projectDir = ws.projectDir(slug);
    return { ws, projectDir, lib: new LibraryStore(projectDir, ctx.media), ref: { root: ws.root, projectSlug: slug, projectDir } };
  };
  const done = async (projectDir: string, slug: string, msg: string, brandToo = false) => {
    await ctx.git.commitAll(projectDir, msg);
    ctx.broadcast({ type: 'library', project: slug });
    if (brandToo) ctx.broadcast({ type: 'brand', project: slug });
  };
  /**
   * Report 44: the project's icon chosen from the image `from` follows it: to its new name `to`, or back to automatic when it
   * was deleted (null). Best effort: the asset change already went through, so a failure here is only logged.
   */
  const followIcon = async (ws: WorkspaceStore, slug: string, from: string, to: string | null) => {
    try {
      const icon = (await ws.getProject(slug)).icon;
      if (typeof icon !== 'object' || icon.asset !== from) return;
      await ws.updateProject(slug, { icon: to === null ? null : { asset: to } });
      ctx.broadcast({ type: 'project', project: slug });
    } catch (e) {
      console.warn(`Motion Studio: the project icon of ${slug} did not follow ${from}: ${message(e)}`);
    }
  };
  /** Saved files whose registration failed must not stay behind as unregistered leftovers. */
  const registerOrRemove = async <T>(dir: string, saved: string[], register: () => Promise<T>): Promise<T> => {
    try { return await register(); }
    catch (err) { await Promise.all(saved.map((n) => rm(join(dir, n), { force: true }))); throw err; }
  };
  /** A reference that is gone or excluded from the brand must not stay an image source of the analysis. */
  const dropImageSource = async (projectDir: string, file: string) => {
    try { return await new BrandStore(projectDir).removeImageSource(`references/${file}`); }
    catch (e) { if (e instanceof JsonFileError) return false; throw e; } // corrupt sources.json: the analyze route reports it
  };

  app.get<{ Params: { slug: string } }>('/api/projects/:slug/assets', async (req) => {
    const { lib, projectDir } = await project(req.params.slug);
    try {
      // Entries from before the metadata existed get it once (stored in assets.json); a failure here never hides the list.
      const filled = await lib.fillMissingMeta().catch(() => null);
      const all = filled?.assets ?? await lib.listAssets();
      // Report 62: a creative's references are not the library's (listed apart, with the creatives using them).
      return {
        assets: all.filter((a) => !isCreativeReference(a)), error: null, unregistered: await lib.unregisteredAssets(),
        creativeReferences: all.some(isCreativeReference) ? await listCreativeReferences(projectDir, ctx.media) : [],
      };
    }
    catch (e) { if (e instanceof JsonFileError) return { assets: [], error: e.message, unregistered: [], creativeReferences: [] }; throw e; }
  });

  app.post<{ Params: { slug: string } }>('/api/projects/:slug/assets', async (req, reply) => {
    const { scope, maxFiles } = parse(uploadQuery, req.query);
    const { lib, projectDir } = await project(req.params.slug);
    await lib.listAssets(); // corrupt assets.json → 422 before any file is written
    const saved = await saveUploads(req, lib.dir('assets'), maxFiles !== undefined ? { maxFiles } : {});
    // Report 62: a file added from the computer in a brief is that brief's reference only (its creative claims it when made).
    const marker = scope === 'reference' ? { referenceFor: [] as string[] } : {};
    const assets = await registerOrRemove(lib.dir('assets'), saved, () => lib.registerAssets(saved.map((file) => ({ file, origin: 'upload' as const, ...marker }))));
    await done(projectDir, req.params.slug, t().jobs.uploadAssetsCommit({ count: saved.length }));
    return reply.status(201).send({ assets });
  });

  /**
   * Remote MCP (spec §5.7): a file already online into the library, as an upload is (`scope` the same), registered with its
   * address (`origin: 'website'`) and committed. Fetched through the safe fetch (no private, loopback or link-local address,
   * redirects checked on every hop), at most the upload's size per file. `{ url, scope? }` → 201 `{ asset }`.
   */
  app.post<{ Params: { slug: string } }>('/api/projects/:slug/assets/import-url', async (req, reply) => {
    const b = parse(importBody, req.body);
    if (!webUrlSchema.safeParse(b.url).success) throw new CodedError(400, t().providers.invalidUrl, 'invalid-url');
    const url = new URL(b.url);
    const { lib, projectDir } = await project(req.params.slug);
    await lib.listAssets(); // corrupt assets.json → 422 before anything is fetched
    let fetched: { bytes: Buffer; contentType: string };
    try {
      fetched = await downloadBytes(jobHttp(ctx.importHttp ?? {}, { signal: new AbortController().signal }), url.href, {}, {
        provider: url.hostname, secrets: [], maxBytes: UPLOAD_LIMITS.fileSize, allowHttp: true,
      });
    } catch (e) {
      if (e instanceof BlockedUrlError) throw new CodedError(400, e.message, 'blocked-address');
      if (e instanceof ProviderError) {
        const status = e.status === 413 ? 413 : e.status === 400 || e.status === 404 || e.status === 429 ? e.status : 503;
        throw new CodedError(status, e.message, status === 413 ? 'file-too-large' : 'import-failed');
      }
      throw e;
    }
    const name = importName(url, fetched.contentType);
    // Decision 2066, as for uploads: never a name the agent would read as its own instructions or settings.
    if (isAgentConfigName(name)) throw new WorkspaceError(400, t().errors.agentConfigFileName({ name }));
    const dir = lib.dir('assets');
    const tmp = join(dir, `.${randomBytes(6).toString('hex')}.part`);
    let file: string;
    try {
      await writeFile(tmp, fetched.bytes, { flag: 'wx' });
      file = await claimName(dir, tmp, name);
    } finally {
      await rm(tmp, { force: true });
    }
    const marker = b.scope === 'reference' ? { referenceFor: [] as string[] } : {};
    const [asset] = await registerOrRemove(dir, [file], () => lib.registerAssets([{ file, origin: 'website', sourceUrl: url.href, ...marker }]));
    await done(projectDir, req.params.slug, t().jobs.uploadAssetsCommit({ count: 1 }));
    return reply.status(201).send({ asset });
  });

  app.post<{ Params: { slug: string } }>('/api/projects/:slug/assets/register', async (req) => {
    const { files } = parse(filesBody, req.body);
    const { lib, projectDir } = await project(req.params.slug);
    const assets = await lib.registerAssets(files.map((file) => ({ file, origin: 'upload' as const })));
    await done(projectDir, req.params.slug, t().jobs.registerAssetsCommit);
    return { assets };
  });

  app.post<{ Params: { slug: string } }>('/api/projects/:slug/assets/describe', async (req, reply) => {
    const { files } = parse(describeBody, req.body);
    const { ref } = await project(req.params.slug);
    return reply.status(202).send(await ctx.brand.describeAssets(ref, files));
  });

  app.patch<{ Params: { slug: string; '*': string } }>('/api/projects/:slug/assets/item/*', async (req) => {
    const { ws, lib, projectDir } = await project(req.params.slug);
    let entry: AssetEntry | undefined;
    const { name, reference, ...patch } = parse(assetPatch, req.body);
    let file = req.params['*'];
    if (reference !== undefined) {
      if (reference) {
        // Only a file no creative's brief and no brand uses goes back to "only for this creative" (the brief being filled).
        const used = (await new CreativeStore(projectDir).briefSlugsUsing(`assets/${file}`)).length > 0 || await new BrandStore(projectDir).usesFile(`assets/${file}`);
        if (used) throw new CodedError(409, t().errors.assetReferenceInUse({ file }), 'asset-in-use');
      }
      const before = (await lib.listAssets()).find((a) => a.file === file);
      entry = await lib.setReferenceOnly(file, reference);
      if (before && isCreativeReference(before) !== reference) {
        await done(projectDir, req.params.slug, reference ? t().jobs.referenceOnlyCommit({ file }) : t().jobs.saveReferenceCommit({ file }));
      }
      if (name === undefined && Object.keys(patch).length === 0) return entry;
    }
    let renamed: { from: string; brand: boolean; creatives: string[] } | null = null;
    try {
      if (name !== undefined) {
        const r = await lib.renameAsset(file, name);
        // Decision 1537: only a rename that happened stops the old name's analysis.
        if (r.entry.file !== file) ctx.analyses?.cancel({ root: ws.root, projectSlug: req.params.slug, projectDir }, `assets/${file}`);
        if (r.entry.file !== file) renamed = { from: file, brand: r.brand, creatives: r.creatives };
        file = r.entry.file;
        entry = r.entry;
      }
      if (Object.keys(patch).length > 0 || !entry) entry = await lib.updateAsset(file, patch);
    } finally {
      // A rename that went through is committed even when the rest of the request fails.
      if (renamed) await done(projectDir, req.params.slug, t().jobs.renameAssetCommit({ from: renamed.from, to: file }), renamed.brand).catch(() => {});
    }
    if (!renamed) await done(projectDir, req.params.slug, t().jobs.updateAssetCommit({ file: entry!.file }));
    // Report 44: the project's icon chosen from this image follows its new name (never failing the rename, review 7).
    else await followIcon(ws, req.params.slug, renamed.from, file);
    for (const creative of renamed?.creatives ?? []) ctx.broadcast({ type: 'creative', project: req.params.slug, creative });
    return entry;
  });

  app.get<{ Params: { slug: string; '*': string } }>('/api/projects/:slug/assets/item/*', async (req) => {
    const rest = req.params['*'];
    if (!rest.endsWith('/waveform')) throw new WorkspaceError(404, t().errors.fileNotFoundShort);
    const file = rest.slice(0, -'/waveform'.length);
    const { lib, projectDir } = await project(req.params.slug);
    const entry = (await lib.listAssets()).find((a) => a.file === file);
    if (!entry) throw new WorkspaceError(404, t().errors.assetNotFound({ file }));
    if (entry.kind !== 'audio') throw new WorkspaceError(422, t().errors.waveformUnavailable);
    return { peaks: await assetWaveform({ media: ctx.media, projectDir }, file, await lib.existingFile('assets', file)) };
  });

  app.delete<{ Params: { slug: string; '*': string } }>('/api/projects/:slug/assets/item/*', async (req) => {
    const { ws, lib, projectDir } = await project(req.params.slug);
    await lib.removeAsset(req.params['*']);
    ctx.analyses?.cancel({ root: ws.root, projectSlug: req.params.slug, projectDir }, `assets/${req.params['*']}`);
    await done(projectDir, req.params.slug, t().jobs.deleteAssetCommit({ file: req.params['*'] }));
    // Review 5: an icon chosen from this image goes back to automatic.
    await followIcon(ws, req.params.slug, req.params['*'], null);
    return { ok: true };
  });

  app.get<{ Params: { slug: string } }>('/api/projects/:slug/references', async (req) => {
    const { lib } = await project(req.params.slug);
    try { return { references: await lib.listReferences(), error: null }; }
    catch (e) { if (e instanceof JsonFileError) return { references: [], error: message(e) }; throw e; }
  });

  app.post<{ Params: { slug: string } }>('/api/projects/:slug/references', async (req, reply) => {
    const { lib, projectDir } = await project(req.params.slug);
    await lib.listReferences();
    const saved = await saveUploads(req, lib.dir('references'));
    const references = await registerOrRemove(lib.dir('references'), saved, () => lib.registerReferences(saved));
    await done(projectDir, req.params.slug, t().jobs.uploadReferencesCommit({ count: saved.length }));
    return reply.status(201).send({ references });
  });

  app.patch<{ Params: { slug: string; '*': string } }>('/api/projects/:slug/references/item/*', async (req) => {
    const { lib, projectDir } = await project(req.params.slug);
    const entry = await lib.updateReference(req.params['*'], parse(refPatch, req.body));
    const dropped = entry.useForBrand ? false : await dropImageSource(projectDir, entry.file);
    await done(projectDir, req.params.slug, t().jobs.updateReferenceCommit({ file: entry.file }), dropped);
    return entry;
  });

  app.delete<{ Params: { slug: string; '*': string } }>('/api/projects/:slug/references/item/*', async (req) => {
    const { lib, projectDir } = await project(req.params.slug);
    await lib.removeReference(req.params['*']);
    const dropped = await dropImageSource(projectDir, req.params['*']);
    await done(projectDir, req.params.slug, t().jobs.deleteReferenceCommit({ file: req.params['*'] }), dropped);
    return { ok: true };
  });

  // Remote MCP (spec §5.4, `read_asset`): `?max=<px>` answers a PNG, JPEG, WebP or GIF of the library larger than that on its
  // long side brought down to it, as JPEG (when the media tools are there; otherwise, and for any other file, as it is).
  app.get<{ Params: { slug: string; '*': string }; Querystring: { max?: string } }>('/api/projects/:slug/files/*', async (req, reply) => {
    const { projectDir, lib } = await project(req.params.slug);
    const rel = posix.normalize(req.params['*'] ?? '.');
    const lower = rel.toLowerCase();
    if (lower === 'assets/assets.json' || lower === 'references/references.json') return reply.status(404).send({ error: t().errors.fileNotFoundShort });
    const max = req.query.max === undefined ? null : Number(req.query.max);
    if (max !== null && Number.isInteger(max) && max >= 64 && max <= 4096 && lower.startsWith('assets/') && SCALABLE_EXT.test(lower)) {
      const file = await lib.existingFile('assets', rel.slice('assets/'.length)).catch(() => null);
      const small = file ? await downscaledImage(ctx.media, file, max, tmpdir()) : null;
      if (small) {
        return reply.header('Content-Type', 'image/jpeg').header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', 'sandbox')
          .header('Cross-Origin-Resource-Policy', 'same-origin').send(small);
      }
    }
    return sendConfinedFile(reply, projectDir, req.params['*'] ?? '', ['assets/', 'references/']);
  });
}
