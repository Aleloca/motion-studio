import type { ApprovalRequest, DoctorCheck, LanguageSetting, Locale, WorkspaceInfo, WorkspaceSettings } from '@motion-studio/shared';
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { api, ApiError } from './api.ts';
import { WorkspacePathContext } from './components/commandLog.ts';
import { detectedLocale, I18nProvider, useLocale, type LanguageState } from './i18n.tsx';
import { PageHost } from './motion/index.ts';
import { depthOf, href, parseRoute, projectOf, redirectOf, routeKey, type Route } from './routes.ts';
import { AppSettings } from './screens/AppSettings.tsx';
import { Assets } from './screens/Assets.tsx';
import { Brand } from './screens/Brand.tsx';
import { CreativeCanvas } from './screens/CreativeCanvas.tsx';
import { EditorScreen } from './screens/editor/EditorScreen.tsx';
import { leaveRefused } from './screens/editor/leaveGuard.ts';
import { useUnsavedDrafts } from './screens/editor/draftStore.ts';
import { NewCreative } from './screens/NewCreative.tsx';
import { Pairing } from './screens/Pairing.tsx';
import { ProjectCreatives } from './screens/ProjectCreatives.tsx';
import { Projects } from './screens/Projects.tsx';
import { ProjectSettings } from './screens/ProjectSettings.tsx';
import { References } from './screens/References.tsx';
import { SubtitlesScreen } from './screens/subtitles/SubtitlesScreen.tsx';
import { Welcome, type WelcomeProps } from './screens/Welcome.tsx';
import { useCatalog } from './shell/catalog.ts';
import { CommandPalette } from './shell/CommandPalette.tsx';
import { DragStrip } from './shell/DragStrip.tsx';
import { go, ShellContext, type ActivityTab, type Shell } from './shell/ShellContext.tsx';
import { isMac } from './platform.ts';
import { TopBar } from './shell/TopBars.tsx';
import { sharedElement } from './shell/sharedElement.ts';
import { useAttention, useDraftCloseGuard, useExportNotice, useReviewNotice, useReadyNotice, useRenderCloseGuard } from './shell/useAttention.ts';
import { installMenuZoom } from './shell/menuZoom.ts';
import { applyTheme } from './theme.ts';
import { Spinner, Toasts } from './ui/index.ts';
import { AnalysisQuestionHost } from './components/AnalysisQuestionHost.tsx';
import { AccountScreen } from './platform/AccountScreen.tsx';
import { ServerAdminScreen, ServerAuditScreen } from './platform/ServerAdminScreen.tsx';
import { BudgetScreen } from './platform/BudgetScreen.tsx';
import { CodebasesScreen } from './platform/CodebasesScreen.tsx';
import { MembersScreen, WorkspaceAuditScreen } from './platform/WorkspaceAdminScreen.tsx';
import { PlatformApp, ServerNotReady, Unreachable } from './platform/PlatformApp.tsx';
import { useSession } from './platform/session.ts';
import { LiveLocksProvider } from './platform/locks.tsx';
import { useMayActOnJob } from './platform/role.tsx';
import { usePairingNeeded } from './uiToken.ts';
import type { EventsState } from './eventsReducer.ts';
import { useServerEvents } from './useServerEvents.ts';
import { message } from './errors.ts';

/** The current hash; an old link is replaced in place (no history entry) by its new address. */
function currentHash(): string {
  const hash = location.hash || '#/';
  const to = redirectOf(hash);
  if (!to) return hash;
  history.replaceState(history.state, '', to);
  return to;
}

