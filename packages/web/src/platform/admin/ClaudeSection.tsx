import type { ClaudeAccountKind, ClaudeAccountView, WorkspaceClaudeAccount, WorkspaceView } from '@motion-studio/shared';
import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { useT } from '../../i18n.tsx';
import { Head, Row } from '../../screens/common.tsx';
import { Button, Card, Empty, Icon, Input, Modal, Pill, Select, Spinner, type SelectOption } from '../../ui/index.ts';
import { ClaudeStatus, useConfirm, useErrorText, WithCode } from '../common.tsx';
import { call, PlatformError } from '../session.ts';
import { NameDialog } from './NameDialog.tsx';
import { RowMenu } from './RowMenu.tsx';
import { useList } from './shared.ts';

/** A refused token comes with the server's reason (in the server's language); anything else is explained here. */
function useExplain() {
  const errorText = useErrorText();
  return (err: unknown) => (err instanceof PlatformError && err.code === 'claude-token-invalid' ? err.message : errorText(err));
}

/**
 * «Account Claude», the only place the server's Claude accounts are created or changed. One row per account (kind,
 * status, runs, the workspaces that use it) with rename and token replacement in dialogs and delete (confirmed) in its
 * "⋯" menu; «Aggiungi account» in the head adds one with a token verified by the server; a second card orders each
 * workspace's accounts. A token typed here is sent once and its field is emptied; the server never sends it back.
 */
