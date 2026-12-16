/**
 * The server administration (`/admin`, on the settings shell), measured in real Chrome at 1024 × 700 and 1440 × 900,
 * light and dark, with a 60-character workspace and Claude account name: every section on the standalone page (its
 * top bar, the nav beside the section) and inside a workspace's page. Nothing goes sideways, no control is cut or
 * outside its card, the nav and the section sit side by side, the top bar keeps its mark, crumb and account menu.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import type { AdminSection } from '../src/routes.ts';
import { resetSessionForTests } from '../src/platform/session.ts';
import { browserLanguages } from './setup-locale.ts';
import { chromePath, chromeRequired, LayoutRig } from './support/layoutPage.ts';

const WS1 = '11111111-2222-4333-8444-555555555555';
const WORKSPACE = 'Agenzia creativa Lombardia Nord · campagne video 2027 extra!';
const ACCOUNT = 'Abbonamento Claude Max del team motion · fatturazione Milano';
const LONG_ERROR = 'SignatureDoesNotMatch: The request signature we calculated does not match the signature you provided. Check your key and signing method.';
const me = {
  user: { id: 'u1', email: 'margherita.bianchi-santangelo@agenzia-creativa-lombardia.example', name: 'Margherita Bianchi Santangelo', isAdmin: true, disabled: false, totpEnabled: true },
  workspaces: [{ id: WS1, name: WORKSPACE, role: 'server-admin', createdAt: 1, createdBy: 'u1' }],
  mustEnrollTotp: false,
  totpPending: false,
};
const users = [
  me.user,
  { id: 'u2', email: 'giovanni.rossi@example.test', name: 'Giovanni Rossi', isAdmin: false, disabled: true, totpEnabled: false },
];
const accounts = [
  { id: 'a1', label: ACCOUNT, kind: 'oauth-token', status: 'limited', limitedUntil: Date.UTC(2026, 11, 16, 15, 30), lastError: null, lastUsedAt: null, running: 3, workspaceIds: [WS1] },
  { id: 'a2', label: 'Chiave API di riserva', kind: 'api-key', status: 'error', limitedUntil: null, lastError: 'invalid x-api-key: the key was revoked on the console', lastUsedAt: null, running: 0, workspaceIds: [] },
];
const routes: Record<string, unknown> = {
  '/api/auth/me': me,
  '/api/admin/users': users,
  '/api/admin/workspaces': [{ id: WS1, name: WORKSPACE, createdAt: 1, createdBy: 'u1' }, { id: 'w2', name: 'Globex', createdAt: 2, createdBy: 'u1' }],
  '/api/admin/claude-accounts': accounts,
  '/api/admin/trash': [{ id: 'r1', workspaceId: WS1, workspaceName: WORKSPACE, slug: 'campagna', name: 'Campagna video autunno 2027 · versione lunga per tutti i canali', deletedBy: 'Margherita Bianchi Santangelo', deletedAt: Date.UTC(2026, 11, 10), expiresAt: Date.UTC(2027, 0, 9), sizeBytes: 1_288_490_188 }],
  [`/api/w/${WS1}/claude-accounts`]: [{ id: 'a1', label: ACCOUNT, status: 'limited', limitedUntil: Date.UTC(2026, 11, 16, 15, 30) }],
  '/api/admin/settings': { requireTotp: true, auditRetentionDays: 36500 },
  '/api/admin/queue-limits': { server: { agent: 16, render: 12 }, workspaceDefault: { agent: 4, render: 2 } },
  '/api/admin/agents': { claudeVersion: '2.1.301 (Claude Code)', isolation: { available: false, reason: 'bubblewrap and socat are missing: install them with your package manager (apt install bubblewrap socat)' } },
  '/api/admin/storage': {
    configured: true, endpoint: 'https://s3.eu-south-1.storage.example-cloud-provider.test', bucket: 'motion-studio-produzione-agenzia-lombardia-nord-backup', held: false,
    units: 40, synced: 31, pending: 6, failing: 3, oldestUnsyncedAt: Date.UTC(2026, 11, 15, 8, 0), lastSyncAt: Date.UTC(2026, 11, 15, 9, 30), lastError: LONG_ERROR,
    lastBackup: { at: Date.UTC(2026, 11, 15, 3, 0), size: 1_288_490_188 }, backupError: LONG_ERROR,
    failingUnits: [
      { unit: `workspaces/${WS1}/projects/campagna-video-autunno-2027-versione-lunga`, code: 'diverged', message: LONG_ERROR },
      { unit: 'database', code: 'upload-failed', message: LONG_ERROR },
    ],
  },
  '/api/admin/whisper': {
    program: { path: '/opt/homebrew/Cellar/whisper-cpp/1.7.6/libexec/bin/whisper-cli', version: '1.7.6' },
    models: [{ id: 'small', sizeBytes: 487_601_967, installed: true }, { id: 'large-v3-turbo', sizeBytes: 1_624_555_275, installed: false }],
    install: { model: 'large-v3-turbo', state: 'running', bytes: 406_138_818, total: 1_624_555_275 },
  },
};
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
class FakeWebSocket { onmessage: unknown; onclose: unknown; onerror: unknown; close() {} }

/** What shows that a section has all its data. */
const ready: Record<AdminSection, () => Promise<unknown>> = {
  users: () => screen.findByText('Giovanni Rossi'),
  workspaces: () => screen.findByText('Globex'),
  claude: () => screen.findByText(new RegExp(`${WORKSPACE.slice(0, 20)}`, 'u'), { selector: '.ms-admin-sub span' }),
  queue: () => screen.findAllByText('16'),
  security: () => screen.findByDisplayValue('36500'),
  trash: () => screen.findByText(/Campagna video autunno 2027/),
  server: async () => { await screen.findByRole('progressbar'); await screen.findByText(/bubblewrap and socat/); await screen.findByText(/database/); },
};

