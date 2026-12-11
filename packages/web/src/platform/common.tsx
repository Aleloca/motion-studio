import type { WorkspaceRole } from '@motion-studio/shared';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useLocale, useT } from '../i18n.tsx';
import { Button, Input, Modal, Pill, Select, type SelectOption } from '../ui/index.ts';
import { PlatformError, call, usePathname, useSession, workspaceIdOfPath } from './session.ts';

/** Whether the user may open the workspace's Members and Audit screens: admin of the open workspace, or server admin. */
export function useCanManage(): boolean {
  const { me } = useSession();
  const path = usePathname();
  const role = me?.workspaces.find((w) => w.id === workspaceIdOfPath(path))?.role;
  return Boolean(me && (me.user.isAdmin || role === 'admin' || role === 'server-admin'));
}

/** A screen the user may not use: one message, nothing fetched. */
export function Denied() {
  const p = useT().web.platform;
  return <Page title={p.pageDenied}><p role="status" className="ms-platform-note">{p.pageDenied}</p></Page>;
}

/** Asks "are you sure" before a destructive action; `ask(text, run)` opens the dialog, `node` goes in the render. */
export function useConfirm(): { ask(text: string, run: () => void): void; node: ReactNode } {
  const p = useT().web.platform.confirm;
  const [pending, setPending] = useState<{ text: string; run: () => void } | null>(null);
  const node = (
    <Modal open={pending !== null} onClose={() => setPending(null)} label={pending?.text ?? p.confirm} width={420}>
      <div className="ms-pf-confirm">
        <p>{pending?.text}</p>
        <div className="ms-pf-actions">
          <Button onClick={() => setPending(null)}>{p.cancel}</Button>
          <Button variant="danger" onClick={() => { const run = pending?.run; setPending(null); run?.(); }}>{p.confirm}</Button>
        </div>
      </div>
    </Modal>
  );
  return { ask: (text, run) => setPending({ text, run }), node };
}

/** The localized text of a platform error answer (`{ code, error }`); `own` maps the codes a screen explains itself. */
export function useErrorText(): (err: unknown, own?: Record<string, string>) => string {
  const e = useT().web.platform.errors;
  return (err, own = {}) => {
    if (!(err instanceof PlatformError)) return e.failed;
    if (err.code && own[err.code]) return own[err.code]!;
    switch (err.code) {
      case 'email-invalid': return e.emailInvalid;
      case 'self-change': return e.selfChange;
      case 'last-admin': return e.lastAdmin;
      case 'rate-limited': case 'locked': return e.rateLimited;
    }
    if (err.status === 429 || err.status === 423) return e.rateLimited;
    return err.status === 403 ? e.forbidden : e.failed;
  };
}

export const ROLES: WorkspaceRole[] = ['admin', 'member', 'viewer'];
export function useRoleOptions(): SelectOption<WorkspaceRole>[] {
  const r = useT().web.platform.roles;
  return ROLES.map((value) => ({ value, label: r[value] }));
}

/** A page of the platform screens: a heading over stacked sections. */
export function Page({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="ms-pf-page">
      <div className="ms-pf-wrap">
        <h1 className="ms-pf-title">{title}</h1>
        {children}
      </div>
    </div>
  );
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="ms-card ms-pf-section" aria-label={title}>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

/** The invite link, shown once and held only in this component's state: it is a secret. */
export function InviteLink({ link }: { link: string }) {
  const p = useT().web.platform.inviteForm;
  const [copied, setCopied] = useState(false);
  const copy = () => { void navigator.clipboard?.writeText(link).then(() => setCopied(true), () => undefined); };
  return (
    <div className="ms-pf-link">
      <label>{p.link}<Input readOnly value={link} onFocus={(e) => e.currentTarget.select()} /></label>
      <p className="ms-platform-note">{p.help}</p>
      <Button onClick={copy}>{copied ? p.copied : p.copy}</Button>
    </div>
  );
}

/** Email (+ role) form that asks `url` for an invitation and shows its link; `extra` adds fields and extends the body. */
export function InviteForm({ url, withRole, extra }: {
  url: string;
  withRole?: boolean;
  extra?: { fields: ReactNode; body(): Record<string, unknown> };
}) {
  const p = useT().web.platform.inviteForm;
  const errorText = useErrorText();
  const roles = useRoleOptions();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<WorkspaceRole>('member');
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null); setLink(null);
    try {
      const res = await call<{ link: string }>('POST', url, { email: email.trim(), ...(withRole ? { role } : {}), ...(extra?.body() ?? {}) });
      setLink(res.link); setEmail('');
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  };
  return (
    <form className="ms-pf-form" onSubmit={(e) => void submit(e)}>
      <label>{p.email}<Input type="text" inputMode="email" autoComplete="off" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
      {withRole ? <div className="ms-pf-field"><span>{p.role}</span><Select label={p.role} value={role} options={roles} onChange={(v) => setRole(v)} /></div> : null}
      {extra?.fields}
      <Button type="submit" variant="ink" loading={busy}>{p.create}</Button>
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
      {link ? <InviteLink link={link} /> : null}
    </form>
  );
}

/** A Claude account's state as a pill: active, at its limit until a time, or in error with the reason. */
export function ClaudeStatus({ status, limitedUntil, lastError }: { status: 'active' | 'limited' | 'error'; limitedUntil: number | null; lastError?: string | null }) {
  const p = useT().web.platform.admin.claude;
  const locale = useLocale();
  if (status === 'active') return <Pill tone="ok">{p.active}</Pill>;
  // Final review: an account in error with no reason says so, never a dangling "Errore: ".
  if (status === 'error') return <Pill tone="warn">{lastError?.trim() ? p.error({ reason: lastError.trim() }) : p.errorNoReason}</Pill>;
  const at = limitedUntil ?? Date.now();
  const sameDay = new Date(at).toDateString() === new Date().toDateString();
  const time = new Intl.DateTimeFormat(locale, sameDay ? { timeStyle: 'short' } : { dateStyle: 'short', timeStyle: 'short' }).format(at);
  return <Pill tone="warn">{p.limited({ time })}</Pill>;
}

/** A text with `code` spans in backticks, shown as <code>. */
export function WithCode({ text }: { text: string }) {
  return <>{text.split('`').map((part, i) => (i % 2 === 1 ? <code key={i}>{part}</code> : part))}</>;
}
