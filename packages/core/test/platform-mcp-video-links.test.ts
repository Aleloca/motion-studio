// @vitest-environment node
/**
 * Video analysis through the remote MCP, Task 1: the signed page of a video's analysis, `<origin>/v/<token>`, and its files
 * (`/video`, `/analysis.md`, `/transcript.txt|srt|vtt`). No login and no cookie: the link is the capability, for 24 hours,
 * bound to one video's content.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { messages, VIDEO_ANALYSIS_FORMAT, type SidecarHeader, type TranscriptSegment } from '@motion-studio/shared';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { renderHeader, renderSidecar, sidecarPathOf } from '../src/analysis/sidecar.ts';
import { Git } from '../src/git.ts';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { totpCode } from '../src/platform/crypto.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { videoLinks } from '../src/platform/mcp/video-links.ts';
import { WorkspaceHost } from '../src/platform/workspace-host.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PW = 'correct horse battery';
const HOUR = 3_600_000;
const VIDEO = Buffer.from('fake mp4 bytes '.repeat(100));
const FILE = 'assets/clips/Spot d\'estate.mp4';
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

let dir: string;
let app: FastifyInstance;
let p: PlatformDb;
let ws: string;
let origin: string;
let clock: number;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ms-mcp-video-'));
  clock = Date.now();
  const key = randomBytes(32);
  p = openPlatformDb(dir);
  const acc = new Accounts(p, key, () => clock);
  const wss = new Workspaces(p, dir);
  const host = new WorkspaceHost({
    dataDir: dir, store: p, secretKey: key, now: () => clock,
    baseDeps: {
      git: new Git(), runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }), doctor: async () => [],
      sandbox: async () => ({ available: true, reason: 'test' }), chromeInstaller: null, uiOrigins: () => [],
    },
  });
  app = await buildPlatformApp({ dataDir: dir, secretKey: key, insecureCookies: true, workspaceHost: host, logError: () => {}, now: () => clock });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  origin = `http://127.0.0.1:${address.port}`;

  const { token } = acc.createInvite({ email: 'mia@x.test', isAdmin: false, createdBy: null });
  const { user } = await acc.acceptInvite(token, { name: 'Mia', password: PW });
  const { secret } = acc.beginTotp(user.id);
  acc.confirmTotp(user.id, totpCode(secret, Math.floor(clock / 30_000)));
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'mia@x.test', password: PW } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  await app.inject({ method: 'POST', url: '/api/auth/totp', headers: { cookie }, payload: { code: totpCode(secret, Math.floor(clock / 30_000) + 1) } });
  ws = wss.create('A', user.id).id;
  wss.setMember(ws, user.id, 'member', { isServerAdmin: true });
  const made = await app.inject({ method: 'POST', url: `/api/w/${ws}/projects`, headers: { cookie }, payload: { name: 'Acme' } });
  expect(made.statusCode, made.body).toBeLessThan(300);
});
afterEach(async () => {
  await app?.close();
  try { p.close(); } catch { /* the app closed it */ }
  rmSync(dir, { recursive: true, force: true });
});

