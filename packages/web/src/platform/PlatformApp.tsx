import type { DoctorCheck } from '@motion-studio/shared';
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { detectedLocale, I18nProvider, useT } from '../i18n.tsx';
import { Button, NavItem, Popover, Spinner, initials } from '../ui/index.ts';
import { adminSectionOfStandaloneHash, parseRoute } from '../routes.ts';
import { SystemChecks } from '../screens/SystemChecks.tsx';
import { go } from '../shell/ShellContext.tsx';
import { Logo } from '../shell/TopBars.tsx';
import { ConnectClaude } from './ConnectClaude.tsx';
import { AcceptInvite } from './AcceptInvite.tsx';
import { AccountScreen } from './AccountScreen.tsx';
import { EnrollTotp } from './EnrollTotp.tsx';
import { RoleProvider } from './role.tsx';
import { ServerAdminScreen, ServerAuditScreen } from './ServerAdminScreen.tsx';
import { SignIn } from './SignIn.tsx';
import { inviteTokenOfPath, lastWorkspace, logout, nav, rememberWorkspace, replacePath, useSession, usePathname, workspaceIdOfPath } from './session.ts';
import './platform.css';

/**
 * `/admin` (and `/admin/`): the server administration, outside any workspace; `#/audit` there is the server audit log,
 * `#/account` the signed-in user's account.
 */
export const isAdminPath = (path: string): boolean => /^\/admin\/?$/.test(path);

const useHash = (): string => useSyncExternalStore((l) => { addEventListener('hashchange', l); return () => removeEventListener('hashchange', l); }, () => location.hash);

/**
 * The platform's front door: sign-in (or an invite), forced 2FA enrolment, then the workspace named by the path
 * `/w/<id>/`. `/` goes to the last workspace used, or the first; a server admin with no workspace yet (a fresh server) goes
 * to `/admin`, where the first workspace is created. `workspace(id)` renders the workspace's own app.
 */
export function PlatformApp({ workspace }: { workspace: (id: string) => ReactNode }) {
  const { me, loading } = useSession();
  const path = usePathname();
  const hash = useHash();
  const id = workspaceIdOfPath(path);
  const admin = isAdminPath(path);
  const complete = Boolean(me && !me.totpPending && !me.mustEnrollTotp);
  // The consent screen (`#/connect?…`) comes before any workspace: signing in lands back on it, not on a workspace.
  const connect = parseRoute(hash);
  const target = complete && !id && !admin && connect.name !== 'connect'
    ? (me!.workspaces.find((w) => w.id === lastWorkspace())?.id ?? me!.workspaces[0]?.id ?? null)
    : null;
  const toAdmin = complete && !id && !admin && connect.name !== 'connect' && target === null && me!.user.isAdmin;
  useEffect(() => {
    if (target) replacePath(`/w/${target}/`);
    else if (toAdmin) replacePath('/admin');
  }, [target, toAdmin]);
  useEffect(() => { if (complete && id && me!.workspaces.some((w) => w.id === id)) rememberWorkspace(id); }, [complete, id, me]);

  const frame = (node: ReactNode) => <I18nProvider locale={detectedLocale()}>{node}</I18nProvider>;
  if (loading) return frame(<Boot />);
  if (!me) {
    const token = inviteTokenOfPath(path);
    return frame(token ? <AcceptInvite token={token} /> : <SignIn />);
  }
  if (me.totpPending) return frame(<SignIn startAtCode />);
  if (me.mustEnrollTotp) return frame(<EnrollTotp />);
  if (connect.name === 'connect') return frame(<ConnectClaude query={connect.query} />);
  // The screens refuse a user who is not a server admin themselves (nothing is fetched then).
  // `#/account` there: the account screen (2FA, connected computers), for a server admin who has no workspace to open it in.
  if (admin) {
    const screen = adminSectionOfStandaloneHash(hash);
    const account = screen === 'account';
    return frame(
      <AdminPage hasWorkspaces={me.workspaces.length > 0} inSection={!account && screen !== 'audit'}>
        {account ? <AccountScreen /> : screen === 'audit' ? <ServerAuditScreen /> : <ServerAdminScreen section={screen} />}
      </AdminPage>,
    );
  }
  if (!id) return frame(target || toAdmin ? <Boot /> : <Message kind="noWorkspaces" />);
  const mine = me.workspaces.find((w) => w.id === id);
  if (!mine) return frame(<Message kind="noAccess" />);
  return <RoleProvider role={mine.role} key={id}>{workspace(id)}</RoleProvider>;
}