/** The standalone page (`/admin#/<section>`, its top bar and the settings shell), as the app renders it. */
async function markup(section: AdminSection): Promise<string> {
  // Italian (the longer texts); the setup's per-test language is not set yet in beforeAll.
  browserLanguages(['it-IT']);
  resetSessionForTests();
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input).split('?')[0]!;
    return url in routes ? reply(200, routes[url]) : reply(404, { error: 'not found' });
  }));
  history.replaceState(null, '', `/admin#/${section}`);
  const { container, unmount } = render(<App />);
  await ready[section]();
  const html = container.innerHTML;
  unmount();
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
  return html;
}

const MEASURE = `(() => {
  const view = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  const nav = document.querySelector('.ms-set-nav');
  const main = document.querySelector('.ms-set-main');
  const n = nav.getBoundingClientRect();
  const m = main.getBoundingClientRect();
  const controls = 'button, .ms-input, .ms-select, .ms-toggle, .ms-stepper, .ms-progress, .ms-pill';
  const cards = [...main.querySelectorAll('.ms-set-card')];
  const out = [
    ...cards.flatMap((c) => outside(c, controls, c.getBoundingClientRect())),
    // The section scrolls vertically: against it, only sideways.
    ...outside(main, controls, { left: m.left, right: m.right, top: -1e9, bottom: 1e9 }),
    ...outside(nav, '.ms-navitem', { left: n.left, right: n.right, top: -1e9, bottom: 1e9 }),
  ];
  const bar = document.querySelector('.ms-topbar');
  const b = bar ? bar.getBoundingClientRect() : null;
  return {
    sideBySide: n.right <= m.left + 0.5 && n.top < m.bottom && m.top < n.bottom && n.width > 100 && m.width > 300,
    cut: [...cutIn(main, 'button, .ms-pill, .ms-select, h1'), ...cutIn(nav, '.ms-navitem')],
    out,
    sideways: main.scrollWidth > main.clientWidth + 1 || nav.scrollWidth > nav.clientWidth + 1,
    scroll: document.documentElement.scrollWidth,
    inner: innerWidth,
    bar: b ? {
      inView: within(b, view),
      fits: bar.scrollWidth <= bar.clientWidth + 1,
      parts: [...bar.querySelectorAll('.ms-logo-link, .ms-topbar-title, .ms-avatar')].filter((el) => !within(el.getBoundingClientRect(), b)).map((el) => el.className),
      count: bar.querySelectorAll('.ms-topbar-title, .ms-avatar').length,
      above: b.bottom <= Math.min(n.top, m.top) + 0.5,
    } : null,
  };
})()`;
interface M {
  sideBySide: boolean; cut: string[]; out: string[]; sideways: boolean; scroll: number; inner: number;
  bar: { inView: boolean; fits: boolean; parts: string[]; count: number; above: boolean } | null;
}

const SECTIONS: AdminSection[] = ['users', 'workspaces', 'claude', 'queue', 'security', 'server'];
const SIZES = [[1024, 700], [1440, 900]] as const;

const run = chromePath ? describe : describe.skip;
if (!chromePath && chromeRequired) it('Chrome is required (MS_REQUIRE_CHROME=1)', () => { throw new Error('missing Chrome (set CHROME_PATH)'); });

run('Server administration: real Chrome layout', () => {
  const rig = new LayoutRig();
  const pages = new Map<AdminSection, string>();
  beforeAll(async () => {
    await rig.start();
    for (const s of SECTIONS) pages.set(s, await markup(s));
  }, 120_000);
  afterAll(() => rig.stop(), 60_000);
  /** The settings shell alone (the section inside a workspace's page), without the standalone top bar. */
  const inWorkspace = (html: string) => {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const shell = doc.querySelector('.ms-settings')!.outerHTML;
    return `<div class="ms-app ms-bare"><div class="ms-main" id="main"><div class="ms-stage"><div class="ms-page">${shell}</div></div></div></div>`;
  };
  const standalone = (html: string) => `<div id="root" style="height:100%">${html}</div>`;

  const check = (r: M) => {
    expect(r.sideBySide).toBe(true);
    expect(r.cut).toEqual([]);
    expect(r.out).toEqual([]);
    expect(r.sideways).toBe(false);
    expect(r.scroll).toBeLessThanOrEqual(r.inner);
  };

  for (const section of SECTIONS) {
    for (const theme of ['light', 'dark'] as const) {
      for (const [width, height] of SIZES) {
        it(`${section}, ${theme} ${width}: standalone page with its top bar; nothing cut, outside or sideways`, async () => {
          const r = await rig.measure<M>(standalone(pages.get(section)!), MEASURE, { name: `admin-${section}`, width, height, theme }, `admin-${section}`);
          check(r);
          expect(r.bar).not.toBeNull();
          expect(r.bar!.inView).toBe(true);
          expect(r.bar!.fits).toBe(true);
          expect(r.bar!.parts).toEqual([]);
          expect(r.bar!.count).toBe(2);
          expect(r.bar!.above).toBe(true);
        }, 120_000);
        it(`${section}, ${theme} ${width}: inside a workspace's page; nothing cut, outside or sideways`, async () => {
          const r = await rig.measure<M>(inWorkspace(pages.get(section)!), MEASURE, { name: `admin-ws-${section}`, width, height, theme }, `admin-ws-${section}`);
          check(r);
        }, 120_000);
      }
    }
  }
});
