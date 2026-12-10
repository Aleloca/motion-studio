import { useState, type FormEvent } from 'react';
import { useT } from '../i18n.tsx';
import { Button, Input } from '../ui/index.ts';
import { PlatformError, login, logout, submitTotp, useSession } from './session.ts';
import './platform.css';

/** Sign-in: email and password, then the 6-digit code when the account has two-step verification. */
export function SignIn({ notice, startAtCode = false }: { notice?: string; startAtCode?: boolean }) {
  const p = useT().web.platform;
  const { refresh } = useSession();
  const [step, setStep] = useState<'password' | 'code'>(startAtCode ? 'code' : 'password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const fail = (e: unknown) => {
    const s = p.signIn;
    const code = e instanceof PlatformError ? e.code : undefined;
    const limited = code === 'rate-limited' || (e instanceof PlatformError && e.status === 429 && code !== 'locked');
    setError(
      code === 'bad-credentials' ? s.badCredentials
        : code === 'bad-totp' ? s.badCode
        : code === 'locked' ? s.locked
        : code === 'disabled' ? s.disabled
        : limited ? s.rateLimited
        : s.failed,
    );
  };
  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await work(); } catch (e) { fail(e); } finally { setBusy(false); }
  };
  const onPassword = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const r = await login(email.trim(), password);
      if (r.next === 'totp') { setStep('code'); setCode(''); } else refresh();
    });
  };
  const onCode = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => { await submitTotp(code.trim()); refresh(); });
  };

  return (
    <main className="ms-platform-page">
      <section className="ms-card ms-platform-card">
        {step === 'password' ? (
          <form onSubmit={onPassword} className="ms-platform-form">
            <h1>{p.signIn.title}</h1>
            {notice ? <p role="status" className="ms-platform-note">{notice}</p> : null}
            <label>{p.signIn.email}<Input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
            <label>{p.signIn.password}<Input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
            {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
            <Button type="submit" variant="ink" loading={busy}>{p.signIn.submit}</Button>
          </form>
        ) : (
          <form onSubmit={onCode} className="ms-platform-form">
            <h1>{p.signIn.codeTitle}</h1>
            <p>{p.signIn.codeHelp}</p>
            <label>{p.signIn.code}<Input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required autoFocus value={code} onChange={(e) => setCode(e.target.value)} /></label>
            {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
            <Button type="submit" variant="ink" loading={busy}>{p.signIn.verify}</Button>
            <Button variant="ghost" onClick={() => { void logout().catch(() => undefined).then(() => { setStep('password'); setError(null); }); }}>{p.signIn.useAnother}</Button>
          </form>
        )}
      </section>
    </main>
  );
}
