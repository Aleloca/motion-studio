import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AssetEntry, PlatformActor } from '@motion-studio/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { CompositionServer } from '../../compositions/composition-server.ts';
import { TOKEN_RE } from '../../compositions/serve-token.ts';
import { currentLocale, t } from '../../i18n.ts';
import { KeyedMutex } from '../../keyed-mutex.ts';
import { UPLOAD_LIMITS } from '../../library/upload.ts';
import { SLUG_RE } from '../../workspace-store.ts';
import { z } from 'zod';
import type { AuditLog } from '../audit.ts';
import { parseBody, type PlatformContext } from '../auth-routes.ts';
import { PlatformError, pluginRole, requireTotpIfNeeded } from '../guards.ts';
import type { WorkspaceHost } from '../workspace-host.ts';
import { McpToolError, type McpCaller } from './tools/registry.ts';
import { UPLOAD_LINK_MAX_FILES, type ReceivedFile, type UploadLink, type UploadLinks, type UploadScope } from './upload-links.ts';

/**
 * Remote MCP (spec §5.6): the preview link's page, `GET <PLATFORM_ORIGIN>/p/<token>`. `preview_draft` and `preview_version`
 * mint a live preview session for the platform origin and answer this page's URL.
 *
 * - No login and no cookie: the token (the composition session's own, 256 random bits) is the only capability, and it ends
 *   with its session (30 minutes; an expired, revoked or unknown token is a 404 page). The page never sets a cookie.
 * - It shows the composition and nothing else: no project, creative or person is named. It hosts the runtime page of
 *   `PREVIEW_ORIGIN` in a sandboxed iframe (`allow-scripts` only, as the web UI does) and drives it by postMessage: play
 *   (looping), pause and seek. Only messages from that iframe are read.
 * - Only a live preview session embeddable here (its `parentOrigin` is this page's origin) is hosted: a render session, or
 *   one minted for another origin, is a 404 too.
 * - Headers: a CSP with `default-src 'none'`, the page's one script by nonce, `frame-src <PREVIEW_ORIGIN>` and
 *   `frame-ancestors 'none'`; `no-referrer` (the token is in the URL), `no-store`, `nosniff`.
 *
 * Registered on the root app, outside the guarded scopes, before the SPA's not-found handler (which never sees `/p/…`).
 */

export interface PreviewLinksDeps {
  /** `PLATFORM_ORIGIN` when configured; otherwise the request's own origin (as the MCP endpoint's links name it). */
  origin?: string | undefined;
  /** The live previews' origin and composition server. Absent: every `/p` page is a 404. */
  preview?: { origin: () => string; server: () => Promise<CompositionServer> } | undefined;
}

export const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Strings put into the page's script: JSON, with `<` escaped so nothing closes the script element. */
const scriptJson = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c');

const STYLE = `html,body{margin:0;height:100%;background:#111;color:#ddd;font:14px system-ui,sans-serif}
body{display:flex;flex-direction:column;align-items:center;gap:10px;padding:12px;box-sizing:border-box}
#stage{border:0;background:#000;aspect-ratio:1/1;width:min(100%, calc(100vh - 110px));height:auto}
#bar{display:flex;align-items:center;gap:10px;width:min(100%, 720px)}
#toggle{min-width:84px;padding:6px 12px;border:1px solid #444;border-radius:6px;background:#222;color:#eee;font:inherit;cursor:pointer}
#toggle:disabled{opacity:.5;cursor:default}
#seek{flex:1}
#time{font-variant-numeric:tabular-nums;color:#999;min-width:88px;text-align:right}
#status{margin:0;color:#999;max-width:720px;text-align:center}
#errors{margin:0;padding-left:18px;color:#f08080;max-width:720px}`;

/**
 * The host page: the runtime iframe, a play/pause button, a seek bar and the runtime's errors. After `ready` it plays in a
 * loop; the bar follows the runtime's `time` messages and seeks on input (pausing first, as the app's player does).
 */
