import type { BudgetCaps, BudgetScope, BudgetView } from '@motion-studio/shared';
import { useState, type FormEvent } from 'react';
import { useT } from '../i18n.tsx';
import { Button, Input, Pill, Spinner } from '../ui/index.ts';
import { budgetChanged, useBudget, useScopeNames } from './BudgetBanner.tsx';
import { Page, Section, useCanManage, useErrorText } from './common.tsx';
import { apiBase } from './base.ts';
import { call } from './session.ts';

const SCOPES: BudgetScope[] = ['total', 'openai', 'elevenlabs', 'higgsfield'];
const KEY: Record<BudgetScope, keyof BudgetCaps> = { total: 'totalUsd', openai: 'openaiUsd', elevenlabs: 'elevenlabsUsd', higgsfield: 'higgsfieldUsd' };
const SPEND_ONLY = ['gemini', 'anthropic'] as const;
const usd = (n: number) => `$${n.toFixed(2)}`;

/** `/w/<id>/#/settings/budget`: the monthly caps and what was spent; every member reads it, only an admin edits. */
export function BudgetScreen() {
  const b = useT().web.platform.budget;
  const errorText = useErrorText();
  const { budget, error, reload } = useBudget();
  return (
    <Page title={b.title}>
      <Section title={b.caps}>
        <p className="ms-platform-note">{b.help}</p>
        {error ? <p role="alert" className="ms-platform-error">{errorText(error)}</p> : null}
        {!budget ? (error ? null : <Spinner size={16} />) : <CapsForm key={JSON.stringify(budget.caps)} budget={budget} reload={reload} />}
      </Section>
      {budget ? (
        <Section title={b.claudeTitle}>
          <p className="ms-platform-note">{b.claude({ runs: budget.claude.runs, cost: usd(budget.claude.costUsd) })}</p>
        </Section>
      ) : null}
    </Page>
  );
}

function CapsForm({ budget, reload }: { budget: BudgetView; reload(): void }) {
  const b = useT().web.platform.budget;
  const errorText = useErrorText();
  const canEdit = useCanManage();
  const names = useScopeNames();
  const text = (n: number | null) => (n === null ? '' : String(n));
  const [draft, setDraft] = useState<Record<BudgetScope, string>>({ total: text(budget.caps.totalUsd), openai: text(budget.caps.openaiUsd), elevenlabs: text(budget.caps.elevenlabsUsd), higgsfield: text(budget.caps.higgsfieldUsd) });
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const caps = {} as Record<keyof BudgetCaps, number | null>;
    for (const s of SCOPES) {
      const raw = draft[s].trim();
      const n = raw === '' ? null : Number(raw);
      if (n !== null && (!Number.isFinite(n) || n < 0 || n > 1_000_000)) { setProblem(b.invalid); setSaved(false); return; }
      caps[KEY[s]] = n;
    }
    setBusy(true); setProblem(null); setSaved(false);
    try { await call('PUT', `${apiBase()}/budget`, caps); setSaved(true); reload(); budgetChanged(); }
    catch (err) { setProblem(errorText(err)); }
    finally { setBusy(false); }
  };

  return (
    <form className="ms-pf-form ms-pf-wide" onSubmit={(e) => void save(e)}>
      <p className="ms-platform-note">{b.month({ month: budget.month })}</p>
      <table className="ms-pf-table">
        <thead><tr><th>{b.scope}</th><th>{b.cap}</th><th>{b.spent}</th><th>{b.state}</th></tr></thead>
        <tbody>
          {SCOPES.map((s) => {
            const cap = budget.caps[KEY[s]];
            const spent = budget.spent[s];
            const pct = cap !== null && cap > 0 ? Math.round((spent / cap) * 100) : null;
            // A cap of 0 disables the scope (every call refused): said as such, not as a limit reached.
            const disabled = cap === 0;
            const blocked = !disabled && budget.blocked.includes(s);
            const warn = !blocked && pct !== null && pct >= 80;
            return (
              <tr key={s}>
                <td>{names[s]}</td>
                <td>
                  {canEdit
                    ? <Input type="text" inputMode="decimal" aria-label={b.capOf({ scope: names[s] })} placeholder={b.noCap} value={draft[s]} onChange={(e) => setDraft({ ...draft, [s]: e.target.value })} />
                    : (cap === null ? b.noCap : usd(cap))}
                </td>
                <td>{usd(spent)}{pct !== null ? ` (${pct}%)` : ''}</td>
                <td>{disabled ? <Pill tone="neutral">{b.disabled}</Pill> : blocked ? <Pill tone="warn">{b.blocked}</Pill> : warn ? <Pill tone="warn">{b.warn}</Pill> : null}</td>
              </tr>
            );
          })}
          {SPEND_ONLY.map((s) => (
            <tr key={s}>
              <td>{b.spendOnly[s]}</td>
              <td>{b.noCapHere}</td>
              <td>{usd(budget.spent[s])}</td>
              <td />
            </tr>
          ))}
        </tbody>
      </table>
      {canEdit ? <Button type="submit" variant="ink" loading={busy}>{b.save}</Button> : <p className="ms-platform-note">{b.readOnly}</p>}
      {problem ? <p role="alert" className="ms-platform-error">{problem}</p> : null}
      {saved ? <p role="status" className="ms-platform-note">{b.saved}</p> : null}
    </form>
  );
}