const put = (rel: string, data: Buffer | string) => {
  const path = join(dir, 'workspaces', ws, 'projects', 'acme', rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
};
const header = (o: Partial<SidecarHeader> = {}): SidecarHeader => ({
  format: VIDEO_ANALYSIS_FORMAT, asset: FILE, sha256: sha(VIDEO), bytes: VIDEO.length, durationSec: 30, width: 1920, height: 1080, fps: 30,
  hasAudio: true, transcript: 'whisper-small', language: 'it', generator: 'test', createdAt: '2026-12-17T10:00:00.000Z', edited: false, ...o,
});
const SPEECH: TranscriptSegment[] = [{ from: 0, to: 2.5, text: 'Ciao a tutti' }, { from: 12.4, to: 14, text: 'Ecco il prodotto' }];

/** The video and its analysis on disk, as the app's job leaves them; the links to them. */
function analysed(o: { transcript?: TranscriptSegment[]; onScreenText?: string[]; file?: string; summary?: string; header?: Partial<SidecarHeader> } = {}) {
  const file = o.file ?? FILE;
  const transcript = o.transcript ?? SPEECH;
  put(file, VIDEO);
  put(sidecarPathOf(file), renderSidecar(header({ asset: file, ...o.header }), {
    summary: o.summary ?? 'A summer spot.',
    timeline: [{ from: 0, to: 12, onScreen: 'A beach', onScreenText: o.onScreenText ?? ['Estate'], frame: 'f-00001000.jpg', speech: transcript }],
    usableMoments: [{ from: 3, to: 5, why: 'clean shot' }], look: null, transcript, tags: ['beach'],
  }));
  return linksTo(file, transcript.length > 0);
}
const linksTo = (file = FILE, hasTranscript = true) => videoLinks(origin, { ws, project: 'acme', file, sha256: sha(VIDEO) }, clock, hasTranscript);
/** One of our own texts, in whichever language the process speaks. */
const said = (pick: (m: ReturnType<typeof messages>) => string) => [messages('en'), messages('it')].map((m) => pick(m).replace(/'/g, '&#39;'));
async function expectEnded(url: string, status = 410) {
  const r = await fetch(url);
  expect(r.status, url).toBe(status);
  expect(r.headers.get('content-type')).toMatch(/^text\/html/);
  expect(r.headers.get('cache-control')).toBe('no-store');
  const html = await r.text();
  expect(said((m) => m.platform.videoLink.ended).some((s) => html.includes(s))).toBe(true);
  expect(html).not.toContain('<video');
}
const allOf = (l: ReturnType<typeof videoLinks>) => [l.page, `${l.page}/player`, l.video, l.analysis, ...Object.values(l.transcript ?? {})];

describe('video links', { timeout: 60_000 }, () => {
  it('the links: one token, 24 hours, no transcript files without a transcript', () => {
    const l = linksTo();
    expect(l.page).toMatch(new RegExp(`^${origin}/v/[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]{43}$`));
    expect(l.video).toBe(`${l.page}/video`);
    expect(l.analysis).toBe(`${l.page}/analysis.md`);
    expect(l.transcript).toEqual({ txt: `${l.page}/transcript.txt`, srt: `${l.page}/transcript.srt`, vtt: `${l.page}/transcript.vtt` });
    expect(Date.parse(l.expiresAt)).toBe(clock + 24 * HOUR);
    expect(linksTo(FILE, false).transcript).toBeNull();
  });

  it('the page shows the analysis and the player, with no cookie and the headers of /p', async () => {
    const l = analysed();
    const r = await fetch(l.page);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/^text\/html/);
    expect(r.headers.get('set-cookie')).toBeNull();
    expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    const csp = String(r.headers.get('content-security-policy'));
    for (const d of ["default-src 'none'", "media-src 'self'", "frame-ancestors 'none'", "form-action 'none'", "base-uri 'none'"]) expect(csp).toContain(d);
    const html = await r.text();
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1]!;
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html).toContain(`<script nonce="${nonce}">`);
    const path = new URL(l.page).pathname;
    for (const f of ['player', 'video', 'analysis.md', 'transcript.txt', 'transcript.srt', 'transcript.vtt']) expect(html).toContain(`"${path}/${f}"`);
    for (const s of ['Spot d&#39;estate.mp4', 'A summer spot.', 'A beach', 'Estate', 'clean shot', 'Ecco il prodotto', 'data-t="12.4"']) expect(html).toContain(s);
    // Nothing of the server: no frame, no cache folder, no project path.
    for (const s of ['.studio', 'f-00001000', 'assets/', dir, sha(VIDEO)]) expect(html).not.toContain(s);
    // In the order a person reads it.
    const at = ['<video', 'A summer spot.', 'A beach', '>Ciao a tutti', 'transcript.srt'].map((s) => html.indexOf(s));
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  it("speaks the browser's language, the analysis as it was written", async () => {
    const l = analysed();
    for (const [accept, lang] of [['it-IT,it;q=0.9,en;q=0.8', 'it'], ['fr,en-US;q=0.8,it;q=0.5', 'en']] as const) {
      const html = await (await fetch(l.page, { headers: { 'accept-language': accept } })).text();
      expect(html).toContain(`<html lang="${lang}">`);
      expect(html).toContain(`<h2>${messages(lang).videoAnalysis.timeline}</h2>`);
      expect(html).toContain('A summer spot.');
      const bad = await (await fetch(`${origin}/v/x`, { headers: { 'accept-language': accept } })).text();
      expect(bad).toContain(messages(lang).platform.videoLink.invalid.replace(/'/g, '&#39;'));
    }
  });

  it('the video honours Range (206)', async () => {
    const l = analysed();
    const whole = await fetch(l.video);
    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-type')).toBe('video/mp4');
    expect(whole.headers.get('referrer-policy')).toBe('no-referrer');
    expect(whole.headers.get('cache-control')).toBe('no-store');
    expect(whole.headers.get('x-content-type-options')).toBe('nosniff');
    expect(whole.headers.get('set-cookie')).toBeNull();
    expect(Buffer.from(await whole.arrayBuffer())).toEqual(VIDEO);
    const part = await fetch(l.video, { headers: { range: 'bytes=5-9' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 5-9/${VIDEO.length}`);
    expect(Buffer.from(await part.arrayBuffer())).toEqual(VIDEO.subarray(5, 10));
    // `/video` is the file to save, under its own name; the page's player reads the same bytes to show them.
    expect(whole.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''Spot%20d%27estate.mp4");
    const shown = await fetch(`${l.page}/player`, { headers: { range: 'bytes=5-9' } });
    expect(shown.status).toBe(206);
    expect(shown.headers.get('content-disposition')).toBeNull();
    expect(shown.headers.get('cache-control')).toBe('no-store');
    expect(Buffer.from(await shown.arrayBuffer())).toEqual(VIDEO.subarray(5, 10));
  });

  it("downloads carry attachment names from the video's name", async () => {
    const l = analysed();
    const want: Array<[string, string, RegExp, string]> = [
      [l.analysis, 'md', /^text\/markdown; charset=utf-8/, '## Summary\nA summer spot.'],
      [l.transcript!.txt, 'txt', /^text\/plain; charset=utf-8/, 'Ciao a tutti\nEcco il prodotto\n'],
      [l.transcript!.srt, 'srt', /charset=utf-8/, '1\n00:00:00,000 --> 00:00:02,500\nCiao a tutti\n\n2\n00:00:12,400 --> 00:00:14,000\n'],
      [l.transcript!.vtt, 'vtt', /^text\/vtt; charset=utf-8/, 'WEBVTT\n\n00:00:00.000 --> 00:00:02.500\n'],
    ];
    for (const [url, ext, type, start] of want) {
      const r = await fetch(url);
      expect(r.status, ext).toBe(200);
      expect(r.headers.get('content-type')).toMatch(type);
      expect(r.headers.get('content-disposition')).toBe(`attachment; filename*=UTF-8''Spot%20d%27estate.${ext}`);
      expect(r.headers.get('cache-control')).toContain('no-store');
      expect(r.headers.get('referrer-policy')).toBe('no-referrer');
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      const body = await r.text();
      expect(body.startsWith(start), body).toBe(true);
      expect(body).not.toContain('.studio');
    }
  });

  it('a tampered token is 403, an expired one 410 with the ended page', async () => {
    const l = analysed();
    const [payload, sig] = new URL(l.page).pathname.slice('/v/'.length).split('.') as [string, string];
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
    expect(claims).toEqual({ ws, project: 'acme', file: FILE, sha256: sha(VIDEO), exp: clock + 24 * HOUR });
    const forged = (o: object) => Buffer.from(JSON.stringify({ ...claims, ...o })).toString('base64url');
    const bad = [
      `${payload}.${sig.startsWith('A') ? 'B' : 'A'}${sig.slice(1)}`,
      // Base64url's last character has spare bits: only the one spelling is taken.
      ...[...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'].filter((c) => c !== sig.at(-1)).slice(0, 8).map((c) => `${payload}.${sig.slice(0, -1)}${c}`),
      `${forged({ exp: clock + 999 * HOUR })}.${sig}`, `${forged({ file: 'assets/other.mp4' })}.${sig}`, `${payload}=.${sig}`,
      payload, `${payload}.`, 'x', '', `${payload}.${sig}.x`, '%E0%A4%A',
    ];
    for (const tok of bad) for (const f of ['', '/video', '/transcript.srt']) {
      const r = await app.inject({ method: 'GET', url: `/v/${tok}${f}` });
      expect([400, 403], `${tok}${f}`).toContain(r.statusCode);
      if (tok !== '%E0%A4%A') expect(r.statusCode, `${tok}${f}`).toBe(403);
      expect(r.body).not.toContain('<video');
    }
    expect((await fetch(`${l.page}/frames`)).status).toBe(404);
    expect((await fetch(`${l.page}/video/x`)).status).toBe(404);

    clock += 24 * HOUR - 1;
    expect((await fetch(l.page)).status).toBe(200);
    clock += 1;
    for (const url of allOf(l)) await expectEnded(url);
  });

  it('the look is on the page, with its names in the page language, and escaped; none: no section', async () => {
    const l = analysed();
    const heads = said((m) => m.videoAnalysis.look.title).map((h) => `<h2>${h}</h2>`);
    const none = await (await fetch(l.page)).text();
    expect(heads.some((h) => none.includes(h))).toBe(false);
    put(sidecarPathOf(FILE), renderSidecar(header(), {
      summary: 'x', timeline: [], usableMoments: [], transcript: SPEECH, tags: [],
      look: { colours: ['#FF0000', '#00ff00'], typography: 'Bold <b>sans</b>', framing: '', audio: '<img src=x onerror=alert(1)>' },
    }));
    const html = await (await fetch(l.page)).text();
    expect(heads.some((h) => html.includes(h))).toBe(true);
    expect(html).toContain('#ff0000, #00ff00');
    expect(html).toContain('Bold &lt;b&gt;sans&lt;/b&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img');
    expect(said((m) => m.videoAnalysis.look.framing).some((s) => html.includes(`${s}:`))).toBe(false);
  });

  it('a hostile transcript, summary and name are shown as text', async () => {
    const evil = '</script><script>alert(1)</script><img src=x onerror=alert(1)>';
    const file = 'assets/"><img onerror=x>.mp4';
    const l = analysed({ file, summary: evil, transcript: [{ from: 1, to: 2, text: evil }] });
    const r = await fetch(l.page);
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    expect(html).not.toContain('<img');
    expect(html.split('&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;')).toHaveLength(3);
  });

  it('a video replaced by another of the same name ends the link, analysed again or not', async () => {
    const l = analysed();
    expect((await fetch(l.video)).status).toBe(200);
    const other = Buffer.from('another video, same name '.repeat(50));
    put(FILE, other);
    for (const url of allOf(l)) await expectEnded(url);
    const ranged = await fetch(l.video, { headers: { range: 'bytes=0-9' } });
    expect(ranged.status).toBe(410);
    put(sidecarPathOf(FILE), renderSidecar(header({ sha256: sha(other), bytes: other.length }), { summary: 'New', timeline: [], usableMoments: [], look: null, transcript: SPEECH, tags: [] }));
    for (const url of allOf(l)) await expectEnded(url);
  });

  it('an asset deleted gives the ended page; so do an analysis deleted and a project that is gone', async () => {
    const l = analysed();
    const project = join(dir, 'workspaces', ws, 'projects', 'acme');
    rmSync(join(project, sidecarPathOf(FILE)));
    for (const url of allOf(l)) await expectEnded(url);
    analysed();
    expect((await fetch(l.page)).status).toBe(200);
    rmSync(join(project, FILE));
    for (const url of allOf(l)) await expectEnded(url);
    rmSync(project, { recursive: true });
    await expectEnded(l.page);
    await expectEnded(videoLinks(origin, { ws: '00000000-0000-4000-8000-000000000000', project: 'acme', file: FILE, sha256: sha(VIDEO) }, clock, true).page);
  });

  it('an analysis edited into free text shows as text and has no transcript downloads', async () => {
    const l = analysed();
    put(sidecarPathOf(FILE), `${renderHeader(header({ edited: true }))}\nMy own words <b>here</b>.\n  - Frame: .studio/cache/analysis/${sha(VIDEO)}/f-00001000.jpg\nSee .studio/cache/analysis/x.jpg too\n- Frame: the wide one\n`);
    const html = await (await fetch(l.page)).text();
    expect(html).toContain('My own words &lt;b&gt;here&lt;/b&gt;.');
    expect(html).toContain('- Frame: the wide one');
    expect(html).not.toContain('.studio');
    expect(html).not.toContain('/transcript.');
    expect(html).toContain('/analysis.md"');
    for (const url of Object.values(l.transcript!)) expect((await fetch(url)).status).toBe(404);
    const md = await (await fetch(l.analysis)).text();
    expect(md).toContain('My own words <b>here</b>.');
    expect(md).not.toContain('.studio');
  });

  it('a .studio web address in the speech or on screen is kept everywhere', async () => {
    const said = 'vai su acme.studio/promo adesso, o su acme.studio/cache/analysis/x';
    const l = analysed({ transcript: [{ from: 1, to: 2, text: said }], onScreenText: ['acme.studio/promo', 'Estate'] });
    const html = await (await fetch(l.page)).text();
    expect(html).toContain(`<p>${said}</p>`);
    expect(html).toContain('acme.studio/promo · Estate');
    expect(html).not.toContain('f-00001000');
    const md = await (await fetch(l.analysis)).text();
    expect(md).toContain(`] ${said}\n`);
    expect(md).toContain('  - On-screen text: "acme.studio/promo", "Estate"\n');
    expect(md).not.toContain('Frame:');
    for (const url of Object.values(l.transcript!)) expect(await (await fetch(url)).text()).toContain(said);
  });

  it("the server's cache path is taken out up to the quote that closes it, the words around it kept", async () => {
    const l = analysed({ summary: `The frame ".studio/cache/analysis/${sha(VIDEO)}/f-00001000.jpg", then the logo.` });
    const md = await (await fetch(l.analysis)).text();
    expect(md).toContain('The frame "", then the logo.');
    expect(md).not.toContain('.studio');
  });

  it('a video with no speech: the reason, and no transcript downloads', async () => {
    const l = analysed({ transcript: [], header: { transcript: 'none-no-speech' } });
    const html = await (await fetch(l.page)).text();
    expect(html).not.toContain('/transcript.');
    expect(said((m) => m.videoAnalysis.noTranscript.noSpeech).some((s) => html.includes(s))).toBe(true);
    expect((await fetch(`${l.page}/transcript.vtt`)).status).toBe(404);
  });

  it('a long file name still has a working link (tokens pass the router limit on parameters)', async () => {
    const l = analysed({ file: `assets/${'n'.repeat(120)}/${'m'.repeat(150)}.mp4` });
    expect((await fetch(l.page)).status).toBe(200);
    expect((await fetch(l.video)).status).toBe(200);
  });

  it('each download is audited via mcp, a later range is not one', async () => {
    const l = analysed();
    for (const url of [l.page, l.video, l.analysis, l.transcript!.txt, l.transcript!.srt, l.transcript!.vtt]) await (await fetch(url)).arrayBuffer();
    await (await fetch(l.video, { headers: { range: 'bytes=5-9' } })).arrayBuffer();
    await fetch(l.video, { method: 'HEAD' });
    const entries = new AuditLog(p).query({}).entries.filter((e) => e.action === 'analysis.downloaded');
    expect(entries.map((e) => (e.details as { download: string }).download).sort()).toEqual(['analysis.md', 'transcript.srt', 'transcript.txt', 'transcript.vtt', 'video']);
    for (const e of entries) {
      expect(e).toMatchObject({ workspaceId: ws, target: FILE, client: 'mcp', actorType: 'client', details: { project: 'acme', status: 200, via: 'mcp' } });
    }
    expect(JSON.stringify(entries)).not.toContain(new URL(l.page).pathname.slice(3));
  });

  it('opening the page is one `analysis.viewed` per link in 10 minutes; its player writes nothing', async () => {
    const l = analysed();
    const rows = () => new AuditLog(p).query({}).entries.filter((e) => e.action.startsWith('analysis.'));
    const open = async () => {
      await (await fetch(l.page)).arrayBuffer();
      for (const range of ['bytes=0-', 'bytes=0-1', 'bytes=0-']) await (await fetch(`${l.page}/player`, { headers: { range } })).arrayBuffer();
    };
    await fetch(l.page, { method: 'HEAD' });
    expect(rows()).toHaveLength(0);
    await open();
    await open();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ action: 'analysis.viewed', workspaceId: ws, target: FILE, client: 'mcp', actorType: 'client', details: { project: 'acme', via: 'mcp' } });
    expect(JSON.stringify(rows())).not.toContain(new URL(l.page).pathname.slice(3));
    clock += 10 * 60_000 - 1;
    await open();
    expect(rows()).toHaveLength(1);
    // Another link to the same video is another opening.
    await (await fetch(linksTo().page)).arrayBuffer();
    expect(rows()).toHaveLength(2);
    clock += 1;
    await open();
    expect(rows()).toHaveLength(3);
    await (await fetch(l.video)).arrayBuffer();
    expect(rows().filter((e) => e.action === 'analysis.downloaded')).toHaveLength(1);
  });
});
