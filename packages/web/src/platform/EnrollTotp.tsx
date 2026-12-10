import { useState, type FormEvent } from 'react';
import { useT } from '../i18n.tsx';
import { Button, Input } from '../ui/index.ts';
import { QrCode } from './QrCode.tsx';
import { PlatformError, beginTotp, confirmTotp, useSession } from './session.ts';
import './platform.css';

/**
 * Forced enrolment of two-step verification (`mustEnrollTotp`): the password again (the server starts no enrolment without
 * it, even right after the sign-in), then the QR of the otpauth link and a code to confirm.
 */
export function EnrollTotp() {
  const p = useT().web.platform;
  const { refresh } = useSession();
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // `begin` issues a new secret each time: one request at a time (the button is busy meanwhile).
  const start = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setError(null);
    try { setSetup(await beginTotp(password)); setPassword(''); }
    catch (err) { setError(err instanceof PlatformError && err.code === 'bad-credentials' ? p.enroll.badPassword : p.enroll.failed); }
    finally { setBusy(false); }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try { await confirmTotp(code.trim()); refresh(); }
    catch (err) { setError(err instanceof PlatformError && err.code === 'bad-totp' ? p.signIn.badCode : p.enroll.failed); }
    finally { setBusy(false); }
  };

  if (!setup) {
    return (
      <main className="ms-platform-page">
        <section className="ms-card ms-platform-card">
          <form onSubmit={(e) => void start(e)} className="ms-platform-form">
            <h1>{p.enroll.title}</h1>
            <p>{p.enroll.intro}</p>
            <p>{p.enroll.passwordHelp}</p>
            <label>{p.enroll.password}<Input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
            {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
            <Button type="submit" variant="ink" loading={busy} disabled={!password}>{p.enroll.start}</Button>
          </form>
        </section>
      </main>
    );
  }
  return (
    <main className="ms-platform-page">
      <section className="ms-card ms-platform-card">
        <form onSubmit={(e) => void submit(e)} className="ms-platform-form">
          <h1>{p.enroll.title}</h1>
          <p>{p.enroll.intro}</p>
          <QrCode text={setup.uri} label={p.enroll.qrLabel} />
          <p>{p.enroll.secret}: <code className="ms-platform-secret">{setup.secret}</code></p>
          <a href={setup.uri}>{p.enroll.openLink}</a>
          <label>{p.enroll.code}<Input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value)} /></label>
          {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
          <Button type="submit" variant="ink" loading={busy}>{p.enroll.confirm}</Button>
        </form>
      </section>
    </main>
  );
}
