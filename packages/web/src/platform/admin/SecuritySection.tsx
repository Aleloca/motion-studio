import type { ServerSettings } from '@motion-studio/shared';
import { useEffect, useState, type FormEvent } from 'react';
import { useT } from '../../i18n.tsx';
import { Head } from '../../screens/common.tsx';
import { Button, Input, Spinner, Toggle } from '../../ui/index.ts';
import { Section, useErrorText } from '../common.tsx';
import { call } from '../session.ts';

/** «Sicurezza»: the section's head over today's content. */
export function SecuritySection() {
  const a = useT().web.platform.admin;
  return <><Head title={a.nav.security} sub={a.subs.security} /><SettingsBody /></>;
}

function SettingsBody() {
  const p = useT().web.platform;
  const errorText = useErrorText();
  const [settings, setSettings] = useState<ServerSettings | null>(null);
  const [days, setDays] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    call<ServerSettings>('GET', '/api/admin/settings').then((s) => { setSettings(s); setDays(String(s.auditRetentionDays)); }).catch((err) => setError(errorText(err)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const save = async (next: ServerSettings) => {
    try { setSettings(await call<ServerSettings>('PUT', '/api/admin/settings', next)); setError(null); }
    catch (err) { setError(errorText(err)); }
  };
  const saveDays = (e: FormEvent) => {
    e.preventDefault();
    const n = Number(days);
    if (!settings) return;
    if (!Number.isInteger(n) || n < 30 || n > 36500) { setError(p.admin.retentionInvalid); return; }
    void save({ ...settings, auditRetentionDays: n });
  };
  return (
    <Section title={p.admin.settings}>
      {settings === null ? (error ? null : <Spinner size={16} />) : (
        <>
          <div className="ms-pf-check">
            <Toggle on={settings.requireTotp} label={p.admin.requireTotp} onChange={(on) => void save({ ...settings, requireTotp: on })} />
            <span>{p.admin.requireTotp}</span>
          </div>
          <form className="ms-pf-form" onSubmit={saveDays}>
            <label>{p.admin.retention}<Input inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} /></label>
            <Button type="submit" variant="ink">{p.admin.saveRetention}</Button>
          </form>
        </>
      )}
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
    </Section>
  );
}