export function ClaudeSection() {
  const t = useT();
  const a = t.web.platform.admin;
  const p = a.claude;
  const errorText = useErrorText();
  const confirm = useConfirm();
  const accounts = useList<ClaudeAccountView>('/api/admin/claude-accounts');
  const workspaces = useList<WorkspaceView>('/api/admin/workspaces');
  const [assigned, setAssigned] = useState<Record<string, WorkspaceClaudeAccount[]>>({});
  const [adding, setAdding] = useState(false);
  // The account of the rename or token dialog stays set while its dialog closes (the exit animation still shows it).
  const [target, setTarget] = useState<{ account: ClaudeAccountView; what: 'rename' | 'token' } | null>(null);
  const [targetOpen, setTargetOpen] = useState(false);
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // A token being verified: its dialog cannot be dismissed, so the answer is not lost.
  const [busy, setBusy] = useState(false);
  const explain = useExplain();
  const wsList = workspaces.list;
  const loadAssigned = useCallback(() => {
    for (const w of wsList ?? []) {
      call<WorkspaceClaudeAccount[]>('GET', `/api/w/${encodeURIComponent(w.id)}/claude-accounts`)
        .then((l) => setAssigned((x) => ({ ...x, [w.id]: Array.isArray(l) ? l : [] }))).catch(() => {});
    }
  }, [wsList]);
  useEffect(loadAssigned, [loadAssigned]);
  /** A change made in the section: its refusal is shown in the section. */
  const act = async (run: () => Promise<unknown>) => {
    setError(null); setSaved(false);
    try { await run(); setSaved(true); } catch (err) { setError(explain(err)); }
    accounts.reload();
  };
  /** A change made in a dialog: a refusal is thrown back to the dialog, which shows it and stays open. */
  const done = () => { setError(null); setSaved(true); accounts.reload(); };
  /** Sends a token (a new account or a replacement); the accounts are read again whatever the answer. */
  const verify = async (run: () => Promise<unknown>, close: () => void) => {
    setSaved(false); setBusy(true);
    try { await run(); close(); setError(null); setSaved(true); }
    finally { setBusy(false); accounts.reload(); }
  };
  const add = (label: string, kind: ClaudeAccountKind, secret: string) =>
    verify(() => call('POST', '/api/admin/claude-accounts', { label, kind, secret }), () => setAdding(false));
  const rename = async (acc: ClaudeAccountView, label: string) => {
    setSaved(false);
    await call('PATCH', `/api/admin/claude-accounts/${encodeURIComponent(acc.id)}`, { label });
    setTargetOpen(false);
    done();
    loadAssigned();
  };
  const replace = (acc: ClaudeAccountView, secret: string) =>
    verify(() => call('PATCH', `/api/admin/claude-accounts/${encodeURIComponent(acc.id)}`, { secret }), () => setTargetOpen(false));
  const remove = (acc: ClaudeAccountView) => confirm.ask(p.removeConfirm({ name: acc.label }), () => void act(async () => {
    await call('DELETE', `/api/admin/claude-accounts/${encodeURIComponent(acc.id)}`);
    loadAssigned();
  }));
  const assign = (w: WorkspaceView, ids: string[]) => void act(async () => {
    const list = await call<WorkspaceClaudeAccount[]>('PUT', `/api/admin/workspaces/${encodeURIComponent(w.id)}/claude-accounts`, { accountIds: ids });
    setAssigned((x) => ({ ...x, [w.id]: list }));
    setPicks((x) => ({ ...x, [w.id]: '' }));
  });
  const openFor = (account: ClaudeAccountView, what: 'rename' | 'token') => { setTarget({ account, what }); setTargetOpen(true); };
  // «Usato da»: the workspaces whose assigned accounts include this one, in the workspaces' order.
  const usedBy = (id: string) => (wsList ?? []).filter((w) => (assigned[w.id] ?? []).some((x) => x.id === id)).map((w) => w.name);
  const orderTitle = useId();
  return (
    <>
      <Head title={a.nav.claude} sub={a.subs.claude}>
        <Button variant="ink" onClick={() => setAdding(true)}><Icon name="plus" size={14} />{p.add}</Button>
      </Head>
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
      {saved && !error ? <p role="status" className="ms-set-saved">{p.saved}</p> : null}
      {confirm.node}
      {accounts.list === null ? (accounts.error ? <p role="alert" className="ms-platform-error">{errorText(accounts.error)}</p> : <Spinner size={16} />) : (
        <Card className="ms-set-card" data-enter>
          {accounts.list.length === 0 ? <Empty icon="key" title={p.empty} /> : accounts.list.map((acc) => {
            const users = usedBy(acc.id);
            return (
              <Row
                key={acc.id}
                title={acc.label}
                sub={(
                  <span className="ms-admin-sub">
                    <Pill>{p.kinds[acc.kind]}</Pill>
                    <ClaudeStatus status={acc.status} limitedUntil={acc.limitedUntil} lastError={acc.lastError} />
                    {acc.running > 0 ? <span>{p.running({ count: acc.running })}</span> : null}
                    {users.length > 0 ? <span className="ms-admin-usedby">{p.usedBy({ names: users.join(', ') })}</span> : null}
                  </span>
                )}
              >
                <RowMenu
                  name={acc.label}
                  items={[
                    { label: a.renameItem, ariaLabel: p.rename({ name: acc.label }), onSelect: () => openFor(acc, 'rename') },
                    { label: p.replaceTokenItem, ariaLabel: p.replaceToken({ name: acc.label }), onSelect: () => openFor(acc, 'token') },
                    { label: p.removeItem, ariaLabel: p.remove({ name: acc.label }), danger: true, onSelect: () => remove(acc) },
                  ]}
                />
              </Row>
            );
          })}
        </Card>
      )}
      {(wsList ?? []).length > 0 && (accounts.list ?? []).length > 0 ? (
        <Card className="ms-set-card" data-enter role="region" aria-labelledby={orderTitle}>
          <div className="ms-set-cardhead">
            <b id={orderTitle}>{p.assignTitle}</b>
            <span className="ms-set-sub ms-set-small">{p.assignHint}</span>
          </div>
          {(wsList ?? []).map((w) => {
            const mine = assigned[w.id] ?? [];
            const ids = mine.map((x) => x.id);
            const free = (accounts.list ?? []).filter((x) => !ids.includes(x.id));
            const pick = picks[w.id] ?? '';
            return (
              <Row key={w.id} title={w.name}>
                <div className="ms-admin-order">
                  {mine.length === 0 ? <span className="ms-admin-none">{p.noneAssigned}</span> : (
                    <ol className="ms-admin-chips">
                      {mine.map((x, i) => (
                        <li key={x.id} className="ms-admin-chip">
                          <span title={x.label}>{x.label}</span>
                          {i > 0 ? (
                            <Button variant="ghost" size="sm" aria-label={p.moveUp({ account: x.label, workspace: w.name })} onClick={() => assign(w, [...ids.slice(0, i - 1), x.id, ids[i - 1]!, ...ids.slice(i + 1)])}>
                              {p.moveUpShort}
                            </Button>
                          ) : null}
                          <Button variant="ghost" size="sm" aria-label={p.unassign({ account: x.label, workspace: w.name })} onClick={() => assign(w, ids.filter((id) => id !== x.id))}>
                            {p.unassignShort}
                          </Button>
                        </li>
                      ))}
                    </ol>
                  )}
                  {free.length > 0 ? (
                    <span className="ms-set-inline">
                      <Select label={p.addTo({ workspace: w.name })} value={pick} options={[{ value: '', label: p.chooseAccount }, ...free.map((x) => ({ value: x.id, label: x.label }))]} onChange={(v) => setPicks((x) => ({ ...x, [w.id]: v }))} />
                      <Button size="sm" disabled={!pick} aria-label={p.assign({ workspace: w.name })} onClick={() => assign(w, [...ids, pick])}>{p.assignShort}</Button>
                    </span>
                  ) : null}
                </div>
              </Row>
            );
          })}
        </Card>
      ) : null}
      <Modal open={adding} onClose={() => setAdding(false)} label={p.add} width={460} dismissible={!busy}>
        <AddDialog onSubmit={add} onCancel={() => setAdding(false)} />
      </Modal>
      <Modal
        open={targetOpen && target !== null}
        onClose={() => setTargetOpen(false)}
        label={target ? (target.what === 'rename' ? p.rename({ name: target.account.label }) : p.replaceToken({ name: target.account.label })) : p.title}
        width={420}
        dismissible={!busy}
      >
        {target?.what === 'rename' ? (
          <NameDialog
            key={target.account.id}
            title={p.rename({ name: target.account.label })}
            inputLabel={p.nameOf({ name: target.account.label })}
            initial={target.account.label}
            submit={t.common.save}
            submitLabel={p.rename({ name: target.account.label })}
            onSubmit={(label) => rename(target.account, label)}
            onCancel={() => setTargetOpen(false)}
          />
        ) : target?.what === 'token' ? (
          <TokenDialog key={target.account.id} account={target.account} onSubmit={(secret) => replace(target.account, secret)} onCancel={() => setTargetOpen(false)} />
        ) : null}
      </Modal>
    </>
  );
}

