import type { UserView, WorkspaceView } from '@motion-studio/shared';
import type { ReactNode } from 'react';
import { useT } from '../i18n.tsx';
import type { AdminSection } from '../routes.ts';
import { SectionMain } from '../screens/common.tsx';
import { go } from '../shell/ShellContext.tsx';
import { AdminNav } from './admin/AdminNav.tsx';
import { ClaudeSection } from './admin/ClaudeSection.tsx';
import { QueueSection } from './admin/QueueSection.tsx';
import { SecuritySection } from './admin/SecuritySection.tsx';
import { ServerSection } from './admin/ServerSection.tsx';
import { ServerStatusProvider } from './admin/serverStatus.tsx';
import { useAdminHref, useList } from './admin/shared.ts';
import { TrashSection } from './admin/TrashSection.tsx';
import { UsersSection } from './admin/UsersSection.tsx';
import { WorkspacesSection } from './admin/WorkspacesSection.tsx';
import { AuditTable } from './AuditTable.tsx';
import { Denied, Page } from './common.tsx';
import { useSession } from './session.ts';
import '../screens/settings.css';

export { useAdminHref } from './admin/shared.ts';

const SECTIONS: Record<AdminSection, () => ReactNode> = {
  users: () => <UsersSection />,
  workspaces: () => <WorkspacesSection />,
  claude: () => <ClaudeSection />,
  queue: () => <QueueSection />,
  security: () => <SecuritySection />,
  server: () => <ServerSection />,
  trash: () => <TrashSection />,
};

/** `/admin` or `#/admin` (server admins): the settings shell, its section nav on the left and one section at a time. */
export function ServerAdminScreen({ section }: { section: AdminSection }) {
  return useSession().me?.user.isAdmin ? <ServerAdmin section={section} /> : <Denied />;
}

function ServerAdmin({ section }: { section: AdminSection }) {
  return (
    <ServerStatusProvider>
      <div className="ms-settings">
        <AdminNav section={section} />
        <SectionMain section={section}>{SECTIONS[section]()}</SectionMain>
      </div>
    </ServerStatusProvider>
  );
}

/** `/admin#/audit` or `#/admin/audit`: the server-wide audit log, filterable by workspace too. */
export function ServerAuditScreen() {
  return useSession().me?.user.isAdmin ? <ServerAudit /> : <Denied />;
}

function ServerAudit() {
  const p = useT().web.platform;
  const users = useList<UserView>('/api/admin/users');
  const workspaces = useList<WorkspaceView>('/api/admin/workspaces');
  const adminHref = useAdminHref();
  const back = adminHref('users');
  return (
    <Page title={p.audit.title}>
      <p><a href={back} onClick={(e) => { e.preventDefault(); go(back); }}>{p.admin.title}</a></p>
      <AuditTable path="/api/admin/audit" people={(users.list ?? []).map((u) => ({ id: u.id, label: u.name }))} workspaces={(workspaces.list ?? []).map((w) => ({ id: w.id, label: w.name }))} />
    </Page>
  );
}
