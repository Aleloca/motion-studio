import { isSupportedLocale, type LocaleTag } from '@motion-studio/shared';

export type ProjectTab = 'creatives' | 'brand' | 'assets' | 'references' | 'settings';
const TABS: ProjectTab[] = ['brand', 'assets', 'references', 'settings'];
export type SettingsSection = 'general' | 'system' | 'paid' | 'transcription' | 'usage' | 'notifications' | 'updates';
export const SETTINGS_SECTIONS: readonly SettingsSection[] = ['general', 'system', 'paid', 'transcription', 'usage', 'notifications', 'updates'];

/** The server administration's sections, one per address (`#/admin/<section>`; standalone `#/<section>`). */
export type AdminSection = 'users' | 'workspaces' | 'claude' | 'queue' | 'security' | 'server' | 'trash';
export const ADMIN_SECTIONS: readonly AdminSection[] = ['users', 'workspaces', 'claude', 'queue', 'security', 'server', 'trash'];

/** The standalone administration's (`/admin`) screen for a hash: a section, the audit log or the account. Unknown values open the users. */
export function adminSectionOfStandaloneHash(hash: string): AdminSection | 'audit' | 'account' {
  const m = /^#\/([a-z]+)$/.exec(hash);
  const s = m?.[1];
  if (s === 'audit' || s === 'account') return s;
  return ADMIN_SECTIONS.find((x) => x === s) ?? 'users';
}

export type Route =
  /** The "server not ready" notice (App shows it on every route while the server is not ready; otherwise the projects). */
  | { name: 'welcome' }
  | { name: 'projects' }
  /** Platform screens (server phase 1): the account, the workspace's members and audit log, the server administration. */
  | { name: 'account' }
  | { name: 'members' }
  | { name: 'audit' }
  /** Server phase 2: the workspace's budget and codebases. */
  | { name: 'budget' }
  | { name: 'codebases' }
  | { name: 'platforms' }
  | { name: 'admin'; section: AdminSection }
  | { name: 'admin-audit' }
  /** Phase 7: the consent screen a local Claude Code opens (`#/connect?redirect_uri=…`); `query` is what follows the `?`. */
  | { name: 'connect'; query: string }
  | { name: 'settings'; section: SettingsSection }
  | { name: 'project'; slug: string; tab: ProjectTab }
  | { name: 'new-creative'; slug: string }
  | { name: 'creative'; slug: string; creative: string }
  | { name: 'format'; slug: string; creative: string; format: string }
  /** The subtitle editor (phase 2): a creative's subtitle sets; `lang` picks the set. */
  | { name: 'subtitles'; slug: string; creative: string; lang?: LocaleTag };

const SLUG = '[a-z0-9][a-z0-9-]*';
/** A creative segment: a slug, or a variant sister's `<slug>~b`…`~z`, `~aa`… (Phase 15, decision 978; `~` is reserved for sisters). */
const CSLUG = `${SLUG}(?:~(?:[b-z]|[a-z]{2,3}))?`;
/** A format segment: a preset id or an instance id (`x@2`; `%40` is the same `@`). */
const FORMAT_SEG = '[a-z0-9][a-z0-9-]{0,62}(?:(?:@|%40)(?:[2-9]|1[0-9]|20))?';
/** The old project "Agent console" tab: its technical events now live in the conversation's Activity details. */
const LEGACY_CONSOLE = new RegExp(`^#/p/(${SLUG})/console$`);

/** The old address of a format's editor: the format page is the editor now (one screen, decision 916). */
const LEGACY_EDIT = new RegExp(`^(#/p/${SLUG}/c/${CSLUG}/f/${FORMAT_SEG})/edit$`);

/**
 * An old link that now lives elsewhere: the hash to show instead (the console opens the project's creatives, a format's
 * editor opens its format).
 */
export function redirectOf(hash: string): string | null {
  const m = hash.match(LEGACY_CONSOLE);
  if (m) return `#/p/${m[1]}`;
  const e = hash.match(LEGACY_EDIT);
  return e ? e[1]! : null;
}

