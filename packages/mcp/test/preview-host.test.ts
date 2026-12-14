// @vitest-environment node
/**
 * Server phase 7, Task 10: the local preview. The host page (jsdom over its own script) and the two loopback servers: the
 * host page server and the composition server, whose runtime page the host page embeds.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { RUNTIME_DIST_DIR } from '@motion-studio/composition-runtime/dist';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hostPageHtml, startPreviewHost, type PreviewHost } from '../src/preview-host.ts';

const FORMAT = 'instagram-post-1x1';
const composition = {
  $schema: 'motion-studio/composition@1', width: 1080, height: 1080, fps: 30, duration: 4, background: '#101010', fonts: [], scenes: [],
  tracks: [{ id: 'visual', kind: 'visual', clips: [{ id: 'bg', type: 'shape', start: 0, duration: 4, props: { x: 0, y: 0, width: 1080, height: 1080, fill: '#2060c0' } }] }],
};

/** A GET over node:http (no fetch: its Sec-Fetch headers are not a browser's). */
function get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    request(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject).end();
  });
}

describe('the host page', () => {
  const page = (frameUrl: string) => new JSDOM(hostPageHtml({ title: 'promo / instagram-post-1x1 v2', frameUrl, width: 1080, height: 1080, notes: ['a note'] }), { runScripts: 'dangerously' });

  it('embeds the session URL in a sandboxed iframe, and sends play (loop) after ready', () => {
    const url = 'http://127.0.0.1:4100/tok/runtime/index.html?mode=preview&parentOrigin=http%3A%2F%2F127.0.0.1%3A4200';
    const dom = page(url);
    const frame = dom.window.document.querySelector('iframe')!;
    expect(frame.getAttribute('src')).toBe(url);
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    const post = vi.fn();
    frame.contentWindow!.postMessage = post;
    // A message from anything but the iframe is ignored.
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'ready', errors: [] }, source: dom.window }));
    expect(post).not.toHaveBeenCalled();
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'ready', version: 1, errors: [] }, source: frame.contentWindow }));
    expect(post).toHaveBeenCalledWith({ type: 'play', loop: true }, '*');
    expect(dom.window.document.body.textContent).toContain('a note');
  });

  it('shows the runtime errors it receives, as text', () => {
    const dom = page('http://127.0.0.1:4100/tok/runtime/index.html');
    const frame = dom.window.document.querySelector('iframe')!;
    frame.contentWindow!.postMessage = vi.fn();
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'ready', errors: [{ code: 'assetLoadFailed', message: 'assets/<b>x</b>.png did not load' }] }, source: frame.contentWindow,
    }));
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'error', error: { code: 'layerError', message: 'boom' } }, source: frame.contentWindow }));
    const text = dom.window.document.getElementById('errors')!.textContent!;
    expect(text).toContain('assetLoadFailed: assets/<b>x</b>.png did not load');
    expect(text).toContain('layerError: boom');
    expect(dom.window.document.querySelector('#errors b')).toBeNull();
  });

  it('escapes the URL and the title', () => {
    const html = hostPageHtml({ title: '<script>x</script>', frameUrl: 'http://127.0.0.1:1/a?b=1&c="2"', width: 10, height: 10, notes: [] });
    expect(html).not.toContain('<script>x</script>');
    expect(html).toContain('src="http://127.0.0.1:1/a?b=1&amp;c=&quot;2&quot;"');
  });
});

describe('the preview servers', () => {
  let tmp: string;
  let host: PreviewHost | undefined;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'ms-preview-'));
  });
  afterEach(async () => {
    await host?.close();
    host = undefined;
    rmSync(tmp, { recursive: true, force: true });
  });

  it('both listen on 127.0.0.1; the host page embeds the composition server\'s runtime page, which loads for the host origin', async () => {
    const creativeDir = join(tmp, 'creatives', 'promo');
    mkdirSync(join(creativeDir, 'outputs', 'v2', 'compositions', FORMAT), { recursive: true });
    writeFileSync(join(creativeDir, 'outputs', 'v2', 'compositions', FORMAT, 'composition.json'), JSON.stringify(composition));
    host = await startPreviewHost({ distDir: RUNTIME_DIST_DIR });
    expect(host.address).toBe('127.0.0.1');
    expect(host.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(host.compositionOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(host.compositionOrigin).not.toBe(host.origin);

    const opened = await host.open({ creativeDir, versionDir: 'outputs/v2', format: FORMAT, composition, title: 'promo', notes: [] });
    expect(opened.url.startsWith(`${host.origin}/p/`)).toBe(true);
    const pageRes = await get(opened.url);
    expect(pageRes.status).toBe(200);
    const src = /<iframe[^>]* src="([^"]+)"/.exec(pageRes.body)?.[1]?.replaceAll('&amp;', '&');
    expect(src).toBeDefined();
    expect(new URL(src!).origin).toBe(host.compositionOrigin);
    expect(new URL(src!).searchParams.get('parentOrigin')).toBe(host.origin);
    expect(String(pageRes.headers['content-security-policy'])).toContain(`frame-src ${host.compositionOrigin}`);

    const runtime = await get(src!, { 'sec-fetch-dest': 'iframe' });
    expect(runtime.status).toBe(200);
    expect(String(runtime.headers['content-security-policy'])).toContain(`frame-ancestors ${host.origin}`);

    // Anything else is 404; another Host header is refused.
    expect((await get(`${host.origin}/p/unknown`)).status).toBe(404);
    expect((await get(opened.url, { host: 'evil.test' })).status).toBe(421);
  });
});
