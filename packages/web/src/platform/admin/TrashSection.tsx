import type { TrashedProjectView } from '@motion-studio/shared';
import { useState, type FormEvent } from 'react';
import { formatNumber, useLocale, useT } from '../../i18n.tsx';
import { formatBytes } from '../../screens/assets/model.ts';
import { Head, Row } from '../../screens/common.tsx';
import { Button, Card, Empty, Input, Modal, Spinner } from '../../ui/index.ts';
import { useConfirm, useErrorText } from '../common.tsx';
import { call, PlatformError } from '../session.ts';
import { RowMenu } from './RowMenu.tsx';
import { useList } from './shared.ts';

const DAY_MS = 86_400_000;

/**
 * «Cestino»: the deleted projects of every workspace, kept 30 days. Each row has «Ripristina» (disabled when its workspace
 * is gone) and «Elimina definitivamente», which asks for the project's name before it goes for good.
 */
export function TrashSection() {
  const a = useT().web.platform.admin;
  const x = a.trash;
  const locale = useLocale();
  const errorText = useErrorText();
  const confirm = useConfirm();
  const { list, error, reload, setError } = useList<TrashedProjectView>('/api/admin/trash');
  // The project being purged stays set while its dialog closes (the exit animation still shows it).
  const [purging, setPurging] = useState<TrashedProjectView | null>(null);
  const [purgeOpen, setPurgeOpen] = useState(false);
  // The result of the last restore or purge (the standalone administration has no toast stack).
  const [note, setNote] = useState<string | null>(null);
  const date = (at: number) => new Intl.DateTimeFormat(locale, { dateStyle: 'short' }).format(at);
  const detail = (err: unknown) => (err instanceof PlatformError ? err.message : errorText(err));
  const restore = async (p: TrashedProjectView) => {
    try {
      const out = await call<{ workspaceId: string; slug: string }>('POST', `/api/admin/trash/${encodeURIComponent(p.id)}/restore`);
      setError(null);
      setNote(out.slug === p.slug ? x.restored({ name: p.name }) : x.restoredAs({ name: p.name, slug: out.slug }));
    } catch (err) { setNote(null); setError(err); }
    reload();
  };
  const purge = async (p: TrashedProjectView) => {
    await call('DELETE', `/api/admin/trash/${encodeURIComponent(p.id)}`, { name: p.name });
    setPurgeOpen(false);
    setError(null);
    setNote(x.purged({ name: p.name }));
    reload();
  };
  return (
    <>
      <Head title={a.nav.trash} sub={a.subs.trash} />
      {confirm.node}
      {note && !error ? <p role="status" className="ms-platform-note">{note}</p> : null}
      {error ? <p role="alert" className="ms-platform-error">{detail(error)}</p> : null}
      {list === null ? (error ? null : <Spinner size={16} />) : (
        <Card className="ms-set-card" data-enter>
          {list.length === 0 ? <Empty icon="folder" title={x.empty} sub={x.emptySub} /> : list.map((p) => {
            // Whole days still ahead: kept through the 30th day after deletion, so a project deleted today shows 30, and on its
            // last day «scade oggi».
            const left = Math.max(0, Math.floor((p.expiresAt - Date.now()) / DAY_MS));
            return (
              <Row
                key={p.id}
                title={p.name}
                sub={(
                  <span className="ms-admin-sub ms-admin-meta">
                    <span>{p.workspaceName === null ? x.workspaceGone : x.workspace({ name: p.workspaceName })}</span>
                    <span>{p.deletedBy ? x.deletedBy({ name: p.deletedBy }) : x.deletedByUnknown} {x.deletedOn({ when: date(p.deletedAt) })}</span>
                    <span>{x.daysLeft({ n: left })}</span>
                    {p.sizeBytes === null ? null : <span>{formatBytes(p.sizeBytes, (n) => formatNumber(locale, n))}</span>}
                  </span>
                )}
              >
                <RowMenu
                  name={p.name}
                  items={[
                    {
                      label: x.restore,
                      ariaLabel: x.restoreFor({ name: p.name }),
                      disabled: p.workspaceName === null,
                      ...(p.workspaceName === null ? { title: x.restoreBlocked } : {}),
                      onSelect: () => confirm.ask(x.restoreConfirm({ name: p.name }), () => void restore(p)),
                    },
                    { label: x.purge, ariaLabel: x.purgeFor({ name: p.name }), danger: true, onSelect: () => { setPurging(p); setPurgeOpen(true); } },
                  ]}
                />
              </Row>
            );
          })}
        </Card>
      )}
      <Modal open={purgeOpen && purging !== null} onClose={() => setPurgeOpen(false)} label={purging ? x.purgeTitle({ name: purging.name }) : x.purge} width={440}>
        {purging ? <PurgeDialog key={purging.id} project={purging} onSubmit={() => purge(purging)} onCancel={() => setPurgeOpen(false)} /> : null}
      </Modal>
    </>
  );
}

/** Asks for the project's exact name; the button stays disabled until it matches, and the server's refusal shows in the dialog. */
function PurgeDialog({ project, onSubmit, onCancel }: { project: TrashedProjectView; onSubmit(): Promise<void>; onCancel(): void }) {
  const t = useT();
  const x = t.web.platform.admin.trash;
  const errorText = useErrorText();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (typed !== project.name) return;
    setBusy(true); setError(null);
    try { await onSubmit(); } catch (err) { setError(err); setBusy(false); }
  };
  return (
    <form className="ms-admin-dialog" onSubmit={(e) => void send(e)}>
      <h2>{x.purgeTitle({ name: project.name })}</h2>
      <p>{x.purgeBody}</p>
      <label className="ms-pf-field">{x.purgeInput({ name: project.name })}<Input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /></label>
      {error ? <p role="alert" className="ms-platform-error">{error instanceof PlatformError ? error.message : errorText(error)}</p> : null}
      <div className="ms-admin-dialog-actions">
        <Button variant="ghost" onClick={onCancel} disabled={busy}>{t.common.cancel}</Button>
        <Button type="submit" variant="danger" loading={busy} disabled={typed !== project.name}>{x.purge}</Button>
      </div>
    </form>
  );
}
