import { useT } from '../../i18n.tsx';
import { ADMIN_SECTIONS, type AdminSection } from '../../routes.ts';
import { go } from '../../shell/ShellContext.tsx';
import { cx } from '../../ui/index.ts';
import { useServerStatus } from './serverStatus.tsx';
import { useAdminHref } from './shared.ts';

/** The administration's section nav: «Server», one entry per section (Server status with its dot), the audit log at the bottom. */
export function AdminNav({ section }: { section: AdminSection }) {
  const a = useT().web.platform.admin;
  const adminHref = useAdminHref();
  const { warn } = useServerStatus();
  return (
    <nav className="ms-set-nav" aria-label={a.title}>
      <span className="ms-set-cap">{a.nav.cap}</span>
      {ADMIN_SECTIONS.map((id) => (
        <button key={id} type="button" className={cx('ms-navitem', section === id && 'ms-on')} aria-current={section === id ? 'page' : undefined} onClick={() => go(adminHref(id))}>
          <span className="ms-navitem-label">
            {a.nav[id]}
            {id === 'server' && warn ? <span className="ms-sr"> {a.serverWarn}</span> : null}
          </span>
          {id === 'server' ? <span className={cx('ms-set-dot', warn === null ? 'ms-busy' : warn && 'ms-warn')} aria-hidden="true" /> : null}
        </button>
      ))}
      <a className="ms-navitem ms-admin-navlink" href={adminHref('audit')}>
        <span className="ms-navitem-label">{a.nav.audit}</span>
      </a>
    </nav>
  );
}
