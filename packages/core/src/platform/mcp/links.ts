import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { CompositionServer } from '../../compositions/composition-server.ts';
import { TOKEN_RE } from '../../compositions/serve-token.ts';
import { currentLocale, t } from '../../i18n.ts';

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

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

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

/** The page's headers: `frameSrc` only on a page that hosts a preview. */
function pageHeaders(reply: FastifyReply, nonce: string | null, frameSrc: string | null): FastifyReply {
  const csp = [
    "default-src 'none'", "style-src 'unsafe-inline'", nonce ? `script-src 'nonce-${nonce}'` : null, frameSrc ? `frame-src ${frameSrc}` : null,
    "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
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