export function useHashRoute(): string {
  const [hash, setHash] = useState(currentHash);
  const shown = useRef(hash);
  shown.current = hash;
  useEffect(() => {
    const on = () => {
      const next = currentHash();
      // An open editor draft refuses the move (the editor then asks to save or discard): the address goes back to the editor's.
      if (next !== shown.current && leaveRefused(next)) {
        history.replaceState(history.state, '', shown.current);
        return;
      }
      setHash(next);
    };
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return hash;
}

/**
 * Single-user core or platform server (`/api/auth/me` tells): the single-user UI is the workspace app as it always was;
 * on the platform it sits behind sign-in and takes the workspace from the path.
 */
export function App() {
  const { loading, platform, unreachable, retry } = useSession();
  if (loading) return <div className="ms-boot"><Spinner size={18} /></div>;
  if (unreachable) return <Unreachable onRetry={retry} />;
  if (platform) return <PlatformApp workspace={(id) => <WorkspaceApp key={id} />} />;
  return <WorkspaceApp />;
}

/** Owns the UI language: the snapshot and `locale` events set it, the language selector applies a change at once. */
function WorkspaceApp() {
  const live = useServerEvents();
  const [chosen, setChosen] = useState<LanguageState | null>(null);
  // A server message supersedes a choice made here (both carry the same value unless another client changed it).
  useEffect(() => { if (live.language) setChosen(live.language); }, [live.language]);
  const language = chosen ?? live.language;
  const locale = language?.locale ?? detectedLocale();
  return (
    <I18nProvider locale={locale}>
      <AppBody live={live} language={language?.setting ?? 'system'} systemLocale={language?.systemLocale ?? detectedLocale()} onLanguage={setChosen} />
      {/* The one toast stack of the app (spec §4.3), above every screen including the setup. */}
      <Toasts />
    </I18nProvider>
  );
}

/** `seq` grows with every request to show a tab, so a request reaches an activity center that is already open. */
interface ActivityState { open: boolean; tab: ActivityTab | null; seq: number }
interface Props { live: EventsState; language: LanguageSetting; systemLocale: Locale; onLanguage(next: LanguageState): void }

function AppBody({ live, language, systemLocale, onLanguage }: Props) {
  const locale = useLocale();
  const [checks, setChecks] = useState<DoctorCheck[] | null>(null);
  const [ws, setWs] = useState<WorkspaceInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const hash = useHashRoute();
  // One route object per hash: the page hosts compare it by identity.
  const route = useMemo(() => parseRoute(hash), [hash]);
  const pairing = usePairingNeeded();
  // Behind the platform the server is set up by its admins, not from this page: no setup wizard, no language picker for members.
  const { platform, me } = useSession();
  const serverAdmin = Boolean(me?.user.isAdmin);

  // Attention signals (title, Dock badge, notification, toast) follow the pending approvals on every screen.
  const [activity, setActivity] = useState<ActivityState>({ open: false, tab: null, seq: 0 });
  // Server phase 4, Task 9 (spec §10): only the requests this person may answer call for attention (who started the agent,
  // or an admin); the others still show, read-only, where they belong.
  const mayAct = useMayActOnJob();
  const approvals = useMemo(() => Object.values(live.approvals).filter((a) => mayAct(live.jobs[a.jobId])), [live.approvals, live.jobs, mayAct]);
  // "Review": the creative's conversation shows the request in context; otherwise (or when already there) the
  // activity center opens on Needs you.
  const review = useCallback((a: ApprovalRequest) => {
    const target = a.creativeSlug ? href.creative(a.projectSlug, a.creativeSlug) : null;
    if (target && location.hash !== target) go(target);
    else setActivity((a) => ({ open: true, tab: 'needs', seq: a.seq + 1 }));
  }, []);
  useAttention(approvals.length, approvals, { onReview: review, snapshot: live.snapshots ?? 0 });
  // "When a creative is ready" (Settings → Notifications), while the app is in the background.
  useReadyNotice(live.jobs);
  // Decision 974: an export in the background tells when its files are in the folder (toast with Show in Finder, notification).
  useExportNotice(live.jobs);
  // Server phase 5: a client's decision on a review link (approved, changes asked) is announced on every screen.
  useReviewNotice(live.reviewSent);
  // Desktop: closing the window while a render runs asks first.
  useRenderCloseGuard(live.jobs);
  // Desktop: the View menu's zoom goes to the creative canvas when it is shown, else zooms the window (decision 1055).
  useEffect(() => installMenuZoom(), []);
  // ...and while an editor draft has edits not saved: the desktop asks too; a browser asks before a reload or a tab close.
  useDraftCloseGuard(useUnsavedDrafts());

  // A recheck keeps the previous checks on screen (no step jump in the setup) and flags `checking`; `checkRun` counts
  // the completed runs, so the setup reveals the rows again only after an actual recheck (not a language reload).
  const [checking, setChecking] = useState(false);
  const [checkRun, setCheckRun] = useState(0);
  const refresh = useCallback(() => {
    setChecking(true);
    const fail = (e: unknown) => setLoadError(message(e));
    readDoctor()
      .then((c) => { setChecks(c); setLoadError(null); setCheckRun((n) => n + 1); })
      .catch(fail)
      .finally(() => setChecking(false));
    // The stored theme is applied on load (the switch itself lives in Settings).
    api.getWorkspace().then((w) => { setWs(w); if (w.settings) applyTheme(w.settings.theme); }).catch(fail);
  }, []);
  useEffect(refresh, [refresh]);
  // The core writes the doctor texts in its current language: reload them after a switch (the first load is above).
  const doctorLocale = useRef(locale);
  useEffect(() => {
    if (doctorLocale.current === locale) return;
    doctorLocale.current = locale;
    let stale = false;
    // The previous checks stay on screen until the new ones arrive (no flash of the setup).
    readDoctor().then((c) => { if (!stale) setChecks(c); }).catch(() => { /* keep the previous checks */ });
    return () => { stale = true; };
  }, [locale]);
  // Paired again (a new link was pasted): reload what failed while the token was refused.
  const wasPairing = useRef(pairing);
  useEffect(() => {
    if (wasPairing.current && !pairing) refresh();
    wasPairing.current = pairing;
  }, [pairing, refresh]);

  // The setup shows when the workspace is missing or a required check fails (and on Replay setup). Once it opened
  // for a missing setup it stays until the user finishes it: saving the workspace at step 2 must not skip step 3.
  const loaded = checks !== null && ws !== null;
  const blocking = checks?.some((c) => c.required && !c.ok) ?? true;
  const needsSetup = !ws || !ws.settings || blocking;
  const [setupOpen, setSetupOpen] = useState(false);
  useEffect(() => { if (!platform && loaded && needsSetup) setSetupOpen(true); }, [platform, loaded, needsSetup]);
  const finishSetup = useCallback((hash: string) => {
    setSetupOpen(false);
    if (location.hash !== hash) go(hash);
  }, []);

  // While the setup is required, every route shows it: it lives in the shell's page host (depth 0), so leaving it
  // slides with T1 and the shell state survives.
  const gate = setupOpen || (loaded && needsSetup) || Boolean(loadError);
  // Platform: the gate is the "server not ready" notice (on the welcome route), and the welcome route itself is the projects.
  const shown = useMemo<Route>(() => {
    if (platform) return gate ? SETUP_ROUTE : route.name === 'welcome' ? PROJECTS_ROUTE : route;
    return gate && route.name !== 'welcome' ? SETUP_ROUTE : route;
  }, [platform, gate, route]);
  const onWorkspace = useCallback((next: { path: string; settings: WorkspaceSettings }) => {
    applyTheme(next.settings.theme);
    setWs({ path: next.path, settings: next.settings, error: null });
    // The `workspace-path` check depends on the chosen folder: reload the doctor so a path with `[ ] * ?` is flagged at once.
    readDoctor().then(setChecks).catch(() => { /* keep the previous checks */ });
  }, []);
  const setup: SetupProps = {
    checks, checking, checksRun: checkRun, loadError, workspace: ws, canLeave: loaded && !needsSetup,
    language, systemLocale, ...(platform && !serverAdmin ? {} : { onLanguage }), onRecheck: refresh, onWorkspace, onFinish: finishSetup,
  };

  if (pairing) return <><DragStrip /><Pairing /></>;
  // First load: nothing to show yet (no flash of the setup when everything is in place).
  if (shown.name !== 'welcome' && (!checks || !ws?.settings)) return <><DragStrip /><div className="ms-boot"><Spinner size={18} /></div></>;
  return (
    // The workspace folder: where the conversation and the brand log judge the paths of commands the core did not explain.
    <WorkspacePathContext.Provider value={ws?.path ?? null}>
    <AppShell
      route={shown} live={live} settings={ws?.settings ?? null} checks={checks} activity={activity} setActivity={setActivity}
      language={language} systemLocale={systemLocale} onLanguage={onLanguage} setup={setup} languagePicker={!platform || serverAdmin}
      onSettings={(next) => { applyTheme(next.theme); setWs((prev) => (prev ? { ...prev, settings: next } : prev)); }}
    />
    </WorkspacePathContext.Provider>
  );
}

/**
 * The server's start-up checks. Behind the platform they are a member's (they name the server's folders and programs): a
 * viewer's 403 `role` means no checks to show, not a server that is not ready.
 */
const readDoctor = (): Promise<DoctorCheck[]> => api.getDoctor().catch((e: unknown) => {
  if (e instanceof ApiError && e.status === 403 && e.code === 'role') return [];
  throw e;
});

/** The setup shown on the welcome route (or whenever it is required). */
const SETUP_ROUTE: Route = { name: 'welcome' };
const PROJECTS_ROUTE: Route = { name: 'projects' };
type SetupProps = Omit<WelcomeProps, 'step'>;

interface ShellProps extends Props {
  route: Route;
  /** Null only while the setup is required (the welcome route is then the only one shown). */
  settings: WorkspaceInfo['settings'];
  setup: SetupProps;
  checks: DoctorCheck[] | null;
  activity: ActivityState;
  setActivity: Dispatch<SetStateAction<ActivityState>>;
  onSettings(next: WorkspaceSettings): void;
  /** False behind the platform for anyone but a server admin: the language is one setting of the whole server. */
  languagePicker: boolean;
}

/**
 * The app shell (spec §6.1, §7): the bar of the current route over a full-height stage where pages change with T1
 * (direction from the route depth) and project tabs with T2.
 */
function AppShell({ route, live, settings, checks, activity, setActivity, language, systemLocale, onLanguage, onSettings, setup, languagePicker }: ShellProps) {
  const { platform } = useSession();
  const current = projectOf(route);
  const tick = current ? (live.projectTicks[current] ?? 0) + Object.entries(live.creativeTicks).filter(([k]) => k.startsWith(`${current}/`)).reduce((a, [, v]) => a + v, 0) : 0;
  const catalog = useCatalog(current, tick);
  const [palette, setPalette] = useState(false);
  const bare = route.name === 'welcome';
  const bareRef = useRef(bare);
  useEffect(() => { bareRef.current = bare; }, [bare]);
  // Leaving the setup: the workspace (and its projects) may be new.
  const wasBare = useRef(bare);
  useEffect(() => {
    if (wasBare.current && !bare) catalog.refresh();
    wasBare.current = bare;
  }, [bare, catalog]);

  // ⌘K / Ctrl+K toggles the command palette from anywhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The setup has no bar and nothing to jump to.
      if (bareRef.current || e.isComposing || e.repeat || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'k') return;
      // ⌘ on Mac (where Ctrl+K is a text-field shortcut), Ctrl elsewhere.
      const mac = isMac();
      if (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        setPalette((p) => !p);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  // A page change closes the activity center (its rows navigate).
  const key = routeKey(route);
  useEffect(() => { setActivity((a) => (a.open ? { ...a, open: false } : a)); }, [key, setActivity]);

  const shell = useMemo((): Shell => ({
    route,
    live,
    catalog,
    activity: {
      ...activity,
      show: (tab) => setActivity((a) => ({ open: true, tab: tab ?? null, seq: a.seq + 1 })),
      hide: () => setActivity((a) => ({ ...a, open: false })),
      toggle: () => setActivity((a) => ({ open: !a.open, tab: null, seq: a.seq })),
    },
    openPalette: () => setPalette(true),
  }), [route, live, catalog, activity, setActivity]);

  const render = (r: Route) => {
    switch (r.name) {
      case 'projects': return <Projects live={live} />;
      case 'project': return <ProjectHost route={r} live={live} settings={settings} checks={checks} onSettings={onSettings} />;
      case 'new-creative': return <NewCreative key={r.slug} slug={r.slug} live={live} />;
      case 'creative': return <CreativeCanvas key={`${r.slug}/${r.creative}`} slug={r.slug} creative={r.creative} live={live} exportNamePattern={settings?.exportNamePattern} onSettings={onSettings} />;
      // A format's page is its editor (one screen, decision 916); without a composition it shows the viewer inside.
      case 'format': return <EditorScreen key={`${r.slug}/${r.creative}/${r.format}`} slug={r.slug} creative={r.creative} format={r.format} live={live} exportNamePattern={settings?.exportNamePattern} onSettings={onSettings} />;
      case 'subtitles': return <SubtitlesScreen key={`${r.slug}/${r.creative}`} slug={r.slug} creative={r.creative} {...(r.lang ? { lang: r.lang } : {})} />;
      case 'settings': return settings ? (
        <AppSettings section={r.section} settings={settings} checks={checks} checking={Boolean(setup.checking)} checksRun={setup.checksRun ?? 0}
          loadError={setup.loadError ?? null} onRecheck={setup.onRecheck} language={language} systemLocale={systemLocale} onLanguage={onLanguage} onSettings={onSettings}
          languagePicker={languagePicker} />
      ) : null;
      // Platform screens: each one asks the server, which refuses what the role may not do.
      case 'account': return <AccountScreen />;
      case 'members': return <MembersScreen />;
      case 'audit': return <WorkspaceAuditScreen />;
      case 'budget': return <BudgetScreen />;
      case 'codebases': return <CodebasesScreen />;
      case 'admin': return <ServerAdminScreen />;
      case 'admin-audit': return <ServerAuditScreen />;
      // The setup: a full page without the bar, at depth 0.
      // Behind the platform: no setup from the page; while required checks fail, a notice instead.
      case 'welcome': return platform ? <ServerNotReady checks={checks} loadError={setup.loadError ?? null} /> : <Welcome {...setup} step={r.step} />;
    }
  };

  return (
    <ShellContext.Provider value={shell}>
      {/* Server phase 4, Task 9: the live locks, for the screens that hold one (platform/locks.tsx). */}
      <LiveLocksProvider locks={live.locks} snapshots={live.snapshots ?? 0}>
      {/* Report 65: a held analysis's question opens its dialog by itself on any screen (not during the setup). */}
      <AnalysisQuestionHost live={live} enabled={!bare}>
        <div className={bare ? 'ms-app ms-bare' : 'ms-app'}>
          {bare ? null : <TopBar />}
          <div className="ms-main">
            <PageHost route={route} keyOf={routeKey} depthOf={depthOf} modeOf={sharedElement} render={render} />
          </div>
        </div>
        <CommandPalette open={palette} onClose={() => setPalette(false)} catalog={catalog} route={route} />
      </AnalysisQuestionHost>
      </LiveLocksProvider>
    </ShellContext.Provider>
  );
}


/** A project page: its tabs (in the project bar) change in place with T2 (soft fade and 6 px lift). */
interface TabProps { live: EventsState; settings: WorkspaceInfo['settings']; checks: DoctorCheck[] | null; onSettings(next: WorkspaceSettings): void }
function ProjectHost({ route, ...rest }: TabProps & { route: Extract<Route, { name: 'project' }> }) {
  return <PageHost route={route} keyOf={(r) => r.tab} soft render={(r) => <ProjectTabPage route={r} {...rest} />} />;
}

function ProjectTabPage({ route: { slug, tab }, live, settings, checks, onSettings }: TabProps & { route: Extract<Route, { name: 'project' }> }) {
  switch (tab) {
    case 'creatives': return <ProjectCreatives key={slug} slug={slug} live={live} />;
    case 'brand': return <Brand key={slug} slug={slug} live={live} />;
    case 'assets': return <Assets key={slug} slug={slug} live={live} />;
    case 'references': return <References key={slug} slug={slug} live={live} />;
    case 'settings': return settings ? <ProjectSettings key={slug} slug={slug} live={live} settings={settings} checks={checks} onSettings={onSettings} /> : null;
  }
}