/**
 * The standalone administration: the app's top bar (its mark, «Amministrazione» as the crumb, a link back to its users
 * section from any screen that is not one of its sections: the account and the audit log) with the account menu (My account, back to the workspaces once there are some, Sign out), then the screen.
 */
function AdminPage({ hasWorkspaces, inSection, children }: { hasWorkspaces: boolean; inSection: boolean; children: ReactNode }) {
  const p = useT().web.platform;
  return (
    <div className="ms-app">
      <header className="ms-topbar">
        <Logo />
        <span className="ms-faint" aria-hidden="true">/</span>
        {inSection ? <b className="ms-topbar-title">{p.admin.title}</b> : <a className="ms-topbar-title ms-admin-crumb" href="#/users">{p.admin.title}</a>}
        <div className="ms-topbar-end"><AdminAccountMenu hasWorkspaces={hasWorkspaces} /></div>
      </header>
      <div className="ms-main">{children}</div>
    </div>
  );
}

function AdminAccountMenu({ hasWorkspaces }: { hasWorkspaces: boolean }) {
  const t = useT();
  const p = t.web.platform;
  const { me } = useSession();
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button ref={anchor} type="button" className="ms-avatar" aria-label={t.web.shell.account} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {initials(me?.user.name || me?.user.email || 'Motion Studio')}
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={anchor} placement="bottom-end" width={220}>
        <NavItem data-row="" icon="user" onClick={() => { setOpen(false); go('#/account'); }}>{p.menu.account}</NavItem>
        {hasWorkspaces ? <NavItem data-row="" icon="back" onClick={() => { setOpen(false); nav.assign('/'); }}>{p.goBack}</NavItem> : null}
        <div className="ms-pop-sep" role="separator" />
        <NavItem data-row="" icon="lock" onClick={() => { setOpen(false); void logout().catch(() => undefined); }}>{p.signOut}</NavItem>
      </Popover>
    </>
  );
}

const Boot = () => <div className="ms-boot"><Spinner size={18} /></div>;

function Message({ kind }: { kind: 'noWorkspaces' | 'noAccess' }) {
  const p = useT().web.platform;
  return (
    <main className="ms-platform-page">
      <section className="ms-card ms-platform-card ms-platform-form">
        <p role="status">{kind === 'noWorkspaces' ? p.noWorkspaces : p.noAccess}</p>
        {kind === 'noAccess' ? <a href="/">{p.goBack}</a> : null}
      </section>
    </main>
  );
}

/** The first answer of `/api/auth/me` was an error or none: which server this is stays unknown, so offer a retry. */
export function Unreachable({ onRetry }: { onRetry(): void }) {
  return (
    <I18nProvider locale={detectedLocale()}>
      <UnreachableBody onRetry={onRetry} />
    </I18nProvider>
  );
}

function UnreachableBody({ onRetry }: { onRetry(): void }) {
  const p = useT().web.platform;
  return (
    <main className="ms-platform-page">
      <section className="ms-card ms-platform-card ms-platform-form">
        <p role="alert">{p.unreachable}</p>
        <Button variant="ink" onClick={onRetry}>{p.retry}</Button>
      </section>
    </main>
  );
}

/**
 * The server's required checks fail (or could not be read), or its workspace has no settings. Members are told to contact
 * an admin; a server admin also sees the checks, with their remedies and "Check again".
 */
export function ServerNotReady({ checks, loadError, checking = false, checksRun = 0, onRecheck = () => {} }: {
  checks: DoctorCheck[] | null; loadError: string | null; checking?: boolean; checksRun?: number; onRecheck?(): void;
}) {
  const p = useT().web.platform;
  const { me } = useSession();
  // The rows on screen when the notice opens show at once; a recheck reveals them one by one.
  const revealedRun = useRef<number | null>(checksRun);
  const failing = (checks ?? []).filter((c) => c.required && !c.ok);
  return (
    <main className="ms-platform-page">
      <section className="ms-card ms-platform-card ms-platform-form">
        <p role="status">{p.notReady}</p>
        {me?.user.isAdmin && (failing.length > 0 || loadError) ? (
          <>
            <p className="ms-platform-note">{p.notReadyChecks}</p>
            <SystemChecks checks={checks} checking={checking} run={checksRun} revealedRun={revealedRun} loadError={loadError} onRecheck={onRecheck} />
          </>
        ) : null}
        {/* Where a server admin sets the server up (outside any workspace). */}
        {me?.user.isAdmin ? <a href="/admin">{p.openAdmin}</a> : null}
        <Button variant="ghost" onClick={() => { void logout().catch(() => undefined); }}>{p.signOut}</Button>
      </section>
    </main>
  );
}
