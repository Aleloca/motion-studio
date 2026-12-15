import type { ServerSettings } from '@motion-studio/shared';
import { useEffect, useState, type FormEvent } from 'react';
import { useT } from '../../i18n.tsx';
import { Head, Row } from '../../screens/common.tsx';
import { Button, Card, Input, Spinner, Toggle } from '../../ui/index.ts';
import { useErrorText } from '../common.tsx';
import { call } from '../session.ts';

/**
 * «Sicurezza»: one card. Requiring 2FA of everyone saves at once; the audit log's retention is a number of days (30 to
 * 36500) saved by the «Salva» next to it.
 */
export function SecuritySection() {
  const t = useT();
  const a = t.web.platform.admin;
  const errorText = useErrorText();
  const [settings, setSettings] = useState<ServerSettings | null>(null);
  const [days, setDays] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    call<ServerSettings>('GET', '/api/admin/settings').then((s) => { setSettings(s); setDays(String(s.auditRetentionDays)); }).catch((err) => setError(errorText(err)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const save = async (next: ServerSettings) => {
    setSaved(false);
    try { setSettings(await call<ServerSettings>('PUT', '/api/admin/settings', next)); setError(null); setSaved(true); }
    catch (err) { setError(errorText(err)); }
  };
  const saveDays = (e: FormEvent) => {
    e.preventDefault();
    const n = Number(days);
    if (!settings) return;
    if (!Number.isInteger(n) || n < 30 || n > 36500) { setError(a.retentionInvalid); setSaved(false); return; }
    void save({ ...settings, auditRetentionDays: n });
  };
  return (
    <>
      <Head title={a.nav.security} sub={a.subs.security} />
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
      {saved && !error ? <p role="status" className="ms-set-saved">{a.saved}</p> : null}
      {settings === null ? (error ? null : <Spinner size={16} />) : (
        <Card className="ms-set-card" data-enter>
          <Row title={a.requireTotp}>
            <Toggle on={settings.requireTotp} label={a.requireTotp} onChange={(on) => void save({ ...settings, requireTotp: on })} />
          </Row>
          <Row title={a.retentionRow}>
            <form className="ms-set-inline" onSubmit={saveDays}>
              <Input className="ms-admin-days" inputMode="numeric" aria-label={a.retention} value={days} onChange={(e) => { setDays(e.target.value); setSaved(false); }} />
              <span>{a.days}</span>
              <Button type="submit" size="sm" aria-label={a.saveRetention}>{t.common.save}</Button>
            </form>
          </Row>
        </Card>
      )}
    </>
  );
}