export function previewPageHtml(o: { frameUrl: string; nonce: string; lang: string; text: ReturnType<typeof t>['platform']['previewLink'] }): string {
  const x = o.text;
  return `<!doctype html>
<html lang="${escapeHtml(o.lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${escapeHtml(x.title)}</title>
<style>${STYLE}</style></head>
<body>
<iframe id="stage" sandbox="allow-scripts" src="${escapeHtml(o.frameUrl)}" title="${escapeHtml(x.title)}"></iframe>
<div id="bar">
<button id="toggle" type="button" disabled>${escapeHtml(x.pause)}</button>
<input id="seek" type="range" min="0" max="0" step="any" value="0" aria-label="${escapeHtml(x.position)}" disabled>
<span id="time">0.0 / 0.0 s</span>
</div>
<p id="status">${escapeHtml(x.loading)}</p>
<ul id="errors"></ul>
<script nonce="${escapeHtml(o.nonce)}">
(() => {
  const T = ${scriptJson({ play: x.play, pause: x.pause, stuck: x.stuck })};
  const frame = document.getElementById('stage');
  const toggle = document.getElementById('toggle');
  const seek = document.getElementById('seek');
  const time = document.getElementById('time');
  const status = document.getElementById('status');
  const errors = document.getElementById('errors');
  let duration = 0, playing = false, ready = false, dragging = false;
  const send = (m) => { if (frame.contentWindow) frame.contentWindow.postMessage(m, '*'); };
  const label = (t) => time.textContent = t.toFixed(1) + ' / ' + duration.toFixed(1) + ' s';
  const show = (e) => {
    if (!e || typeof e !== 'object') return;
    const li = document.createElement('li');
    li.textContent = String(e.code) + ': ' + String(e.message) + (e.clipId ? ' (' + String(e.clipId) + ')' : '');
    errors.appendChild(li);
  };
  const stuck = setTimeout(() => { if (!ready) status.textContent = T.stuck; }, 20000);
  toggle.addEventListener('click', () => {
    if (playing) send({ type: 'pause' }); else send({ type: 'play', loop: true });
  });
  seek.addEventListener('input', () => {
    dragging = true;
    if (playing) send({ type: 'pause' });
    const t = Math.max(0, Math.min(duration, Number(seek.value) || 0));
    send({ type: 'seek', t });
    label(t);
  });
  seek.addEventListener('change', () => { dragging = false; });
  window.addEventListener('message', (ev) => {
    if (!frame.contentWindow || ev.source !== frame.contentWindow) return;
    const m = ev.data;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'ready') {
      ready = true;
      clearTimeout(stuck);
      duration = Number(m.duration) || 0;
      if (Number(m.width) > 0 && Number(m.height) > 0) {
        frame.style.aspectRatio = m.width + '/' + m.height;
        frame.style.width = 'min(100%, calc((100vh - 110px) * ' + (m.width / m.height) + '))';
      }
      seek.max = String(duration);
      seek.disabled = false;
      toggle.disabled = false;
      status.textContent = '';
      if (Array.isArray(m.errors)) m.errors.forEach(show);
      send({ type: 'play', loop: true });
    } else if (m.type === 'time') {
      playing = m.playing === true;
      toggle.textContent = playing ? T.pause : T.play;
      const t = Number(m.t) || 0;
      if (!dragging) { seek.value = String(t); label(t); }
    } else if (m.type === 'error') {
      show(m.error);
    }
  });
})();
</script>
</body></html>
`;
}

/**
 * The page's headers: `frameSrc` only on a page that hosts a preview; `formSelf` on the upload page (its form posts to itself);
 * `mediaSelf` on a video's analysis page (its player reads this origin).
 */
