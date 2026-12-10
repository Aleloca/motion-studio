import type { CodebaseView, GitCredentialView } from '@motion-studio/shared';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useT } from '../i18n.tsx';
import { Button, Input, Pill, Spinner } from '../ui/index.ts';
import { Page, Section, useCanManage, useConfirm, useErrorText } from './common.tsx';
import { apiBase } from './base.ts';
import { PlatformError, call } from './session.ts';

/** How often a list with a codebase still syncing is asked again. */
const POLL_MS = 1500;

/** The workspace's codebases (`GET /api/w/:id/codebases`), asked again while one is syncing. */
export function useCodebases(): { codebases: CodebaseView[] | null; error: unknown; reload(): void } {
  const [codebases, setCodebases] = useState<CodebaseView[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const reload = useCallback(() => {
    call<CodebaseView[]>('GET', `${apiBase()}/codebases`).then((c) => { setCodebases(c); setError(null); }).catch(setError);
  }, []);
  useEffect(reload, [reload]);
  const syncing = codebases?.some((c) => c.status === 'syncing') ?? false;
  useEffect(() => {
    if (!syncing) return;
    const id = setTimeout(reload, POLL_MS);
    return () => clearTimeout(id);
  }, [syncing, codebases, reload]);
  return { codebases, error, reload };
}

/** The server's own message for a refusal the user can act on (bad URL, zip, size…); the generic text otherwise. */
function useExplain(): (err: unknown) => string {
  const errorText = useErrorText();
  return (err) => (err instanceof PlatformError && err.status >= 400 && err.status < 500 && err.status !== 403 && err.status !== 429 && err.message ? err.message : errorText(err));
}

/** `/w/<id>/#/settings/codebases`: every member sees the codebases; a workspace admin adds, refreshes and removes them. */
export function CodebasesScreen() {
  const p = useT().web.platform.codebases;
  const canManage = useCanManage();
  const { codebases, error, reload } = useCodebases();
  const explain = useExplain();
  const [credentials, setCredentials] = useState<GitCredentialView[]>([]);
  const loadCredentials = useCallback(() => {
    call<GitCredentialView[]>('GET', `${apiBase()}/git-credentials`).then(setCredentials).catch(() => undefined);
  }, []);
  useEffect(loadCredentials, [loadCredentials]);
  const confirm = useConfirm();
  const [problem, setProblem] = useState<string | null>(null);
  const act = async (run: () => Promise<unknown>) => {
    setProblem(null);
    try { await run(); } catch (err) { setProblem(explain(err)); }
    reload();
  };

  return (
    <Page title={p.title}>
      {confirm.node}
      {problem ? <p role="alert" className="ms-platform-error">{problem}</p> : null}
      <Section title={p.listTitle}>
        {!canManage ? <p className="ms-platform-note">{p.readOnly}</p> : null}
        {error ? <p role="alert" className="ms-platform-error">{explain(error)}</p> : null}
        {codebases === null ? (error ? null : <Spinner size={16} />) : codebases.length === 0 ? <p className="ms-platform-note">{p.empty}</p> : (
          <table className="ms-pf-table">
            <thead><tr><th>{p.name}</th><th>{p.source}</th><th>{p.status}</th><th /></tr></thead>
            <tbody>
              {codebases.map((c) => (
                <tr key={c.id}>
                  <td>{c.name}</td>
                  <td>{c.kind === 'git' ? `${c.url ?? ''}${c.ref ? ` @ ${c.ref}` : ''}` : p.zip}</td>
                  <td>
                    {c.status === 'syncing' ? <Pill spinner>{p.syncing}</Pill> : c.status === 'ready' ? <Pill tone="ok">{p.ready}</Pill> : <Pill tone="warn">{p.failed}</Pill>}
                    {c.status === 'error' && c.error ? <div role="note" className="ms-platform-error">{c.error}</div> : null}
                  </td>
                  <td>
                    {canManage ? (
                      <div className="ms-pf-actions">
                        {c.kind === 'git' ? <Button variant="ghost" disabled={c.status === 'syncing'} onClick={() => void act(() => call('POST', `${apiBase()}/codebases/${c.id}/refresh`))}>{p.refresh({ name: c.name })}</Button> : null}
                        <Button variant="ghost" onClick={() => confirm.ask(p.confirmRemove({ name: c.name }), () => void act(() => call('DELETE', `${apiBase()}/codebases/${c.id}`)))}>{p.remove({ name: c.name })}</Button>
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>
      {canManage ? (
        <>
          <Section title={p.addGit}><AddGit credentials={credentials} onDone={reload} /></Section>
          <Section title={p.addZip}><AddZip onDone={reload} /></Section>
        </>
      ) : null}
      <Section title={p.credentialsTitle}>
        <Credentials list={credentials} canManage={canManage} reload={loadCredentials} confirm={confirm} />
      </Section>
    </Page>
  );
}

const hostOfUrl = (raw: string): string | null => { try { return new URL(raw.trim()).hostname.toLowerCase() || null; } catch { return null; } };

function AddGit({ credentials, onDone }: { credentials: GitCredentialView[]; onDone(): void }) {
  const p = useT().web.platform.codebases;
  const explain = useExplain();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [ref, setRef] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const host = hostOfUrl(url);
  const cred = host ? credentials.find((c) => c.host === host) : undefined;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await call('POST', `${apiBase()}/codebases`, { kind: 'git', name: name.trim(), url: url.trim(), ...(ref.trim() ? { ref: ref.trim() } : {}) });
      setName(''); setUrl(''); setRef(''); onDone();
    } catch (err) { setError(explain(err)); }
    finally { setBusy(false); }
  };
  return (
    <form className="ms-pf-form" onSubmit={(e) => void submit(e)}>
      <label>{p.nameField}<Input value={name} required onChange={(e) => setName(e.target.value)} /></label>
      <label>{p.urlField}<Input value={url} required placeholder="https://github.com/org/repo.git" onChange={(e) => setUrl(e.target.value)} /></label>
      <label>{p.refField}<Input value={ref} onChange={(e) => setRef(e.target.value)} /></label>
      {cred ? <p className="ms-platform-note">{p.usesCredential({ host: cred.host, username: cred.username })}</p> : null}
      <Button type="submit" variant="ink" loading={busy}>{p.addGitSubmit}</Button>
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
    </form>
  );
}

function AddZip({ onDone }: { onDone(): void }) {
  const p = useT().web.platform.codebases;
  const explain = useExplain();
  const [name, setName] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!file) return;
    setBusy(true); setError(null);
    try {
      const form = new FormData();
      form.append('name', name.trim());
      form.append('file', file);
      // No content-type: the browser adds the multipart boundary itself.
      const res = await fetch(`${apiBase()}/codebases`, { method: 'POST', credentials: 'same-origin', body: form });
      const data = await res.json().catch(() => ({})) as { code?: unknown; error?: unknown };
      // A proxy's own 413 is not JSON: say it in words.
      if (!res.ok) throw new PlatformError(res.status, typeof data.error === 'string' ? data.error : res.status === 413 ? p.tooLarge : `HTTP ${res.status}`, typeof data.code === 'string' ? data.code : undefined);
      setName(''); setFile(null); if (input.current) input.current.value = '';
      onDone();
    } catch (err) { setError(explain(err)); }
    finally { setBusy(false); }
  };
  return (
    <form className="ms-pf-form" onSubmit={(e) => void submit(e)}>
      <label>{p.nameField}<Input value={name} required onChange={(e) => setName(e.target.value)} /></label>
      <label>{p.zipField}<input ref={input} type="file" accept=".zip,application/zip" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
      <p className="ms-platform-note">{p.zipHint}</p>
      <Button type="submit" variant="ink" loading={busy} disabled={!file}>{p.addZipSubmit}</Button>
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
    </form>
  );
}

function Credentials({ list, canManage, reload, confirm }: { list: GitCredentialView[]; canManage: boolean; reload(): void; confirm: ReturnType<typeof useConfirm> }) {
  const p = useT().web.platform.codebases;
  const explain = useExplain();
  const [host, setHost] = useState('');
  const [username, setUsername] = useState('');
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await call('PUT', `${apiBase()}/git-credentials/${encodeURIComponent(host.trim().toLowerCase())}`, { username: username.trim(), token: token.trim() });
      setHost(''); setUsername(''); setToken(''); reload();
    } catch (err) { setError(explain(err)); }
    finally { setBusy(false); }
  };
  const remove = async (c: GitCredentialView) => {
    setError(null);
    try { await call('DELETE', `${apiBase()}/git-credentials/${encodeURIComponent(c.host)}`); } catch (err) { setError(explain(err)); }
    reload();
  };
  return (
    <>
      <p className="ms-platform-note">{p.credentialsHelp}</p>
      {list.length === 0 ? <p className="ms-platform-note">{p.noCredentials}</p> : (
        <ul className="ms-pf-list">
          {list.map((c) => (
            <li key={c.host}>
              <span>{c.host} · {c.username}</span>
              {canManage ? <Button variant="ghost" onClick={() => confirm.ask(p.confirmRemoveCredential({ host: c.host }), () => void remove(c))}>{p.removeCredential({ host: c.host })}</Button> : null}
            </li>
          ))}
        </ul>
      )}
      {canManage ? (
        <form className="ms-pf-form" onSubmit={(e) => void save(e)}>
          <label>{p.hostField}<Input value={host} required placeholder="github.com" onChange={(e) => setHost(e.target.value)} /></label>
          <label>{p.usernameField}<Input value={username} required autoComplete="off" onChange={(e) => setUsername(e.target.value)} /></label>
          <label>{p.tokenField}<Input type="password" value={token} required autoComplete="new-password" onChange={(e) => setToken(e.target.value)} /></label>
          <Button type="submit" variant="ink" loading={busy}>{p.saveCredential}</Button>
        </form>
      ) : null}
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
    </>
  );
}
