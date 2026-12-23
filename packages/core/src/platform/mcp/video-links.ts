import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import {
  isLocale, LOOK_PARTS, messages, parseAnalysisBody, transcriptSrt, transcriptTxt, transcriptVtt,
  type AnalysisBody, type Locale, type Messages, type PlatformActor, type SidecarHeader, type VideoAnalysisView,
} from '@motion-studio/shared';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { FRAMES_ROOT, formatTime } from '../../analysis/sidecar.ts';
import { hashVideo } from '../../analysis/video-hash.ts';
import { currentLocale, t } from '../../i18n.ts';
import { attachment, attachmentDisposition } from '../../server/download-routes.ts';
import { SLUG_RE } from '../../workspace-store.ts';
import type { AuditLog } from '../audit.ts';
import type { WorkspaceHost } from '../workspace-host.ts';
import { escapeHtml, pageHeaders, sameSignature, UUID_RE, whenServed } from './links.ts';

/**
 * Video analysis through the remote MCP: the signed page of one video's analysis, `<PLATFORM_ORIGIN>/v/<token>`, and its files.
 *
 * - No login and no cookie: the link is the capability. `<token>` is base64url of `{ ws, project, file, sha256, exp }`, a dot,
 *   and its HMAC-SHA256 under `hkdf(SECRET_KEY, 'mcp-video')`; it lasts 24 hours and survives a restart.
 * - It is bound to one content: it is live while the video's analysis is of `sha256` and the file still has that content. A
 *   video replaced, deleted or analysed anew with other content ends it (410), as its time does.
 * - The analysis is read through the core's own route, as an internal viewer; the video streams through the core's file route
 *   (Range as there).
 * - Everything in an analysis is someone's text: it is escaped on the page. The server's paths in it (the key frames' cache)
 *   are never shown.
 */
export const VIDEO_LINK_MS = 24 * 60 * 60_000;

const claimsSchema = z.object({
  ws: z.string().regex(UUID_RE), project: z.string().regex(SLUG_RE), file: z.string().regex(/^assets\/[^.]/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/), exp: z.number().int(),
}).strict();
type Claims = z.infer<typeof claimsSchema>;
export type VideoLinkTarget = Omit<Claims, 'exp'>;

/** `hkdf(SECRET_KEY, 'mcp-video')`, set when the platform is built (as the download links' key). */
let videoKey: Buffer | null = null;

/** Derives the video links' key from `SECRET_KEY` (label `mcp-video`). Called by `buildPlatformApp`. */
export function setVideoLinkKey(secretKey: Buffer): void {
  videoKey = Buffer.from(hkdfSync('sha256', secretKey, Buffer.alloc(0), 'mcp-video', 32));
}

function videoMac(payload: string): Buffer {
  if (!videoKey) throw new Error('The video links have no key: the platform was not built.');
  return createHmac('sha256', videoKey).update(payload).digest();
}

/** The claims of a token we signed (the very text signed: no other spelling of it), expired or not; else null. */
function readToken(token: string): Claims | null {
  const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!m || !sameSignature(m[2]!, videoMac(m[1]!))) return null;
  return claimsSchema.safeParse(JSON.parse(Buffer.from(m[1]!, 'base64url').toString('utf8'))).data ?? null;
}

export interface VideoLinks {
  page: string;
  video: string;
  analysis: string;
  transcript: { txt: string; srt: string; vtt: string } | null;
  expiresAt: string;
}

/** The links of a video's analysis (`file`: `assets/…`; `sha256`: the content analysed), for 24 hours from `now`. */
export function videoLinks(origin: string, target: VideoLinkTarget, now: number, hasTranscript: boolean): VideoLinks {
  const exp = now + VIDEO_LINK_MS;
  const { ws, project, file, sha256 } = target;
  const payload = Buffer.from(JSON.stringify({ ws, project, file, sha256, exp } satisfies Claims), 'utf8').toString('base64url');
  const page = `${new URL(origin).origin}/v/${payload}.${videoMac(payload).toString('base64url')}`;
  return { ...filesOf(page, hasTranscript), expiresAt: new Date(exp).toISOString() };
}

