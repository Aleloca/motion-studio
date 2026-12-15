import type { DoctorCheck } from '@motion-studio/shared';
import { useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { detectedLocale, I18nProvider, useT } from '../i18n.tsx';
import { Button, Spinner } from '../ui/index.ts';
import { adminSectionOfStandaloneHash, parseRoute } from '../routes.ts';
import { SystemChecks } from '../screens/SystemChecks.tsx';
import { ConnectClaude } from './ConnectClaude.tsx';
import { AcceptInvite } from './AcceptInvite.tsx';
import { AccountScreen } from './AccountScreen.tsx';
import { EnrollTotp } from './EnrollTotp.tsx';
import { RoleProvider } from './role.tsx';
import { ServerAdminScreen, ServerAuditScreen } from './ServerAdminScreen.tsx';
import { SignIn } from './SignIn.tsx';
import { inviteTokenOfPath, lastWorkspace, logout, rememberWorkspace, replacePath, useSession, usePathname, workspaceIdOfPath } from './session.ts';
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
      <AdminPage name={me.user.name || me.user.email} hasWorkspaces={me.workspaces.length > 0} account={account}>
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
 * The standalone administration: a top bar with who is signed in, their account (or, there, the way back to the
 * administration) and Sign out (no workspace shell here), the screen, and a way to the workspaces once there are some.
 */
function AdminPage({ name, hasWorkspaces, account, children }: { name: string; hasWorkspaces: boolean; account: boolean; children: ReactNode }) {
  const p = useT().web.platform;
  return (
    <div className="ms-platform-admin">
      <header className="ms-platform-adminbar" aria-label={p.adminBar}>
        <span className="ms-platform-adminbar-name">{name}</span>
        {account ? <a href="#/">{p.admin.title}</a> : <a href="#/account">{p.menu.account}</a>}
        <Button variant="ghost" onClick={() => { void logout().catch(() => undefined); }}>{p.signOut}</Button>
      </header>
      {hasWorkspaces ? <p className="ms-platform-note"><a href="/">{p.goBack}</a></p> : null}
      {children}
    </div>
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
