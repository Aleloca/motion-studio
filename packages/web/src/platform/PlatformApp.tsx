import { useEffect, type ReactNode } from 'react';
import { detectedLocale, I18nProvider, useT } from '../i18n.tsx';
import { Button, Spinner } from '../ui/index.ts';
import { AcceptInvite } from './AcceptInvite.tsx';
import { EnrollTotp } from './EnrollTotp.tsx';
import { RoleProvider } from './role.tsx';
import { SignIn } from './SignIn.tsx';
import { inviteTokenOfPath, lastWorkspace, rememberWorkspace, replacePath, useSession, usePathname, workspaceIdOfPath } from './session.ts';
import './platform.css';

/**
 * The platform's front door: sign-in (or an invite), forced 2FA enrolment, then the workspace named by the path
 * `/w/<id>/`. `/` goes to the last workspace used, or the first. `workspace(id)` renders the workspace's own app.
 */
export function PlatformApp({ workspace }: { workspace: (id: string) => ReactNode }) {
  const { me, loading } = useSession();
  const path = usePathname();
  const id = workspaceIdOfPath(path);
  const complete = Boolean(me && !me.totpPending && !me.mustEnrollTotp);
  const target = complete && !id
    ? (me!.workspaces.find((w) => w.id === lastWorkspace())?.id ?? me!.workspaces[0]?.id ?? null)
    : null;
  useEffect(() => { if (target) replacePath(`/w/${target}/`); }, [target]);
  useEffect(() => { if (complete && id && me!.workspaces.some((w) => w.id === id)) rememberWorkspace(id); }, [complete, id, me]);

  const frame = (node: ReactNode) => <I18nProvider locale={detectedLocale()}>{node}</I18nProvider>;
  if (loading) return frame(<Boot />);
  if (!me) {
    const token = inviteTokenOfPath(path);
    return frame(token ? <AcceptInvite token={token} /> : <SignIn />);
  }
  if (me.totpPending) return frame(<SignIn startAtCode />);
  if (me.mustEnrollTotp) return frame(<EnrollTotp />);
  if (!id) return frame(target ? <Boot /> : <Message kind="noWorkspaces" />);
  const mine = me.workspaces.find((w) => w.id === id);
  if (!mine) return frame(<Message kind="noAccess" />);
  return <RoleProvider role={mine.role} key={id}>{workspace(id)}</RoleProvider>;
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