function filesOf(page: string, hasTranscript: boolean): Omit<VideoLinks, 'expiresAt'> {
  return {
    page, video: `${page}/video`, analysis: `${page}/analysis.md`,
    transcript: hasTranscript ? { txt: `${page}/transcript.txt`, srt: `${page}/transcript.srt`, vtt: `${page}/transcript.vtt` } : null,
  };
}

/** A path in the frames' cache, as the core writes it: not the end of a web address (`acme.studio/…`), up to a quote or a space. */
const FRAME_PATH = `(?<![\\w-])${FRAMES_ROOT.replace(/\./g, '\\.')}/[\\w./-]*`;
const FRAME_LINE = new RegExp(`^[ \\t]*-[ \\t]+Frame:[ \\t]*${FRAME_PATH}[ \\t\\r]*(?:\\n|$)`, 'gim');
const FRAME_PATHS = new RegExp(FRAME_PATH, 'g');
/** The analysis as it may leave the server: without its frames, whose files are in the project's cache. */
export const publicBody = (body: string) => body.replace(FRAME_LINE, '').replace(FRAME_PATHS, '');

const TRANSCRIPTS = {
  'transcript.txt': { ext: 'txt', type: 'text/plain; charset=utf-8', of: transcriptTxt },
  'transcript.srt': { ext: 'srt', type: 'application/x-subrip; charset=utf-8', of: transcriptSrt },
  'transcript.vtt': { ext: 'vtt', type: 'text/vtt; charset=utf-8', of: transcriptVtt },
} as const;

/** Who a link reads as in the core: the link itself, with the least reach. */
const LINK_ACTOR: PlatformActor = { userId: 'mcp-video-link', label: 'video analysis link', role: 'viewer', via: 'mcp', tokenName: 'video analysis link' };

export interface VideoLinksDeps {
  now: () => number;
  host: Pick<WorkspaceHost, 'forward' | 'actors' | 'policyRoles' | 'projectDirOf' | 'linkRequests'>;
  workspaceExists: (id: string) => boolean;
  audit: AuditLog;
  logError: (err: unknown) => void;
}

/** The page's own words: in the first language of the browser we have, else the server's (the person who opens it has no account here). */
function languageOf(req: FastifyRequest): Locale {
  for (const part of (req.headers['accept-language'] ?? '').split(',')) {
    const lang = part.trim().toLowerCase().split(/[-;]/)[0];
    if (isLocale(lang)) return lang;
  }
  return currentLocale();
}

/** An opening of the page is audited at most once per link in this time. */
const VIEW_AUDIT_MS = 10 * 60_000;

/**
 * `GET /v/<token>[/video | /analysis.md | /transcript.txt | .srt | .vtt]`, on the root app (no session, no cookie), and
 * `/v/<token>/player`: the page's player, the same video to watch. Saving a file is audited `analysis.downloaded`; a player
 * asks for its video again and again, so watching is the page's `analysis.viewed`.
 */
