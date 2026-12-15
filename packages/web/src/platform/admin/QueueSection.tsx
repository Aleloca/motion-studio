import { QUEUE_LIMIT_MAX } from '@motion-studio/shared';
import type { QueueLimits } from '@motion-studio/shared';
import { useEffect, useId, useState } from 'react';
import { useT } from '../../i18n.tsx';
import { Head, Row } from '../../screens/common.tsx';
import { Button, Card, Icon, Spinner } from '../../ui/index.ts';
import { useErrorText } from '../common.tsx';
import { call } from '../session.ts';

type Scope = 'server' | 'workspaceDefault';
type Kind = 'agent' | 'render';

const same = (a: QueueLimits, b: QueueLimits) =>
  a.server.agent === b.server.agent && a.server.render === b.server.render
  && a.workspaceDefault.agent === b.workspaceDefault.agent && a.workspaceDefault.render === b.workspaceDefault.render;

/**
 * «Coda» (server phase 4, Task 7, spec §17): how many agent runs and renders the server, and each workspace by default,
 * run at once. Two cards of two rows, each with a − / + stepper from 1 to QUEUE_LIMIT_MAX; «Salva i limiti» in the head,
 * on only when something changed. A workspace's default above the server's is refused when saving, as before.
 */
export function QueueSection() {
  const a = useT().web.platform.admin;
  const q = a.queue;
  const errorText = useErrorText();
  const [saved, setSaved] = useState<QueueLimits | null>(null);
  const [limits, setLimits] = useState<QueueLimits | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const show = (l: QueueLimits) => { setSaved(l); setLimits(l); };
  useEffect(() => {
    call<QueueLimits>('GET', '/api/admin/queue-limits').then(show).catch((err) => setError(errorText(err)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const changed = limits !== null && saved !== null && !same(limits, saved);
  const step = (scope: Scope, kind: Kind, by: number) => {
    if (!limits) return;
    const n = Math.min(QUEUE_LIMIT_MAX, Math.max(1, limits[scope][kind] + by));
    setLimits({ ...limits, [scope]: { ...limits[scope], [kind]: n } });
    setDone(false);
  };
  const save = async () => {
    if (!limits) return;
    const { server: s, workspaceDefault: d } = limits;
    if (d.agent > s.agent || d.render > s.render) { setError(q.aboveServer); setDone(false); return; }
    setBusy(true);
    try {
      show(await call<QueueLimits>('PUT', '/api/admin/queue-limits', { server: s, workspaceDefault: d }));
      setError(null); setDone(true);
    } catch (err) { setError(errorText(err)); setDone(false); }
    finally { setBusy(false); }
  };
  return (
    <>
      <Head title={a.nav.queue} sub={a.subs.queue}>
        {limits ? <Button variant="ink" disabled={!changed} loading={busy} onClick={() => void save()}>{q.save}</Button> : null}
      </Head>
      {limits === null ? (error ? null : <Spinner size={16} />) : (
        <>
          <LimitsCard title={q.server} where={q.whereServer} value={limits.server} step={(kind, by) => step('server', kind, by)} />
          <LimitsCard title={q.workspaceDefault} where={q.whereDefault} value={limits.workspaceDefault} step={(kind, by) => step('workspaceDefault', kind, by)} />
        </>
      )}
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
      {done && !error ? <p role="status" className="ms-set-saved">{q.saved}</p> : null}
    </>
  );
}

/** One scope's limits: agent runs and renders, each a stepper whose buttons name what they change and where. */
function LimitsCard({ title, where, value, step }: { title: string; where: string; value: { agent: number; render: number }; step(kind: Kind, by: number): void }) {
  const q = useT().web.platform.admin.queue;
  const id = useId();
  const stepper = (kind: Kind) => {
    const what = kind === 'agent' ? q.agentWhat : q.renderWhat;
    const n = value[kind];
    return (
      <div className="ms-stepper">
        <button type="button" aria-label={q.fewer({ what, where })} disabled={n <= 1} onClick={() => step(kind, -1)}><Icon name="minus" size={12} /></button>
        <span aria-live="polite">{n}</span>
        <button type="button" aria-label={q.more({ what, where })} disabled={n >= QUEUE_LIMIT_MAX} onClick={() => step(kind, 1)}><Icon name="plus" size={12} /></button>
      </div>
    );
  };
  return (
    <Card className="ms-set-card" data-enter role="region" aria-labelledby={id}>
      <div className="ms-set-cardhead"><b id={id}>{title}</b></div>
      <Row title={q.agent}>{stepper('agent')}</Row>
      <Row title={q.render}>{stepper('render')}</Row>
    </Card>
  );
}
