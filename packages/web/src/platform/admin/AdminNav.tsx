import type { AgentServerStatus, StorageStatus } from '@motion-studio/shared';
import { useEffect, useState } from 'react';
import { useT } from '../../i18n.tsx';
import { ADMIN_SECTIONS, type AdminSection } from '../../routes.ts';
import { go } from '../../shell/ShellContext.tsx';
import { cx } from '../../ui/index.ts';
import { call } from '../session.ts';
import { useAdminHref } from './shared.ts';

/**
 * Whether the server needs a look: isolation off, storage off or held, or units failing. `null` while it is read (or when it
 * could not be): the dot then stays neutral, like «System check» while it runs.
 */
function useServerWarn(): boolean | null {
  const [warn, setWarn] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    Promise.all([call<AgentServerStatus>('GET', '/api/admin/agents'), call<StorageStatus>('GET', '/api/admin/storage')])
      .then(([agents, storage]) => { if (alive) setWarn(!agents.isolation.available || !storage.configured || storage.held || storage.failing > 0); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, []);
  return warn;
}

/** The administration's section nav: «Server», one entry per section (Server status with its dot), the audit log at the bottom. */
export function AdminNav({ section }: { section: AdminSection }) {
  const a = useT().web.platform.admin;
  const adminHref = useAdminHref();
  const warn = useServerWarn();
  return (
    <nav className="ms-set-nav" aria-label={a.title}>
      <span className="ms-set-cap">{a.nav.cap}</span>
      {ADMIN_SECTIONS.map((id) => (
        <button key={id} type="button" className={cx('ms-navitem', section === id && 'ms-on')} aria-current={section === id ? 'page' : undefined} onClick={() => go(adminHref(id))}>
          <span className="ms-navitem-label">{a.nav[id]}</span>
          {id === 'server' ? <span className={cx('ms-set-dot', warn === null ? 'ms-busy' : warn && 'ms-warn')} aria-hidden="true" /> : null}
        </button>
      ))}
      <a className="ms-navitem ms-admin-navlink" href={adminHref('audit')}>
        <span className="ms-navitem-label">{a.nav.audit}</span>
      </a>
    </nav>
  );
}