export function parseRoute(hash: string): Route {
  const connect = /^#\/connect(?:\?(.*))?$/.exec(hash);
  if (connect) return { name: 'connect', query: connect[1] ?? '' };
  if (hash === '#/account') return { name: 'account' };
  if (hash === '#/settings/members') return { name: 'members' };
  if (hash === '#/settings/audit') return { name: 'audit' };
  if (hash === '#/settings/budget') return { name: 'budget' };
  if (hash === '#/settings/codebases') return { name: 'codebases' };
  if (hash === '#/settings/platforms') return { name: 'platforms' };
  if (hash === '#/admin/audit') return { name: 'admin-audit' };
  const admin = /^#\/admin(?:\/([a-z]+))?$/.exec(hash);
  if (admin) return { name: 'admin', section: ADMIN_SECTIONS.find((x) => x === admin[1]) ?? 'users' };
  if (hash === '#/settings') return { name: 'settings', section: 'general' };
  let m = hash.match(/^#\/settings\/([a-z]+)$/);
  if (m) {
    const section = m[1] as SettingsSection;
    return SETTINGS_SECTIONS.includes(section) ? { name: 'settings', section } : { name: 'projects' };
  }
  if (hash === '#/welcome') return { name: 'welcome' };
  // The old editor address (redirected by `redirectOf`) is the format page too.
  m = hash.match(new RegExp(`^#/p/(${SLUG})/c/(${CSLUG})/f/(${FORMAT_SEG})(?:/edit)?$`));
  if (m) return { name: 'format', slug: m[1]!, creative: m[2]!, format: formatOfSeg(m[3]!) };
  m = hash.match(new RegExp(`^#/p/(${SLUG})/c/(${CSLUG})/subtitles(?:/([A-Za-z-]+))?$`));
  if (m) {
    // A language the app does not support opens the creative, like an unknown settings section opens the projects.
    if (m[3] === undefined) return { name: 'subtitles', slug: m[1]!, creative: m[2]! };
    return isSupportedLocale(m[3]) ? { name: 'subtitles', slug: m[1]!, creative: m[2]!, lang: m[3] } : { name: 'creative', slug: m[1]!, creative: m[2]! };
  }
  m = hash.match(new RegExp(`^#/p/(${SLUG})/c/(${CSLUG})$`));
  if (m) return { name: 'creative', slug: m[1]!, creative: m[2]! };
  m = hash.match(new RegExp(`^#/p/(${SLUG})/new$`));
  if (m) return { name: 'new-creative', slug: m[1]! };
  m = hash.match(LEGACY_CONSOLE);
  if (m) return { name: 'project', slug: m[1]!, tab: 'creatives' };
  m = hash.match(new RegExp(`^#/p/(${SLUG})(?:/([a-z]+))?$`));
  if (m) {
    const tab = (m[2] ?? 'creatives') as ProjectTab;
    if (tab === 'creatives' || TABS.includes(tab)) return { name: 'project', slug: m[1]!, tab };
  }
  return { name: 'projects' };
}

function formatOfSeg(seg: string): string {
  try { return decodeURIComponent(seg); } catch { return seg; }
}

export const href = {
  welcome: () => '#/welcome',
  projects: () => '#/',
  account: () => '#/account',
  members: () => '#/settings/members',
  audit: () => '#/settings/audit',
  budget: () => '#/settings/budget',
  codebases: () => '#/settings/codebases',
  platforms: () => '#/settings/platforms',
  admin: () => '#/admin',
  adminAudit: () => '#/admin/audit',
  settings: (section: SettingsSection = 'general') => `#/settings/${section}`,
  project: (slug: string, tab: ProjectTab = 'creatives') => (tab === 'creatives' ? `#/p/${slug}` : `#/p/${slug}/${tab}`),
  newCreative: (slug: string) => `#/p/${slug}/new`,
  creative: (slug: string, c: string) => `#/p/${slug}/c/${c}`,
  /** A format's page: the direct editor (one screen with the chat, versions, render and export; decision 916). */
  format: (slug: string, c: string, format: string) => `#/p/${slug}/c/${c}/f/${format}`,
  subtitles: (slug: string, c: string, lang?: LocaleTag) => `#/p/${slug}/c/${c}/subtitles${lang ? `/${lang}` : ''}`,
};

/** Route depth: drives the direction of the page transition (T1): deeper slides in from the right. */
export function depthOf(r: Route): number {
  switch (r.name) {
    case 'welcome': case 'connect': return 0;
    case 'projects': return 1;
    case 'settings': case 'project': case 'account': case 'members': case 'audit': case 'budget': case 'codebases': case 'platforms': case 'admin': case 'admin-audit': return 2;
    case 'new-creative': case 'creative': return 3;
    case 'format': case 'subtitles': return 4;
  }
}

/** Page identity for the page host: tabs of a project and sections of the settings stay on the same page. */
export function routeKey(r: Route): string {
  switch (r.name) {
    case 'welcome': case 'connect': case 'projects': case 'settings': case 'account': case 'members': case 'audit': case 'budget': case 'codebases': case 'platforms': case 'admin': case 'admin-audit': return r.name;
    case 'project': return `project:${r.slug}`;
    case 'new-creative': return `new:${r.slug}`;
    case 'creative': return `creative:${r.slug}/${r.creative}`;
    case 'format': return `format:${r.slug}/${r.creative}/${r.format}`;
    case 'subtitles': return `subtitles:${r.slug}/${r.creative}`;
  }
}

/** The project a route belongs to, if any. */
export function projectOf(r: Route): string | null {
  return r.name === 'project' || r.name === 'new-creative' || r.name === 'creative' || r.name === 'format' || r.name === 'subtitles' ? r.slug : null;
}