export function registerVideoLinks(app: FastifyInstance, deps: VideoLinksDeps): void {
  const asLink = (req: FastifyRequest) => {
    deps.host.actors.set(req.raw, LINK_ACTOR);
    deps.host.policyRoles.set(req.raw, 'viewer');
    deps.host.linkRequests.add(req.raw);
  };
  // Reads a core's JSON in process: never listens, and its requests come from `inject` below alone.
  const reader = Fastify();
  reader.get<{ Params: { ws: string } }>('/api/w/:ws/*', async (req, reply) => {
    asLink(req);
    reply.hijack();
    await deps.host.forward(req.params.ws, req.raw, reply.raw).catch((err: unknown) => {
      deps.logError(err);
      if (!reply.raw.headersSent) reply.raw.writeHead(500);
      reply.raw.end();
    });
  });
  app.addHook('onClose', () => reader.close());

  /**
   * The link's analysis while it is live, else null. Called for every range of the video too: the content's hash is kept by
   * `hashVideo` (path, size, mtime, inode), so a video is read whole once, not per request.
   */
  const liveAnalysis = async (c: Claims): Promise<{ header: SidecarHeader; body: string } | null> => {
    if (!deps.workspaceExists(c.ws)) return null;
    const res = await reader.inject({ method: 'GET', url: `/api/w/${c.ws}/projects/${c.project}/video-analyses/view?file=${encodeURIComponent(c.file)}` });
    if (res.statusCode >= 500) throw new Error(`the analysis of a video link could not be read (${res.statusCode})`);
    if (res.statusCode !== 200) return null;
    const { header, body } = res.json<VideoAnalysisView>();
    if (!header || body === null || header.sha256 !== c.sha256) return null;
    // Not the view's `state`: while the video is analysed again that says `running`, whatever the file now holds.
    const now = await hashVideo(join(await deps.host.projectDirOf(c.ws, c.project), c.file)).catch(() => null);
    return now?.sha256 === c.sha256 ? { header, body: publicBody(body) } : null;
  };

  const message = (reply: FastifyReply, lang: Locale, status: number, pick: (x: Messages['platform']['videoLink']) => string) => {
    const x = messages(lang).platform.videoLink;
    return pageHeaders(reply, null, null).code(status).send(shell(lang, x.title, `<h1>${escapeHtml(x.title)}</h1><p>${escapeHtml(pick(x))}</p>`));
  };

  // The path is read here: a token is past the router's 100-character limit for a `:param`.
  app.get('/v/*', async (req, reply) => {
    const lang = languageOf(req);
    const [token = '', ...rest] = (req.raw.url ?? '').split('?', 1)[0]!.slice('/v/'.length).split('/');
    const file = rest.join('/');
    const claims = readToken(token);
    if (!claims) return message(reply, lang, 403, (x) => x.invalid);
    if (claims.exp <= deps.now()) return message(reply, lang, 410, (x) => x.ended);
    const live = await liveAnalysis(claims);
    if (!live) return message(reply, lang, 410, (x) => x.ended);

    const name = claims.file.slice(claims.file.lastIndexOf('/') + 1);
    const parsed = parseAnalysisBody(live.body);
    const transcript = parsed?.transcript ?? [];

    if (rest.length === 0) {
      auditView(req, reply, claims, token);
      const nonce = randomBytes(18).toString('base64url');
      const html = videoPageHtml({ lang, name, files: filesOf(`/v/${token}`, transcript.length > 0), header: live.header, body: live.body, parsed, nonce });
      return pageHeaders(reply, nonce, null, false, true).code(200).send(html);
    }
    if (file === 'video') {
      auditDownload(req, reply, claims, file);
      return streamVideo(req, reply, claims, name);
    }
    if (file === 'player') return streamVideo(req, reply, claims, null);
    const download = (ext: string, type: string, content: string) => {
      auditDownload(req, reply, claims, file);
      return attachment(reply, `${name.replace(/\.[^.]+$/, '')}.${ext}`).header('Referrer-Policy', 'no-referrer').type(type).send(content);
    };
    if (file === 'analysis.md') return download('md', 'text/markdown; charset=utf-8', live.body);
    const kind = Object.hasOwn(TRANSCRIPTS, file) ? TRANSCRIPTS[file as keyof typeof TRANSCRIPTS] : null;
    if (!kind || transcript.length === 0) return message(reply, lang, 404, (x) => x.noFile);
    return download(kind.ext, kind.type, kind.of(transcript));
  });

  /** The video, from the core's file route (Range as there): a file to save as `saveAs`, or (null) to watch. */
  async function streamVideo(req: FastifyRequest, reply: FastifyReply, c: Claims, saveAs: string | null): Promise<void> {
    const { raw } = req;
    const res = reply.raw;
    raw.url = `/api/w/${c.ws}/projects/${c.project}/files/${c.file.split('/').map(encodeURIComponent).join('/')}`;
    asLink(req);
    reply.hijack();
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (saveAs !== null) res.setHeader('Content-Disposition', attachmentDisposition(saveAs));
    // The core's route lets a file be cached and revalidated: what a link shows must not outlive it.
    const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => ServerResponse;
    res.writeHead = ((...args: unknown[]) => {
      res.setHeader('Cache-Control', 'no-store');
      return writeHead(...args);
    }) as typeof res.writeHead;
    await deps.host.forward(c.ws, raw, res).catch((err: unknown) => {
      deps.logError(err);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 'internal', error: t().platform.internal }));
    });
  }

  /** `analysis.downloaded` (`via: 'mcp'`), as the signed downloads' `export.downloaded`: never the token. */
  function auditDownload(req: FastifyRequest, reply: FastifyReply, c: Claims, download: string): void {
    if (req.method !== 'GET') return;
    whenServed(req, reply, (status) => audit(req, c, 'analysis.downloaded', { download, status }));
  }

  /** When each link's page was last audited as opened (links we signed only; those past `VIEW_AUDIT_MS` are dropped). */
  const viewed = new Map<string, number>();

  /** `analysis.viewed`: the page was opened, once per link in `VIEW_AUDIT_MS`. */
  function auditView(req: FastifyRequest, reply: FastifyReply, c: Claims, token: string): void {
    if (req.method !== 'GET') return;
    whenServed(req, reply, () => {
      const now = deps.now();
      for (const [k, at] of viewed) if (now - at >= VIEW_AUDIT_MS) viewed.delete(k);
      if (viewed.has(token)) return;
      viewed.set(token, now);
      audit(req, c, 'analysis.viewed', {});
    });
  }

  function audit(req: FastifyRequest, c: Claims, action: string, details: Record<string, unknown>): void {
    try {
      deps.audit.append({
        actorType: 'client', actorLabel: LINK_ACTOR.label, workspaceId: c.ws, action, target: c.file,
        details: { project: c.project, ...details, via: 'mcp' }, ip: req.ip, client: 'mcp',
      });
    } catch (err) { deps.logError(err); }
  }
}

