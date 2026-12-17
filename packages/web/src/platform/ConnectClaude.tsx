import { useEffect, useState, type FormEvent } from 'react';
import { useT } from '../i18n.tsx';
import { Button, Input } from '../ui/index.ts';
import { useErrorText } from './common.tsx';
import { PlatformError, authorizeConnector, authorizePlugin, connectorClient, nav, useSession } from './session.ts';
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

/** The plugin's own client id; a link without a client id is the plugin's too. */
const PLUGIN_CLIENT_ID = 'motion-studio-mcp';

/** What a connector's consent link carries (claude.ai, the Claude apps, Claude Code); null when a field is missing. */
function readConnectorRequest(query: string): { clientId: string; redirectUri: string; codeChallenge: string; state: string; resource?: string } | null {
  const q = new URLSearchParams(query);
  const clientId = q.get('client_id') ?? '';
  const redirectUri = q.get('redirect_uri') ?? '';
  const codeChallenge = q.get('code_challenge') ?? '';
  const state = q.get('state') ?? '';
  const resource = q.get('resource') ?? undefined;
  if (!clientId || !redirectUri || !codeChallenge) return null;
  return { clientId, redirectUri, codeChallenge, state, ...(resource ? { resource } : {}) };
}

/**
 * `#/connect?…`: with a `client_id` that is not the plugin's, a connector asks to work as the signed-in person
 * (spec §5.2); otherwise the local Claude Code plugin does. The two share the screen and the fresh-code rule.
 */
export function ConnectClaude({ query }: { query: string }) {
  const id = new URLSearchParams(query).get('client_id');
  return id && id !== PLUGIN_CLIENT_ID ? <ConnectConnector query={query} /> : <ConnectPlugin query={query} />;
}

const Shell = ({ children }: { children: React.ReactNode }) => (
  <main className="ms-platform-page">
    <section className="ms-card ms-platform-card ms-platform-form">{children}</section>
  </main>
);

/** The connector's consent: its name and the redirect host come from the server, never from the link. */
function ConnectConnector({ query }: { query: string }) {
  const p = useT().web.platform.connect;
  const errorText = useErrorText();
  const { me } = useSession();
  const request = readConnectorRequest(query);
  const [client, setClient] = useState<{ name: string; redirectHost: string } | 'unknown' | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const totp = me?.user.totpEnabled === true;
  useEffect(() => {
    if (!request || !totp) return;
    let live = true;
    connectorClient(request.clientId, request.redirectUri).then((c) => { if (live) setClient(c); }, () => { if (live) setClient('unknown'); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.clientId, request?.redirectUri, totp]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!request || busy) return;
    setBusy(true); setError(null);
    try {
      const { redirect } = await authorizeConnector({ ...request, code: code.trim() });
      nav.assign(redirect);
    } catch (err) {
      setError(errorText(err, { 'bad-totp': p.badCode, 'invalid-redirect': p.unknownClient, 'totp-required': p.needTotp }));
      setBusy(false);
    }
  };

  let body;
  if (!request) body = <p role="alert" className="ms-platform-error">{p.invalid}</p>;
  else if (!totp) body = <p role="status">{p.needTotp} <a href="#/account">{p.openAccount}</a></p>;
  else if (client === 'unknown') body = <p role="alert" className="ms-platform-error">{p.unknownClient}</p>;
  else if (!client) body = <p role="status">{p.checking}</p>;
  else {
    body = (
      <form className="ms-pf-form" onSubmit={(e) => void submit(e)}>
        <h1>{p.connectorTitle}</h1>
        <p>{p.connectorWants({ name: client.name })}</p>
        <p className="ms-platform-note">{p.connectorReturns({ host: client.redirectHost })}</p>
        <label>{p.code}<Input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value)} /></label>
        <Button type="submit" variant="ink" disabled={busy}>{p.connect}</Button>
        {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
      </form>
    );
  }
  return <Shell>{body}</Shell>;
}

/**
 * The plugin's `#/connect?…`: a local Claude Code asks to work as the signed-in person. Needs 2FA on the account and a fresh code typed
 * here; on success the browser goes back to the plugin's loopback redirect.
 */
function ConnectPlugin({ query }: { query: string }) {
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
