import type { ServiceClientView } from '@motion-studio/shared';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useLocale, useT } from '../../i18n.tsx';
import { apiBase } from '../../platform/base.ts';
import { Denied, Page, Section, useCanManage, useConfirm, useErrorText } from '../../platform/common.tsx';
import { call, PlatformError } from '../../platform/session.ts';
import { Button, Input, Modal, Pill, Spinner } from '../../ui/index.ts';

interface FailedEvent { eventId: string; type: string; createdAt: string; attempts: number; failedAt: string; lastError: string | null }
/** What a made or rotated key shows once: held only in this screen's state, never stored. */
interface Secrets { name: string; key?: string; webhookSecret?: string }
interface PurgeAnswer { projects: Array<{ projectId: string; status: 'purged' | 'pending' | 'incomplete' | 'failed' }> }

/** `/w/<id>/#/settings/platforms`: the service clients (outside platforms with a key); workspace admins only. */
export function ServiceClientsScreen() {
  return useCanManage() ? <Clients /> : <Denied />;
}

function Clients() {
  const p = useT().web.platform.platforms;
  const own = { 'webhook-url': p.errors.webhookUrl, 'service-client-revoked': p.errors.revoked };
  const errorText = useErrorText();
  const confirm = useConfirm();
  const base = `${apiBase()}/service-clients`;
  const [list, setList] = useState<ServiceClientView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [secrets, setSecrets] = useState<Secrets | null>(null);
  const [editing, setEditing] = useState<ServiceClientView | null>(null);

  const load = useCallback(() => {
    call<ServiceClientView[]>('GET', base).then((l) => {
      setList(l);
    }).catch((err) => setError(errorText(err, own)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base]);
  useEffect(load, [load]);

  const act = async (run: () => Promise<void>) => {
    setError(null); setNote(null);
    try { await run(); } catch (err) { setError(errorText(err, own)); }
    load();
  };
  const url = (c: ServiceClientView, tail = '') => `${base}/${encodeURIComponent(c.id)}${tail}`;
  const rotateKey = (c: ServiceClientView) => act(async () => {
    const r = await call<{ key: string }>('POST', url(c, '/rotate-key'));
    setSecrets({ name: c.name, key: r.key });
  });
  const rotateSecret = (c: ServiceClientView) => act(async () => {
    const r = await call<{ webhookSecret: string }>('POST', url(c, '/rotate-webhook-secret'));
    setSecrets({ name: c.name, webhookSecret: r.webhookSecret });
  });
  const revoke = (c: ServiceClientView) => act(async () => { await call('DELETE', url(c)); });
  const purge = (c: ServiceClientView) => act(async () => {
    const r = await call<PurgeAnswer>('POST', url(c, '/purge-projects'));
    const count = (s: string) => r.projects.filter((x) => x.status === s).length;
    setNote(p.purged({ done: count('purged'), running: count('pending'), failed: count('incomplete') + count('failed') }));
  });

  return (
    <Page title={p.title}>
      {confirm.node}
      <Section title={p.title}>
        <p className="ms-platform-note">{p.intro}</p>
        {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
        {note ? <p role="status" className="ms-platform-note">{note}</p> : null}
        {secrets ? <SecretsPanel secrets={secrets} onClose={() => setSecrets(null)} /> : null}
        {list === null ? (error ? null : <Spinner size={16} />) : list.length === 0 ? <p className="ms-platform-note">{p.empty}</p> : (
          <table className="ms-pf-table">
            <thead><tr><th>{p.name}</th><th>{p.keyPrefix}</th><th>{p.webhook}</th><th>{p.lastUse}</th><th>{p.thisMonth}</th><th>{p.failed}</th><th>{p.actions}</th></tr></thead>
            <tbody>
              {list.map((c) => (
                <ClientRow key={c.id} client={c} eventsUrl={`${base}/${encodeURIComponent(c.id)}/failed-events`}
                  onRotateKey={() => confirm.ask(p.confirmRotateKey({ name: c.name }), () => void rotateKey(c))}
                  onRotateSecret={() => confirm.ask(p.confirmRotateSecret({ name: c.name }), () => void rotateSecret(c))}
                  onEdit={() => setEditing(c)}
                  onRevoke={() => confirm.ask(p.confirmRevoke({ name: c.name }), () => void revoke(c))}
                  onPurge={() => confirm.ask(p.confirmPurge({ name: c.name, count: c.projectCount }), () => void purge(c))} />
              ))}
            </tbody>
          </table>
        )}
      </Section>
      <Section title={p.create}>
        <CreateForm base={base} onCreated={(s) => { setSecrets(s); load(); }} />
      </Section>
      <Modal open={editing !== null} onClose={() => setEditing(null)} label={editing ? p.editTitle({ name: editing.name }) : p.title} width={460}>
        {editing ? <EditUrl key={editing.id} client={editing} url={url(editing)} onDone={() => { setEditing(null); load(); }} onCancel={() => setEditing(null)} /> : null}
      </Modal>
    </Page>
  );
}

function ClientRow({ client: c, eventsUrl, onRotateKey, onRotateSecret, onEdit, onRevoke, onPurge }: {
  client: ServiceClientView; eventsUrl: string;
  onRotateKey(): void; onRotateSecret(): void; onEdit(): void; onRevoke(): void; onPurge(): void;
}) {
  const t = useT();
  const p = t.web.platform.platforms;
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const [events, setEvents] = useState<FailedEvent[] | null>(null);
  const toggle = () => {
    setOpen(!open);
    if (!open) call<{ events: FailedEvent[] }>('GET', eventsUrl).then((r) => setEvents(r.events)).catch(() => setEvents([]));
  };
  const when = (iso: string) => new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso));
  const live = c.revokedAt === null;
  return (
    <>
      <tr>
        <td>{c.name} {live ? null : <Pill tone="warn">{p.revoked}</Pill>}</td>
        <td><code>{c.keyPrefix}</code></td>
        <td>{c.webhookUrl ?? p.noWebhook}</td>
        <td>{c.lastUsedAt ? when(c.lastUsedAt) : p.never}</td>
        <td>{new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' }).format(c.monthUsd)}</td>
        <td>
          {c.failedEvents === 0 ? p.failedCount({ count: 0 }) : (
            <Button variant="ghost" aria-expanded={open} aria-label={open ? p.failedHide({ name: c.name }) : p.failedShow({ name: c.name })} onClick={toggle}>
              {p.failedCount({ count: c.failedEvents })}
            </Button>
          )}
        </td>
        <td>
          <div className="ms-pf-actions">
            {live ? (
              <>
                <Button variant="ghost" aria-label={p.rotateKey({ name: c.name })} onClick={onRotateKey}>{p.rotateKeyShort}</Button>
                <Button variant="ghost" aria-label={p.rotateSecret({ name: c.name })} onClick={onRotateSecret}>{p.rotateSecretShort}</Button>
                <Button variant="ghost" aria-label={p.editUrl({ name: c.name })} onClick={onEdit}>{p.editUrlShort}</Button>
                <Button variant="ghost" aria-label={p.revoke({ name: c.name })} onClick={onRevoke}>{p.revokeShort}</Button>
              </>
            ) : null}
            <Button variant="ghost" disabled={c.projectCount === 0} aria-label={p.purge({ name: c.name })} onClick={onPurge}>{p.purgeShort}</Button>
          </div>
        </td>
      </tr>
      {open && events ? (
        <tr><td colSpan={7}>
          {events.length === 0 ? <p className="ms-platform-note">{p.failedEmpty}</p> : <ul className="ms-pf-list">
            {events.map((e) => <li key={e.eventId}>{p.failedLine({ type: e.type, time: when(e.failedAt), error: e.lastError ?? p.noError })}</li>)}
          </ul>}
        </td></tr>
      ) : null}
    </>
  );
}

/** The key and the secret, shown once: closing the panel drops them for good (they live only in the parent's state). */
function SecretsPanel({ secrets, onClose }: { secrets: Secrets; onClose(): void }) {
  const p = useT().web.platform.platforms;
  return (
    <div role="region" aria-label={p.secretsFor({ name: secrets.name })} className="ms-pf-link">
      <h3>{p.secretsTitle}</h3>
      <p className="ms-platform-note"><strong>{p.secretsWarning}</strong></p>
      {secrets.key !== undefined ? <CopyField label={p.key} value={secrets.key} /> : null}
      {secrets.webhookSecret !== undefined ? <CopyField label={p.secret} value={secrets.webhookSecret} /> : null}
      <Button onClick={onClose}>{p.close}</Button>
    </div>
  );
}

function CopyField({ label, value }: { label: string; value: string }) {
  const p = useT().web.platform.platforms;
  const [copied, setCopied] = useState(false);
  const copy = () => { void navigator.clipboard?.writeText(value).then(() => setCopied(true), () => undefined); };
  return (
    <div className="ms-pf-field">
      <label>{label}<Input readOnly value={value} onFocus={(e) => e.currentTarget.select()} /></label>
      <Button aria-label={p.copyOf({ what: label })} onClick={copy}>{copied ? p.copied : p.copy}</Button>
    </div>
  );
}

function CreateForm({ base, onCreated }: { base: string; onCreated(s: Secrets): void }) {
  const p = useT().web.platform.platforms;
  const errorText = useErrorText();
  const [name, setName] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const r = await call<{ client: ServiceClientView; key: string; webhookSecret: string }>('POST', base, { name: name.trim(), webhookUrl: webhookUrl.trim() || null });
      setName(''); setWebhookUrl('');
      onCreated({ name: r.client.name, key: r.key, webhookSecret: r.webhookSecret });
    } catch (err) { setError(errorText(err, { 'webhook-url': p.errors.webhookUrl })); }
    finally { setBusy(false); }
  };
  return (
    <form className="ms-pf-form" onSubmit={(e) => void submit(e)}>
      <label>{p.createName}<Input required value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label>{p.createUrl}<Input type="url" inputMode="url" autoComplete="off" value={webhookUrl} onChange={(e) => setWebhookUrl(e.target.value)} /></label>
      <p className="ms-platform-note">{p.urlHint}</p>
      <Button type="submit" variant="ink" loading={busy} disabled={!name.trim()}>{p.createSubmit}</Button>
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
    </form>
  );
}

function EditUrl({ client, url, onDone, onCancel }: { client: ServiceClientView; url: string; onDone(): void; onCancel(): void }) {
  const t = useT();
  const p = t.web.platform.platforms;
  const errorText = useErrorText();
  const [value, setValue] = useState(client.webhookUrl ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try { await call('PATCH', url, { webhookUrl: value.trim() || null }); onDone(); }
    catch (err) { setError(err instanceof PlatformError && err.code === 'webhook-url' ? p.errors.webhookUrl : errorText(err)); setBusy(false); }
  };
  return (
    <form className="ms-admin-dialog" onSubmit={(e) => void submit(e)}>
      <h2>{p.editTitle({ name: client.name })}</h2>
      <label className="ms-pf-field">{p.webhook}<Input autoFocus inputMode="url" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} /></label>
      <p className="ms-platform-note">{p.editHelp} {p.urlHint}</p>
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
      <div className="ms-admin-dialog-actions">
        <Button variant="ghost" onClick={onCancel} disabled={busy}>{t.common.cancel}</Button>
        <Button type="submit" variant="ink" loading={busy}>{p.save}</Button>
      </div>
    </form>
  );
}