// ---- The page ----

const STYLE = `:root{color-scheme:light dark;--bg:#fff;--fg:#1c1c1e;--muted:#63636a;--line:#dedee3;--link:#1f55c4}
@media (prefers-color-scheme:dark){:root{--bg:#131315;--fg:#ececef;--muted:#a0a0a8;--line:#333338;--link:#8ab4ff}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}
main{max-width:760px;margin:0 auto;padding:16px 16px 48px}
h1{font-size:20px;line-height:1.3;margin:0 0 12px}
h2{font-size:17px;margin:32px 0 8px}
p{margin:0 0 8px;white-space:pre-line}
.muted{color:var(--muted);font-size:14px}
.player{position:sticky;top:0;z-index:1;background:var(--bg);padding:8px 0}
video{display:block;width:100%;max-height:45vh;background:#000;border-radius:8px}
ol,ul{list-style:none;margin:0;padding:0}
.rows li{display:grid;grid-template-columns:72px minmax(0,1fr);gap:8px;padding:4px 0;border-top:1px solid var(--line)}
.rows p{margin:0;padding:6px 0}
.rows .muted{padding-top:0}
button{align-self:start;min-height:36px;padding:0 4px 0 0;border:0;background:none;color:var(--link);font:inherit;font-variant-numeric:tabular-nums;text-align:left;cursor:pointer}
a{color:var(--link)}
button:hover{text-decoration:underline}
:focus-visible{outline:2px solid var(--link);outline-offset:2px;border-radius:4px}
.files a{display:inline-block;padding:6px 0}
pre{margin:0;white-space:pre-wrap;font:inherit}`;