export function pageHeaders(reply: FastifyReply, nonce: string | null, frameSrc: string | null, formSelf = false, mediaSelf = false): FastifyReply {
  const csp = [
    "default-src 'none'", "style-src 'unsafe-inline'", nonce ? `script-src 'nonce-${nonce}'` : null, frameSrc ? `frame-src ${frameSrc}` : null,
    mediaSelf ? "media-src 'self'" : null,
    "base-uri 'none'", formSelf ? "form-action 'self'" : "form-action 'none'", "frame-ancestors 'none'",
  ].filter(Boolean).join('; ');
  return reply
    .header('Content-Type', 'text/html; charset=utf-8')
    .header('Content-Security-Policy', csp)
    .header('Referrer-Policy', 'no-referrer')
    .header('Cache-Control', 'no-store')
    .header('X-Content-Type-Options', 'nosniff');
}

/** The page of a link that is no longer (or never was) a preview. */
function endedPage(reply: FastifyReply): FastifyReply {
  const x = t().platform.previewLink;
  const html = `<!doctype html>
<html lang="${escapeHtml(currentLocale())}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(x.title)}</title><style>${STYLE}</style></head>
<body><p id="status">${escapeHtml(x.ended)}</p></body></html>
`;
  return pageHeaders(reply, null, null).code(404).send(html);
}

export function registerPreviewLinks(app: FastifyInstance, deps: PreviewLinksDeps): void {
  const configured = deps.origin ? new URL(deps.origin).origin : null;
  const originOf = (req: FastifyRequest) => configured ?? `${req.protocol}://${req.host}`;

  app.get<{ Params: { token: string } }>('/p/:token', async (req, reply) => {
    const token = req.params.token;
    const preview = deps.preview;
    if (!preview || typeof token !== 'string' || !TOKEN_RE.test(token)) return endedPage(reply);
    const server = await preview.server().catch(() => null);
    const here = originOf(req);
    // Only a live preview session made to be embedded on this very origin.
    if (!server || server.previewParent(token) !== here) return endedPage(reply);
    const previewOrigin = new URL(preview.origin()).origin;
    const frameUrl = `${previewOrigin}/${token}/runtime/index.html?mode=preview&parentOrigin=${encodeURIComponent(here)}`;
    const nonce = randomBytes(18).toString('base64url');
    const html = previewPageHtml({ frameUrl, nonce, lang: currentLocale(), text: t().platform.previewLink });
    return pageHeaders(reply, nonce, previewOrigin).code(200).send(html);
  });
}

// ---- Upload links (spec §5.7) ----

/** An upload link's token: `randomToken()`, 32 bytes as base64url. */
const UPLOAD_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

const UPLOAD_STYLE = `html,body{margin:0;background:#111;color:#ddd;font:15px system-ui,sans-serif}
main{max-width:640px;margin:0 auto;padding:32px 20px;display:flex;flex-direction:column;gap:14px}
h1{font-size:20px;margin:0;color:#fff}
p{margin:0;line-height:1.45}
.muted{color:#999}
form{display:flex;flex-direction:column;gap:12px;padding:16px;border:1px solid #333;border-radius:8px;background:#181818}
button{align-self:flex-start;padding:8px 18px;border:1px solid #444;border-radius:6px;background:#2a5bd7;color:#fff;font:inherit;cursor:pointer}
code{display:block;padding:10px;border-radius:6px;background:#000;color:#cfc;font:13px ui-monospace,monospace;overflow-wrap:anywhere}
ul{margin:0;padding-left:20px}
a{color:#8ab4ff}`;

type UploadText = ReturnType<typeof t>['platform']['uploadLink'];

const uploadShell = (lang: string, title: string, body: string) => `<!doctype html>
<html lang="${escapeHtml(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title><style>${UPLOAD_STYLE}</style></head>
<body><main>${body}</main></body></html>
`;

/**
 * The upload page: a plain form (no script) that posts the picked files to this same URL as `multipart/form-data`, and the
 * command a terminal (Claude Code) would run instead.
 */