/** A token field (inside its label): never filled back, emptied after every sending. */
function TokenInput({ value, onChange, autoFocus }: { value: string; onChange(v: string): void; autoFocus?: boolean }) {
  return (
    <Input
      type="password" autoComplete="new-password" spellCheck={false} required autoFocus={autoFocus}
      value={value} onChange={(e) => onChange(e.target.value)}
    />
  );
}

/** «Aggiungi account»: name, kind and token. Mounted only while open, so it starts empty each time. */
function AddDialog({ onSubmit, onCancel }: { onSubmit(label: string, kind: ClaudeAccountKind, secret: string): Promise<void>; onCancel(): void }) {
  const t = useT();
  const p = t.web.platform.admin.claude;
  const explain = useExplain();
  const [label, setLabel] = useState('');
  const [kind, setKind] = useState<ClaudeAccountKind>('oauth-token');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const kinds: SelectOption<ClaudeAccountKind>[] = [{ value: 'oauth-token', label: p.kinds['oauth-token'] }, { value: 'api-key', label: p.kinds['api-key'] }];
  const send = async (e: FormEvent) => {
    e.preventDefault();
    const secret = token;
    setToken('');
    setBusy(true); setError(null);
    try { await onSubmit(label.trim(), kind, secret); } catch (err) { setError(explain(err)); setBusy(false); }
  };
  return (
    <form className="ms-admin-dialog" onSubmit={(e) => void send(e)}>
      <h2>{p.add}</h2>
      <label className="ms-pf-field">{p.name}<Input required autoFocus value={label} onChange={(e) => setLabel(e.target.value)} /></label>
      <div className="ms-pf-field"><span>{p.kind}</span><Select label={p.kind} value={kind} options={kinds} onChange={(v) => setKind(v)} /></div>
      <label className="ms-pf-field">{p.token}<TokenInput value={token} onChange={setToken} /></label>
      <p className="ms-platform-note"><WithCode text={p.tokenHint} /></p>
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
      <div className="ms-admin-dialog-actions">
        <Button variant="ghost" onClick={onCancel} disabled={busy}>{t.common.cancel}</Button>
        <Button type="submit" variant="ink" loading={busy} disabled={!label.trim() || !token.trim()}>{busy ? p.checking : p.add}</Button>
      </div>
    </form>
  );
}

/** «Sostituisci il token»: the new token only (the old one is never shown). */
function TokenDialog({ account, onSubmit, onCancel }: { account: ClaudeAccountView; onSubmit(secret: string): Promise<void>; onCancel(): void }) {
  const t = useT();
  const p = t.web.platform.admin.claude;
  const explain = useExplain();
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async (e: FormEvent) => {
    e.preventDefault();
    const secret = token;
    setToken('');
    setBusy(true); setError(null);
    try { await onSubmit(secret); } catch (err) { setError(explain(err)); setBusy(false); }
  };
  return (
    <form className="ms-admin-dialog" onSubmit={(e) => void send(e)}>
      <h2>{p.replaceToken({ name: account.label })}</h2>
      <label className="ms-pf-field">{p.newToken({ name: account.label })}<TokenInput value={token} onChange={setToken} autoFocus /></label>
      <p className="ms-platform-note"><WithCode text={p.tokenHint} /></p>
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
      <div className="ms-admin-dialog-actions">
        <Button variant="ghost" onClick={onCancel} disabled={busy}>{t.common.cancel}</Button>
        <Button type="submit" variant="ink" loading={busy} disabled={!token.trim()} aria-label={p.replaceToken({ name: account.label })}>{busy ? p.checking : t.common.save}</Button>
      </div>
    </form>
  );
}
