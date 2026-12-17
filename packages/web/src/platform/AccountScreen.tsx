import type { McpConnectionView, PluginTokenView } from '@motion-studio/shared';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { formatDateTime, useLocale, useT } from '../i18n.tsx';
import { Button, Input } from '../ui/index.ts';
import { Page, Section, useConfirm, useErrorText } from './common.tsx';
import { QrCode } from './QrCode.tsx';
import { PlatformError, beginTotp, call, confirmTotp, listConnections, listPluginTokens, revokeConnection, revokePluginToken, useSession } from './session.ts';

type Note = { ok: boolean; text: string } | null;
const Notice = ({ note }: { note: Note }) => (note ? <p role={note.ok ? 'status' : 'alert'} className={note.ok ? 'ms-platform-note' : 'ms-platform-error'}>{note.text}</p> : null);

/** `#/account`: name, password, and two-step verification (QR to enable, password + code to disable). */
export function AccountScreen() {
  const p = useT().web.platform;
  const { me } = useSession();
  if (!me) return null;
  return (
    <Page title={p.account.title}>
      <ProfileSection />
      <PasswordSection />
      <TotpSection />
      <ConnectionsSection />
      <PluginTokensSection />
    </Page>
  );
}

function ProfileSection() {
  const p = useT().web.platform;
  const errorText = useErrorText();
  const { me, refresh } = useSession();
  const [name, setName] = useState(me?.user.name ?? '');
  const [note, setNote] = useState<Note>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try { await call('PUT', '/api/account/profile', { name: name.trim() }); setNote({ ok: true, text: p.account.saved }); refresh(); }
    catch (err) { setNote({ ok: false, text: errorText(err) }); }
  };
  return (
    <Section title={p.account.profile}>
      <form className="ms-pf-form" onSubmit={(e) => void submit(e)}>
        <label>{p.account.name}<Input required value={name} onChange={(e) => setName(e.target.value)} /></label>
        <Button type="submit" variant="ink">{p.account.saveName}</Button>
        <Notice note={note} />
      </form>
    </Section>
  );
}

function PasswordSection() {
  const p = useT().web.platform;
  const errorText = useErrorText();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [note, setNote] = useState<Note>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await call('PUT', '/api/account/password', { current, next });
      setCurrent(''); setNext(''); setNote({ ok: true, text: p.account.passwordChanged });
    } catch (err) { setNote({ ok: false, text: errorText(err, { 'bad-credentials': p.account.badPassword, 'password-weak': p.account.weakPassword }) }); }
  };
  return (
    <Section title={p.account.password}>
      <form className="ms-pf-form" onSubmit={(e) => void submit(e)}>
        <label>{p.account.current}<Input type="password" autoComplete="current-password" required value={current} onChange={(e) => setCurrent(e.target.value)} /></label>
        <label>{p.account.next}<Input type="password" autoComplete="new-password" required value={next} onChange={(e) => setNext(e.target.value)} /></label>
        <Button type="submit" variant="ink">{p.account.changePassword}</Button>
        <Notice note={note} />
      </form>
    </Section>
  );
}

function TotpSection() {
  const p = useT().web.platform;
  const { me } = useSession();
  return (
    <Section title={p.account.twoFactor}>
      <p className="ms-platform-note">{me?.user.totpEnabled ? p.account.twoFactorOn : p.account.twoFactorOff}</p>
      {me?.user.totpEnabled ? <DisableTotp /> : <EnableTotp />}
    </Section>
  );
}

function EnableTotp() {
  const p = useT().web.platform;
  const errorText = useErrorText();
  const { refresh } = useSession();
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [note, setNote] = useState<Note>(null);
  // `begin` issues a new secret each time: never twice at once. It needs the current password again.
  const asking = useRef(false);
  const begin = async (e: FormEvent) => {
    e.preventDefault();
    if (asking.current) return;
    asking.current = true;
    try { setSetup(await beginTotp(password)); setPassword(''); setNote(null); }
    catch (err) {
      // Already on (another tab): the session says so, and the screen shows the enabled state.
      if (err instanceof PlatformError && err.code === 'totp-already-enabled') refresh();
      else setNote({ ok: false, text: errorText(err, { 'bad-credentials': p.account.badPassword }) });
    }
    finally { asking.current = false; }
  };
  const confirm = async (e: FormEvent) => {
    e.preventDefault();
    try { await confirmTotp(code.trim()); setSetup(null); setCode(''); refresh(); }
    catch (err) { setNote({ ok: false, text: errorText(err, err instanceof PlatformError && err.code === 'bad-totp' ? { 'bad-totp': p.account.badCode } : {}) }); }
  };
  if (!setup) {
    return (
      <form className="ms-pf-form" onSubmit={(e) => void begin(e)}>
        <p className="ms-platform-note">{p.account.enableHelp}</p>
        <label>{p.account.password}<Input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        <Button type="submit" variant="ink">{p.account.enable}</Button>
        <Notice note={note} />
      </form>
    );
  }
  return (
    <form className="ms-pf-form" onSubmit={(e) => void confirm(e)}>
      <QrCode text={setup.uri} label={p.account.qrLabel} />
      <p>{p.account.secret}: <code className="ms-platform-secret">{setup.secret}</code></p>
      <label>{p.account.code}<Input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value)} /></label>
      <Button type="submit" variant="ink">{p.account.confirm}</Button>
      <Notice note={note} />
    </form>
  );
}