const shell = (lang: Locale, title: string, main: string) => `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><main>${main}</main></body></html>
`;

/** The page: the player, the analysis (or its text, when a person rewrote it) and the downloads. A time moves the player. */
function videoPageHtml(o: {
  lang: Locale; name: string; files: Omit<VideoLinks, 'expiresAt'>; header: SidecarHeader; body: string; parsed: AnalysisBody | null; nonce: string;
}): string {
  const x = messages(o.lang).platform.videoLink;
  const v = messages(o.lang).videoAnalysis;
  const muted = (s: string) => `<p class="muted">${escapeHtml(s)}</p>`;
  const row = (at: number, inner: string) =>
    `<li><button type="button" data-t="${at}" aria-label="${escapeHtml(v.seek({ time: formatTime(at) }))}">${formatTime(at)}</button><div>${inner}</div></li>`;
  const rows = (items: string[]) => `<ol class="rows">${items.join('\n')}</ol>`;
  const text = (s: string) => `<p>${escapeHtml(s)}</p>`;

  const analysis = (a: AnalysisBody): string => {
    const why = v.noTranscript;
    const noTranscript = !o.header.hasAudio ? why.noAudio : o.header.transcript === 'none-skipped' ? why.skipped : o.header.transcript === 'none-no-speech' ? why.noSpeech : why.empty;
    return `<h2>${escapeHtml(v.summary)}</h2>${a.summary ? text(a.summary) : muted(x.noSummary)}
<h2>${escapeHtml(v.timeline)}</h2>${a.timeline.length ? rows(a.timeline.map((s) => row(s.from, text(s.onScreen)
    + (s.onScreenText.length ? muted(`${v.onScreenText}: ${s.onScreenText.join(' · ')}`) : '')))) : muted(x.noScenes)}
${a.usableMoments.length ? `<h2>${escapeHtml(v.moments)}</h2>${rows(a.usableMoments.map((m) => row(m.from, text(m.why))))}` : ''}
${a.look ? `<h2>${escapeHtml(v.look.title)}</h2>${LOOK_PARTS.filter((k) => a.look![k]).map((k) => text(`${v.look[k]}: ${a.look![k]}`)).join('\n')}` : ''}
<h2>${escapeHtml(v.transcript)}</h2>${a.transcript.length ? `${muted(v.automatic)}${rows(a.transcript.map((l) => row(l.from, text(l.text))))}` : muted(noTranscript)}`;
  };

  const { files } = o;
  const link = (href: string, label: string) => `<li><a href="${escapeHtml(href)}">${escapeHtml(label)}</a></li>`;
  return shell(o.lang, `${o.name} · ${x.title}`, `<h1>${escapeHtml(o.name)}</h1>
<div class="player"><video id="video" src="${escapeHtml(`${files.page}/player`)}" controls controlslist="nodownload" playsinline preload="metadata"></video></div>
${o.parsed ? analysis(o.parsed) : `<h2>${escapeHtml(v.section)}</h2><pre>${escapeHtml(o.body)}</pre>`}
<h2>${escapeHtml(x.downloads)}</h2><ul class="files">
${files.transcript ? [link(files.transcript.txt, x.files.txt), link(files.transcript.srt, x.files.srt), link(files.transcript.vtt, x.files.vtt)].join('\n') : ''}
${link(files.analysis, x.files.analysis)}
${link(files.video, x.files.video)}
</ul>
<script nonce="${escapeHtml(o.nonce)}">
(() => {
  const video = document.getElementById('video');
  document.addEventListener('click', (ev) => {
    const b = ev.target instanceof Element ? ev.target.closest('button[data-t]') : null;
    if (!b) return;
    video.currentTime = Number(b.dataset.t);
    video.play().catch(() => {});
  });
})();
</script>`);
}
