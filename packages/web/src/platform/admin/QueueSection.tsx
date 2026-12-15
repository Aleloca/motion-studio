import { QUEUE_LIMIT_MAX } from '@motion-studio/shared';
import type { QueueLimits } from '@motion-studio/shared';
import { useEffect, useState, type FormEvent } from 'react';
import { useT } from '../../i18n.tsx';
import { Head } from '../../screens/common.tsx';
import { Button, Input, Spinner } from '../../ui/index.ts';
import { Section, useErrorText } from '../common.tsx';
import { call } from '../session.ts';

/** «Coda»: the section's head over today's content. */
export function QueueSection() {
  const a = useT().web.platform.admin;
  return <><Head title={a.nav.queue} sub={a.subs.queue} /><QueueLimitsBody /></>;
}

/** A limit typed in a field: a whole number from 1 to the maximum, else null. */
const limitOf = (text: string): number | null => {
  const n = Number(text.trim());
  return text.trim() !== '' && Number.isInteger(n) && n >= 1 && n <= QUEUE_LIMIT_MAX ? n : null;
};

/** Server phase 4, Task 7 (spec §17): how many agent runs and renders the server, and each workspace by default, run at once. */
function QueueLimitsBody() {
  const q = useT().web.platform.admin.queue;
  const errorText = useErrorText();
  const [fields, setFields] = useState<Record<string, string> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const show = (l: QueueLimits) => setFields({
    serverAgent: String(l.server.agent), serverRender: String(l.server.render),
    defaultAgent: String(l.workspaceDefault.agent), defaultRender: String(l.workspaceDefault.render),
  });
  useEffect(() => {
    call<QueueLimits>('GET', '/api/admin/queue-limits').then(show).catch((err) => setError(errorText(err)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!fields) return;
    const [sa, sr, da, dr] = [fields.serverAgent, fields.serverRender, fields.defaultAgent, fields.defaultRender].map((v) => limitOf(v ?? ''));
    if (sa == null || sr == null || da == null || dr == null || da > sa || dr > sr) { setError(q.invalid({ max: QUEUE_LIMIT_MAX })); setSaved(false); return; }
    try {
      show(await call<QueueLimits>('PUT', '/api/admin/queue-limits', { server: { agent: sa, render: sr }, workspaceDefault: { agent: da, render: dr } }));
      setError(null); setSaved(true);
    } catch (err) { setError(errorText(err)); setSaved(false); }
  };
  const field = (key: string, label: string) => (
    <label>{label}<Input inputMode="numeric" value={fields?.[key] ?? ''} onChange={(e) => { setFields({ ...fields, [key]: e.target.value }); setSaved(false); }} /></label>
  );
  return (
    <Section title={q.title}>
      <p className="ms-platform-note">{q.intro}</p>
      {fields === null ? (error ? null : <Spinner size={16} />) : (
        <form className="ms-pf-form" onSubmit={(e) => void save(e)}>
          <fieldset><legend>{q.server}</legend>{field('serverAgent', q.agent)}{field('serverRender', q.render)}</fieldset>
          <fieldset><legend>{q.workspaceDefault}</legend>{field('defaultAgent', q.agent)}{field('defaultRender', q.render)}</fieldset>
          <Button type="submit" variant="ink">{q.save}</Button>
        </form>
      )}
      {saved ? <p className="ms-platform-note" role="status">{q.saved}</p> : null}
      {error ? <p role="alert" className="ms-platform-error">{error}</p> : null}
    </Section>
  );
}
