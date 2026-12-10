import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useT } from '../i18n.tsx';
import { Button, Input, Spinner } from '../ui/index.ts';
import { QrCode } from './QrCode.tsx';
import { PlatformError, beginTotp, confirmTotp, useSession } from './session.ts';
import './platform.css';

/** Forced enrolment of two-step verification (`mustEnrollTotp`): the QR of the otpauth link, then a code to confirm. */
export function EnrollTotp() {
  const p = useT().web.platform;
  const { refresh } = useSession();
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // `begin` issues a new secret each time: ask once, also under StrictMode's double effect.
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    beginTotp().then(setSetup).catch(() => setError(p.enroll.failed));
  }, [p.enroll.failed]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try { await confirmTotp(code.trim()); refresh(); }
    catch (err) { setError(err instanceof PlatformError && err.code === 'bad-totp' ? p.signIn.badCode : p.enroll.failed); }
    finally { setBusy(false); }
  };

  return (
    <main className="ms-platform-page">
      <section className="ms-card ms-platform-card">
        <form onSubmit={(e) => void submit(e)} className="ms-platform-form">
          <h1>{p.enroll.title}</h1>
          <p>{p.enroll.intro}</p>
          {setup ? (
            <>
              <QrCode text={setup.uri} label={p.enroll.qrLabel} />
              <p>{p.enroll.secret}: <code className="ms-platform-secret">{setup.secret}</code></p>
              <a href={setup.uri}>{p.enroll.openLink}</a>
            </>
          ) : error ? null : <Spinner size={18} />}
          <label>{p.enroll.code}<Input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value)} /></label>
          {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
          <Button type="submit" variant="ink" loading={busy} disabled={!setup}>{p.enroll.confirm}</Button>
        </form>
      </section>
    </main>
  );
}
