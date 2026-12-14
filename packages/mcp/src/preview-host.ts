import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { startCompositionServer, type CompositionServer } from '@motion-studio/core/composition-server';

/**
 * The local preview (server phase 7): the desktop app's composition server (`startCompositionServer`, the same isolation:
 * its own loopback listener, session tokens, the runtime in a sandboxed iframe) serving a composition of the local folder,
 * and a tiny host page server, both on 127.0.0.1 with random ports. The host page is the "UI" that embeds the preview
 * iframe: its origin is the composition server's only UI origin (the runtime page's `frame-ancestors`).
 */

export interface HostPageOptions {
  title: string;
  /** The preview session's runtime page (`…/runtime/index.html?mode=preview&parentOrigin=<host origin>`). */
  frameUrl: string;
  width: number;
  height: number;
  /** Lines shown under the player (e.g. that video clips play their own files here). */
  notes: string[];
  /** The CSP nonce of the page's script. */
  nonce?: string;
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * The host page: the runtime page in a sandboxed iframe (`allow-scripts` only, as the web UI embeds it). The page accepts
 * messages only from that iframe (`event.source`, the runtime's origin is opaque); after `ready` it sends
 * `{ type: 'play', loop: true }`, and it lists the runtime's errors (`ready.errors` and `error` messages) as text.
 */
export function hostPageHtml(o: HostPageOptions): string {
  const nonce = o.nonce ? ` nonce="${escapeHtml(o.nonce)}"` : '';
  const notes = o.notes.map((n) => `<p class="note">${escapeHtml(n)}</p>`).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(o.title)} · Motion Studio preview</title>
<style>
html,body{margin:0;height:100%;background:#111;color:#ddd;font:14px system-ui,sans-serif}
body{display:flex;flex-direction:column;align-items:center;gap:8px;padding:12px;box-sizing:border-box}
h1{font-size:14px;font-weight:600;margin:0}
#stage{border:0;background:#000;aspect-ratio:${o.width}/${o.height};width:min(100%, calc((100vh - 120px) * ${o.width / o.height}));height:auto}
#status,.note{margin:0;color:#999}
#errors{margin:0;padding-left:18px;color:#f08080;max-width:100%}
</style></head>
<body>
<h1>${escapeHtml(o.title)}</h1>
<iframe id="stage" sandbox="allow-scripts" src="${escapeHtml(o.frameUrl)}" title="Composition preview"></iframe>
<p id="status">Loading…</p>
${notes}
<ul id="errors"></ul>
<script${nonce}>
(() => {
  const frame = document.getElementById('stage');
  const status = document.getElementById('status');
  const errors = document.getElementById('errors');
  const show = (e) => {
    if (!e || typeof e !== 'object') return;
    const li = document.createElement('li');
    li.textContent = String(e.code) + ': ' + String(e.message) + (e.clipId ? ' (clip ' + String(e.clipId) + ')' : '');
    errors.appendChild(li);
  };
  window.addEventListener('message', (ev) => {
    if (!frame.contentWindow || ev.source !== frame.contentWindow) return;
    const m = ev.data;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'ready') {
      if (Array.isArray(m.errors)) m.errors.forEach(show);
      status.textContent = 'Playing (loop).';
      frame.contentWindow.postMessage({ type: 'play', loop: true }, '*');
    } else if (m.type === 'error') {
      show(m.error);
    }
  });
})();
</script>
</body></html>
`;
}

export interface OpenPreview {
  creativeDir: string;
  /** `outputs/v<N>`. */
  versionDir: string;
  format: string;
  /** Parsed, normalised and validated. */
  composition: unknown;
  title: string;
  notes: string[];
}

export interface PreviewHost {
  /** The host page server's origin (`http://127.0.0.1:<port>`). */
  origin: string;
  /** The address it listens on. */
  address: string;
  compositionOrigin: string;
  /** Mints a preview session and its host page; returns the page's URL and when the session ends. */
  open(o: OpenPreview): Promise<{ url: string; expiresAt: number }>;
  close(): Promise<void>;
}

export async function startPreviewHost(o: { distDir: string }): Promise<PreviewHost> {
  const pages = new Map<string, { html: string; nonce: string; expiresAt: number }>();
  let origin = '';
  let comp: CompositionServer | undefined;
  const server: Server = createServer((req, res) => {
    // DNS rebinding: only this exact loopback host.
    if (req.headers.host !== new URL(origin).host) return void res.writeHead(421).end();
    if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405).end();
    const m = /^\/p\/([A-Za-z0-9_-]{16,64})$/.exec(new URL(req.url ?? '/', origin).pathname);
    const page = m ? pages.get(m[1]!) : undefined;
    if (!page || page.expiresAt < Date.now()) {
      if (m) pages.delete(m[1]!);
      return void res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('This preview ended: run the preview tool again.');
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${page.nonce}'; frame-src ${comp!.origin}; base-uri 'none'; form-action 'none'`,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : page.html);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('the preview server has no port');
  origin = `http://127.0.0.1:${addr.port}`;
  try {
    comp = await startCompositionServer({ uiOrigins: () => [origin], distDir: o.distDir });
  } catch (e) {
    server.close();
    throw e;
  }
  const composition = comp;
  return {
    origin,
    address: addr.address,
    compositionOrigin: composition.origin,
    async open(p) {
      const session = await composition.mintSession({
        creativeDir: p.creativeDir, versionDir: p.versionDir, format: p.format, composition: p.composition, mode: 'preview', parentOrigin: origin,
      });
      const c = p.composition as { width: number; height: number };
      const id = randomBytes(18).toString('base64url');
      const nonce = randomBytes(18).toString('base64url');
      pages.set(id, { html: hostPageHtml({ title: p.title, frameUrl: session.url, width: c.width, height: c.height, notes: p.notes, nonce }), nonce, expiresAt: session.expiresAt });
      return { url: `${origin}/p/${id}`, expiresAt: session.expiresAt };
    },
    async close() {
      await composition.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