export function uploadPageHtml(o: { url: string; scope: UploadScope; lang: string; text: UploadText }): string {
  const x = o.text;
  return uploadShell(o.lang, x.title, `<h1>${escapeHtml(x.title)}</h1>
<p>${escapeHtml(x.intro({ reference: o.scope === 'reference' }))}</p>
<p class="muted">${escapeHtml(x.limits({ files: UPLOAD_LINK_MAX_FILES, mb: UPLOAD_LIMITS.fileSize / 1024 / 1024 }))}</p>
<form method="post" enctype="multipart/form-data">
<label for="files">${escapeHtml(x.pick)}</label>
<input id="files" name="file" type="file" multiple required>
<button type="submit">${escapeHtml(x.send)}</button>
</form>
<p class="muted">${escapeHtml(x.terminal)}</p>
<code>curl -F file=@photo.jpg -F file=@clip.mp4 ${escapeHtml(o.url)}</code>`);
}

/** What a browser sees after posting: the files received, or why none was. */
function uploadResultHtml(o: { lang: string; text: UploadText; files?: ReceivedFile[]; error?: string }): string {
  const x = o.text;
  const body = o.files
    ? `<p>${escapeHtml(x.received({ count: o.files.length }))}</p><ul>${o.files.map((f) => `<li>${escapeHtml(f.path)}</li>`).join('')}</ul>`
    : `<p>${escapeHtml(x.failed)}</p><p>${escapeHtml(o.error ?? '')}</p>`;
  return uploadShell(o.lang, x.title, `<h1>${escapeHtml(x.title)}</h1>${body}<p><a href="">${escapeHtml(x.more)}</a></p>`);
}

/** Whether the client asked for a page (a browser's form post) rather than JSON (curl, a program). */
const wantsHtml = (req: FastifyRequest) => /\btext\/html\b/.test(String(req.headers.accept ?? ''));

/** Leaves the body stream untouched: the core's upload route reads it (as the platform's forward does). */
const passBodyThrough = (_req: unknown, _payload: unknown, done: (err: Error | null, body?: unknown) => void) => done(null);

export interface TransferLinksDeps {
  /** `PLATFORM_ORIGIN` when configured; otherwise the request's own origin. */
  origin?: string | undefined;
  now: () => number;
  uploads: UploadLinks;
  /** An in-process caller as a connection's person (the MCP's, see caller.ts): `ip` and `host` the request's. */
  callerFor: (connectionId: string, req: FastifyRequest) => McpCaller;
  /** The workspace cores (the download route) and whether a workspace exists. */
  host: Pick<WorkspaceHost, 'forward' | 'actors' | 'policyRoles' | 'matched' | 'linkRequests'>;
  workspaceExists: (id: string) => boolean;
  audit: AuditLog;
  logError: (err: unknown) => void;
}

/**
 * Remote MCP (spec §5.7, §5.8): the upload and download links, on the root app outside the guarded scopes (no session, no
 * cookie set; the link is the capability). Both act through the cores' own routes, so limits, registration, commits,
 * events and the route policy are the app's:
 *
 * - `GET /u/<token>`: the upload page (404 unknown, 410 ended). `POST /u/<token>` (multipart, from that page or `curl -F`):
 *   the body streams, unread here, into the core's `POST /api/projects/:slug/assets?scope=` as the link's person through
 *   their connection (an in-process call: a revoked connection, a person no longer a member or now a viewer is refused as
 *   the UI would be; audited via mcp). 201 `{ files }` (a page for a browser); 410 `upload-link-expired`; 413
 *   `upload-link-full` once the link has received 50 files; the upload's own refusals as they came (413 over 200 MiB a file,
 *   or over the files the link has left: the core's upload is capped at those, `maxFiles`, and the link's uploads run one at
 *   a time, so a link never holds more than 50).
 * - `GET /d/<ws>.<project>.<download>/<name|zip>?e=<expiresAt>&s=<sig>`: a signed download (`signDownload`), streamed by
 *   the core's download route (Range as there) for an internal actor; 403 `download-link-invalid` when the signature does
 *   not match, 410 `download-link-expired` after `e`; the core's 404 once the download itself is gone. Audited
 *   `export.downloaded` (`via: 'mcp'`) when answered from its start, as the app's downloads are.
 */
