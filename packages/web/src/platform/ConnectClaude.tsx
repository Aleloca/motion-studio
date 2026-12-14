import { useState, type FormEvent } from 'react';
import { useT } from '../i18n.tsx';
import { Button, Input } from '../ui/index.ts';
import { useErrorText } from './common.tsx';
import { PlatformError, authorizePlugin, nav, useSession } from './session.ts';
import './platform.css';

/**
 * The plugin's redirect rule, the same as the server's `isLoopbackRedirect` (packages/core/src/platform/plugin-tokens.ts):
 * `http:` on 127.0.0.1, localhost or [::1], an explicit port, the path `/callback`, no userinfo.
 */
export function isLoopbackRedirect(uri: string): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && u.port !== ''
    && u.pathname === '/callback' && u.username === '' && u.password === '';
}

/** What the consent link carries; null when a field is missing or the redirect is not a loopback one. */
function readRequest(query: string): { redirectUri: string; codeChallenge: string; state: string; clientName: string } | null {
  const q = new URLSearchParams(query);
  const redirectUri = q.get('redirect_uri') ?? '';
  const codeChallenge = q.get('code_challenge') ?? '';
  const state = q.get('state') ?? '';
  const clientName = (q.get('client_name') ?? '').trim();
  if (!redirectUri || !codeChallenge || !state || !clientName || !isLoopbackRedirect(redirectUri)) return null;
  return { redirectUri, codeChallenge, state, clientName };
}

/**
 * `#/connect?…`: a local Claude Code asks to work as the signed-in person. Needs 2FA on the account and a fresh code typed
 * here; on success the browser goes back to the plugin's loopback redirect.
 */
export function ConnectClaude({ query }: { query: string }) {
  const p = useT().web.platform.connect;
  const errorText = useErrorText();
  const { me } = useSession();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const request = readRequest(query);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!request || busy) return;
    setBusy(true); setError(null);
    try {
      const { redirect } = await authorizePlugin({ ...request, code: code.trim() });
      nav.assign(redirect);
    } catch (err) {
      const own = { 'bad-totp': p.badCode, 'invalid-redirect': p.invalid, 'totp-required': p.needTotp };
      setError(errorText(err, own));
      setBusy(false);
    }
  };

  let body;
  if (!request) body = <p role="alert" className="ms-platform-error">{p.invalid}</p>;
  else if (!me?.user.totpEnabled) body = <p role="status">{p.needTotp} <a href="#/account">{p.openAccount}</a></p>;
  else {
    body = (
      <form className="ms-pf-form" onSubmit={(e) => void submit(e)}>
        <h1>{p.title}</h1>
        <p>{p.wants({ name: request.clientName })}</p>
        <label>{p.code}<Input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value)} /></label>
        <Button type="submit" variant="ink" disabled={busy}>{p.connect}</Button>
        {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
      </form>
    );
  }
  return (
    <main className="ms-platform-page">
      <section className="ms-card ms-platform-card ms-platform-form">{body}</section>
    </main>
  );
}
