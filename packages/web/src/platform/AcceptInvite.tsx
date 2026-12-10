import { useEffect, useState, type FormEvent } from 'react';
import { useT } from '../i18n.tsx';
import { Button, Input, Spinner } from '../ui/index.ts';
import { PlatformError, acceptInvite, inviteInfo, useSession } from './session.ts';
import { SignIn } from './SignIn.tsx';
import './platform.css';

/** `/invite/:token`: the invited person picks a name and a password; an existing account is sent to sign in. */
export function AcceptInvite({ token }: { token: string }) {
  const p = useT().web.platform;
  const { refresh } = useSession();
  const [info, setInfo] = useState<{ email: string; workspaceName: string | null } | 'invalid' | null>(null);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [existing, setExisting] = useState(false);

  useEffect(() => {
    let stale = false;
    inviteInfo(token).then((i) => { if (!stale) setInfo(i); }).catch(() => { if (!stale) setInfo('invalid'); });
    return () => { stale = true; };
  }, [token]);

  if (existing) return <SignIn notice={p.signIn.invited} />;
  if (info === null) return <main className="ms-platform-page"><Spinner size={18} /><span className="ms-platform-note">{p.invite.checking}</span></main>;
  if (info === 'invalid') return <main className="ms-platform-page"><p role="alert" className="ms-platform-error">{p.invite.invalid}</p></main>;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (password !== repeat) { setError(p.invite.mismatch); return; }
    setBusy(true); setError(null);
    try {
      const r = await acceptInvite(token, name.trim(), password);
      if (r.next === 'login') setExisting(true); else refresh();
    } catch (err) {
      const code = err instanceof PlatformError ? err.code : undefined;
      setError(code === 'password-weak' ? p.invite.weak : code === 'invite-invalid' ? p.invite.invalid : p.invite.failed);
    } finally { setBusy(false); }
  };

  return (
    <main className="ms-platform-page">
      <section className="ms-card ms-platform-card">
        <form onSubmit={(e) => void submit(e)} className="ms-platform-form">
          <h1>{p.invite.title}</h1>
          <p>{info.workspaceName ? p.invite.forWorkspace({ workspace: info.workspaceName, email: info.email }) : p.invite.forServer({ email: info.email })}</p>
          <label>{p.invite.name}<Input autoComplete="name" required value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label>{p.invite.password}<Input type="password" autoComplete="new-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
          <label>{p.invite.repeat}<Input type="password" autoComplete="new-password" required value={repeat} onChange={(e) => setRepeat(e.target.value)} /></label>
          {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
          <Button type="submit" variant="ink" loading={busy}>{p.invite.submit}</Button>
        </form>
      </section>
    </main>
  );
}