export async function registerTransferLinks(app: FastifyInstance, deps: TransferLinksDeps): Promise<void> {
  const configured = deps.origin ? new URL(deps.origin).origin : null;
  const originOf = (req: FastifyRequest) => configured ?? `${req.protocol}://${req.host}`;

  const messagePage = (reply: FastifyReply, status: number, message: string): FastifyReply => {
    const x = t().platform.uploadLink;
    return pageHeaders(reply, null, null).code(status).send(uploadShell(currentLocale(), x.title, `<h1>${escapeHtml(x.title)}</h1><p>${escapeHtml(message)}</p>`));
  };
  /** A link's refusal: a page for a browser, `{ code, error }` for a program. */
  const refuse = (req: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string): FastifyReply => (wantsHtml(req)
    ? messagePage(reply, status, message)
    : reply.code(status).header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').send({ code, error: message }));

  /** The live link of `token`, or the refusal already sent. */
  const liveLink = (req: FastifyRequest<{ Params: { token: string } }>, reply: FastifyReply): UploadLink | FastifyReply => {
    const token = req.params.token;
    const link = typeof token === 'string' && UPLOAD_TOKEN_RE.test(token) ? deps.uploads.find(token) : null;
    if (!link) return refuse(req, reply, 404, 'not-found', t().platform.uploadLink.ended);
    if (deps.uploads.ended(link)) return refuse(req, reply, 410, 'upload-link-expired', t().platform.uploadLink.ended);
    return link;
  };
  const isLink = (v: UploadLink | FastifyReply): v is UploadLink => typeof (v as UploadLink).connectionId === 'string';
  const linkQueue = new KeyedMutex();

  await app.register(async (u) => {
    // The upload's body is the core's to read: nothing is parsed (nor size-limited) here.
    u.removeAllContentTypeParsers();
    u.addContentTypeParser('*', passBodyThrough);

    u.get<{ Params: { token: string } }>('/u/:token', async (req, reply) => {
      const link = liveLink(req, reply);
      if (!isLink(link)) return link;
      const html = uploadPageHtml({ url: `${originOf(req)}/u/${req.params.token}`, scope: link.scope, lang: currentLocale(), text: t().platform.uploadLink });
      return pageHeaders(reply, null, null, true).code(200).send(html);
    });

    // One upload at a time per link (in this process): each sees what the one before stored, so together they never pass 50.
    u.post<{ Params: { token: string } }>('/u/:token', async (req, reply) => linkQueue.run(req.params.token, async () => {
      const link = liveLink(req, reply);
      if (!isLink(link)) return link;
      const x = t().platform.uploadLink;
      const left = UPLOAD_LINK_MAX_FILES - link.files.length;
      if (left <= 0) return refuse(req, reply, 413, 'upload-link-full', x.full({ files: UPLOAD_LINK_MAX_FILES }));
      const contentType = req.headers['content-type'];
      if (typeof contentType !== 'string') return refuse(req, reply, 400, 'invalid-request', t().errors.noFileReceived);
      // The core's upload takes at most the files left: one more refuses the whole upload (413, nothing stored).
      const path = `/api/w/${encodeURIComponent(link.workspaceId)}/projects/${encodeURIComponent(link.project)}/assets?scope=${link.scope}&maxFiles=${left}`;
      let assets: AssetEntry[];
      try {
        const contentLength = req.headers['content-length'];
        ({ assets } = await deps.callerFor(link.connectionId, req)<{ assets: AssetEntry[] }>('POST', path, undefined, {
          stream: { body: req.raw, contentType, ...(typeof contentLength === 'string' ? { contentLength } : {}) },
        }));
      } catch (e) {
        if (!(e instanceof McpToolError)) throw e;
        // The connection was revoked (or the person disabled, or without 2FA now): the link ended with it.
        if (e.status === 401) return refuse(req, reply, 410, 'upload-link-expired', x.ended);
        return wantsHtml(req)
          ? pageHeaders(reply, null, null).code(e.status).send(uploadResultHtml({ lang: currentLocale(), text: x, error: e.message }))
          : refuse(req, reply, e.status, e.code, e.message);
      }
      const files: ReceivedFile[] = assets.map((a) => ({ name: a.file, size: a.bytes ?? 0, path: `assets/${a.file}` }));
      deps.uploads.record(req.params.token, files);
      if (wantsHtml(req)) return pageHeaders(reply, null, null).code(201).send(uploadResultHtml({ lang: currentLocale(), text: x, files }));
      return reply.code(201).header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').send({ files });
    }));
  });

  // ---- Signed downloads (spec §5.8) ----
  // `/d/*`, the path read here: a key (`<ws>.<project>.<download>`, up to 117 characters with a 63-character slug) and a
  // name are past the router's 100-character limit for a `:param`.
  app.get<{ Querystring: Record<string, unknown> }>('/d/*', async (req, reply) => {
    const plain = (status: number, code: string, message: string) =>
      reply.code(status).header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').send({ code, error: message });
    const invalid = () => plain(403, 'download-link-invalid', t().platform.downloadLinkInvalid);
    const { key, name } = downloadPath(req.raw.url ?? '');
    const target = key === null ? null : parseDownloadKey(key);
    const { e, s } = req.query;
    if (!target || typeof name !== 'string' || name === '' || name.length > 512 || typeof e !== 'string' || typeof s !== 'string') return invalid();
    const expiresAt = /^\d{1,16}$/.test(e) ? Number(e) : NaN;
    if (!Number.isSafeInteger(expiresAt) || !verifyDownload(target.ws, target.project, target.id, name, expiresAt, s)) return invalid();
    if (expiresAt <= deps.now()) return plain(410, 'download-link-expired', t().platform.downloadLinkExpired);
    if (!deps.workspaceExists(target.ws)) return plain(404, 'download-expired', t().export.downloadExpired);

    const raw = req.raw;
    const base = `/api/w/${target.ws}/projects/${target.project}/downloads/${target.id}`;
    raw.url = name === 'zip' ? `${base}/zip` : `${base}/files/${encodeURIComponent(name)}`;
    deps.host.actors.set(raw, DOWNLOAD_ACTOR);
    deps.host.policyRoles.set(raw, DOWNLOAD_ACTOR.role as 'member');
    deps.host.linkRequests.add(raw);
    if (req.method === 'GET') auditDownload(req, reply, target, name);
    reply.hijack();
    // The link is in this URL: never sent on as a referrer by whatever opens the file.
    reply.raw.setHeader('Referrer-Policy', 'no-referrer');
    await deps.host.forward(target.ws, raw, reply.raw).catch((err: unknown) => {
      deps.logError(err);
      if (!reply.raw.headersSent) reply.raw.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      reply.raw.end(JSON.stringify({ code: 'internal', error: t().platform.internal }));
    });
  });

  /**
   * `export.downloaded` (`via: 'mcp'`) once the file or zip is answered from its start (200, or 206 from byte 0), as the app's
   * own downloads are audited; never the signature nor a path of the server. The actor is the link (no session).
   */
  function auditDownload(req: FastifyRequest, reply: FastifyReply, target: DownloadKey, name: string): void {
    whenServed(req, reply, (status) => {
      try {
        deps.audit.append({
          actorType: 'client', actorLabel: DOWNLOAD_ACTOR.label, workspaceId: target.ws, action: 'export.downloaded', target: target.id,
          details: { project: target.project, download: target.id, file: name, status, via: 'mcp' }, ip: req.ip, client: 'mcp',
        });
      } catch (err) { deps.logError(err); }
    });
  }
}

/** Calls `write` once, when a file was answered from its start (200, or 206 from byte 0: a later range is not a new download). */
export function whenServed(req: FastifyRequest, reply: FastifyReply, write: (status: number) => void): void {
  let written = false;
  const once = () => {
    if (written) return;
    written = true;
    const status = reply.raw.statusCode;
    if (status === 200 || (status === 206 && /^bytes=0-/.test(String(req.headers.range ?? '').trim()))) write(status);
  };
  reply.raw.once('finish', once);
  reply.raw.once('close', once);
}

// ---- Download signatures ----

/** Who a signed download acts as in the core: the link itself, with a member's reach (the download routes' own need). */
const DOWNLOAD_ACTOR: PlatformActor = { userId: 'mcp-download-link', label: 'download link', role: 'member', via: 'mcp', tokenName: 'download link' };

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOWNLOAD_ID_RE = /^[0-9a-f]{16}$/;
const SIG_RE = /^[A-Za-z0-9_-]{43}$/;

interface DownloadKey { ws: string; project: string; id: string }

/** The key and the (decoded) name of `/d/<key>/<name>`: exactly two segments after `/d`, else nulls. */
function downloadPath(url: string): { key: string | null; name: string | null } {
  const parts = url.split('?', 1)[0]!.split('/');
  if (parts.length !== 4 || parts[1] !== 'd') return { key: null, name: null };
  try {
    return { key: decodeURIComponent(parts[2]!), name: decodeURIComponent(parts[3]!) };
  } catch {
    return { key: null, name: null };
  }
}

/** `<ws>.<project>.<download>` (a slug has no dot), or null. */
function parseDownloadKey(key: string): DownloadKey | null {
  const parts = typeof key === 'string' ? key.split('.') : [];
  if (parts.length !== 3) return null;
  const [ws, project, id] = parts as [string, string, string];
  return UUID_RE.test(ws) && SLUG_RE.test(project) && DOWNLOAD_ID_RE.test(id) ? { ws, project, id } : null;
}

/** `hkdf(SECRET_KEY, 'mcp-download')`, set when the platform is built (`setDownloadKey`). */
let downloadKey: Buffer | null = null;

/** Derives the download links' key from `SECRET_KEY` (label `mcp-download`). Called by `buildPlatformApp`. */
export function setDownloadKey(secretKey: Buffer): void {
  downloadKey = Buffer.from(hkdfSync('sha256', secretKey, Buffer.alloc(0), 'mcp-download', 32));
}

function downloadMac(ws: string, project: string, downloadId: string, name: string, expiresAt: number): Buffer {
  if (!downloadKey) throw new Error('The download links have no key: the platform was not built.');
  return createHmac('sha256', downloadKey).update(`${ws}\n${project}\n${downloadId}\n${name}\n${expiresAt}`).digest();
}

/**
 * Remote MCP (spec §5.8): the signature (`s`, base64url) of a download link: HMAC-SHA256 over the workspace, project,
 * download id, file name (`'zip'` for the zip) and `expiresAt` (ms), keyed by `hkdf(SECRET_KEY, 'mcp-download')`. The link
 * survives a restart and is bound to that one download and file. See `downloadLink` for the URL.
 */
export function signDownload(ws: string, project: string, downloadId: string, name: string | 'zip', expiresAt: number): string {
  return downloadMac(ws, project, downloadId, name, expiresAt).toString('base64url');
}

/**
 * Whether `sig` signs these values, compared in constant time as text: the one canonical encoding only (base64url's last
 * character carries spare bits, so a decoded compare would take several spellings of one signature).
 */
function verifyDownload(ws: string, project: string, downloadId: string, name: string, expiresAt: number, sig: string): boolean {
  if (!SIG_RE.test(sig)) return false;
  return sameSignature(sig, downloadMac(ws, project, downloadId, name, expiresAt));
}

/** Whether `sig` is `mac` as base64url, in its canonical spelling, compared in constant time. */
export function sameSignature(sig: string, mac: Buffer): boolean {
  const given = Buffer.from(sig, 'utf8');
  const want = Buffer.from(mac.toString('base64url'), 'utf8');
  return given.length === want.length && timingSafeEqual(given, want);
}

/** A signed download link: `<origin>/d/<ws>.<project>.<downloadId>/<name>?e=<expiresAt>&s=<sig>` (`name` `'zip'`: the zip). */
export function downloadLink(origin: string, ws: string, project: string, downloadId: string, name: string | 'zip', expiresAt: number): string {
  const s = signDownload(ws, project, downloadId, name, expiresAt);
  return `${new URL(origin).origin}/d/${ws}.${project}.${downloadId}/${encodeURIComponent(name)}?e=${expiresAt}&s=${s}`;
}

// ---- The upload-link routes the tools call (inside `/api/w`'s guarded scope) ----

const uploadLinkBody = z.object({ scope: z.enum(['library', 'reference']).default('library') }).strict();

/**
 * Remote MCP (spec §5.7): `upload_link` and `upload_status` behind the workspace guards, for the person's Claude alone (a
 * request that did not come through a connector: 404).
 * - `POST /api/w/:id/projects/:slug/upload-links` `{ scope }` → `{ token, expiresAt }`: a 15-minute link for this person,
 *   their connection, this project and scope. Members only: a viewer gets the UI's 403 `role`; a project that does not
 *   exist 404.
 * - `GET /api/w/:id/projects/:slug/upload-links/:token` → `{ files, expiresAt, ended }`: what the link received; 404 unless
 *   it is this person's link for this very workspace and project.
 */
export function registerUploadLinkRoutes(
  scope: FastifyInstance, ctx: Pick<PlatformContext, 'workspaces'>,
  deps: { uploads: UploadLinks; assertProject: (ws: string, project: string) => Promise<void>; clientProject?: (ws: string, project: string) => boolean },
): void {
  const notFound = () => new PlatformError(404, 'not-found', t().errors.notFound);
  /** The connector's person in the workspace, with their role there (404 from anywhere but the MCP, or for a stranger). */
  const viaMcp = (req: FastifyRequest, id: string) => {
    const s = requireTotpIfNeeded(req);
    const plugin = req.platform.plugin;
    if (!plugin || plugin.via !== 'mcp') throw notFound();
    const role = ctx.workspaces.roleOf(s.user, id);
    if (role === null) throw notFound();
    try { ctx.workspaces.get(id); } catch { throw notFound(); }
    return { user: s.user, connectionId: plugin.tokenId, role: pluginRole(role), workspaceRole: role };
  };
  type Req = { Params: { id: string; slug: string } };

  scope.post<Req>('/:id/projects/:slug/upload-links', async (req) => {
    const { id, slug } = req.params;
    const me = viaMcp(req, id);
    if (me.role === 'viewer') throw new PlatformError(403, 'role', t().platform.roleTooLow);
    const body = parseBody(uploadLinkBody, req.body);
    if (!SLUG_RE.test(slug)) throw notFound();
    // Final review R1: nothing is uploaded by a person into a service client's project (admins 403, others 404).
    if (deps.clientProject?.(id, slug)) {
      if (me.workspaceRole === 'admin' || me.workspaceRole === 'server-admin' || me.user.isAdmin) throw new PlatformError(403, 'client-project', t().platform.clientProjectReadOnly);
      throw notFound();
    }
    await deps.assertProject(id, slug);
    return deps.uploads.create({ userId: me.user.id, connectionId: me.connectionId, workspaceId: id, project: slug, scope: body.scope });
  });

  scope.get<Req & { Params: { token: string } }>('/:id/projects/:slug/upload-links/:token', async (req) => {
    const { id, slug, token } = req.params;
    const me = viaMcp(req, id);
    const link = UPLOAD_TOKEN_RE.test(token) ? deps.uploads.find(token) : null;
    if (!link || link.userId !== me.user.id || link.workspaceId !== id || link.project !== slug) throw notFound();
    return { files: link.files, expiresAt: link.expiresAt, ended: deps.uploads.ended(link) };
  });
}