function DisableTotp() {
  const p = useT().web.platform;
  const errorText = useErrorText();
  const { refresh } = useSession();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [note, setNote] = useState<Note>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try { await call('POST', '/api/account/totp/disable', { password, code: code.trim() }); refresh(); }
    catch (err) { setNote({ ok: false, text: errorText(err, { '2fa-required': p.account.required, 'bad-credentials': p.account.badPassword, 'bad-totp': p.account.badCode }) }); }
  };
  return (
    <form className="ms-pf-form" onSubmit={(e) => void submit(e)}>
      <label>{p.account.password}<Input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
      <label>{p.account.code}<Input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value)} /></label>
      <Button type="submit" variant="danger">{p.account.disable}</Button>
      <Notice note={note} />
    </form>
  );
}

/** The computers a person connected with Claude Code (plugin tokens): name, last use, expiry, and Revoke. */
function PluginTokensSection() {
  const p = useT().web.platform.account;
  const locale = useLocale();
  const errorText = useErrorText();
  const [tokens, setTokens] = useState<PluginTokenView[] | null>(null);
  const [note, setNote] = useState<Note>(null);
  useEffect(() => {
    let live = true;
    // A list that cannot be read shows nothing (not "no computer"); the rest of the page is unaffected.
    listPluginTokens().then((t) => { if (live) setTokens(t); }, () => undefined);
    return () => { live = false; };
  }, []);
  const revoke = async (id: string) => {
    try { await revokePluginToken(id); setTokens((old) => (old ?? []).filter((t) => t.id !== id)); setNote(null); }
    catch (err) { setNote({ ok: false, text: errorText(err) }); }
  };
  const when = (ms: number) => formatDateTime(locale, new Date(ms).toISOString());
  return (
    <Section title={p.computers}>
      {tokens && tokens.length === 0 ? <p className="ms-platform-note">{p.computersEmpty}</p> : null}
      <ul className="ms-pf-list">
        {(tokens ?? []).map((t) => (
          <li key={t.id}>
            <strong>{t.name}</strong>{' '}
            <span className="ms-platform-note">{t.lastUsedAt === null ? p.neverUsed : p.lastUsed({ when: when(t.lastUsedAt) })} · {p.expires({ when: when(t.expiresAt) })}</span>{' '}
            <Button variant="danger" onClick={() => void revoke(t.id)}>{p.revoke}</Button>
          </li>
        ))}
      </ul>
      <Notice note={note} />
    </Section>
  );
}

/** The apps connected over the remote endpoint (claude.ai, the Claude apps, Claude Code): how to add one, and Disconnect. */
function ConnectionsSection() {
  const p = useT().web.platform.account;
  const locale = useLocale();
  const errorText = useErrorText();
  const confirm = useConfirm();
  const [items, setItems] = useState<McpConnectionView[] | null>(null);
  const [note, setNote] = useState<Note>(null);
  useEffect(() => {
    let live = true;
    listConnections().then((c) => { if (live) setItems(c); }, () => undefined);
    return () => { live = false; };
  }, []);
  const disconnect = async (id: string) => {
    try { await revokeConnection(id); setItems((old) => (old ?? []).filter((c) => c.id !== id)); setNote(null); }
    catch (err) { setNote({ ok: false, text: errorText(err) }); }
  };
  const when = (ms: number) => formatDateTime(locale, new Date(ms).toISOString());
  const url = `${location.origin}/mcp`;
  return (
    <Section title={p.connections}>
      <p className="ms-platform-note">{p.connectHelp}</p>
      <p><code>{url}</code></p>
      <p className="ms-platform-note">{p.connectHelpCode}</p>
      <p><code>{`claude mcp add --transport http motion-studio ${url}`}</code></p>
      {items && items.length === 0 ? <p className="ms-platform-note">{p.connectionsEmpty}</p> : null}
      <ul className="ms-pf-list">
        {(items ?? []).map((c) => (
          <li key={c.id}>
            <strong>{c.clientName}</strong>{' '}
            <span className="ms-platform-note">{c.lastUsedAt === null ? p.neverUsed : p.lastUsed({ when: when(c.lastUsedAt) })}</span>{' '}
            <Button variant="danger" onClick={() => confirm.ask(p.disconnectConfirm({ name: c.clientName }), () => void disconnect(c.id))}>{p.disconnect}</Button>
          </li>
        ))}
      </ul>
      <Notice note={note} />
      {confirm.node}
    </Section>
  );
}
