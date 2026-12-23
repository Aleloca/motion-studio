import type { BudgetScope, BudgetView } from '@motion-studio/shared';
import { useCallback, useEffect, useState } from 'react';
import { useT } from '../i18n.tsx';
import { href } from '../routes.ts';
import { useShell } from '../shell/ShellContext.tsx';
import { apiBase } from './base.ts';
import { call } from './session.ts';

const CHANGED = 'ms-budget-changed';
/** Tells the open banner and screen that the caps changed: they ask again. */
export const budgetChanged = (): void => { window.dispatchEvent(new Event(CHANGED)); };

/** The workspace's budget (`GET /api/w/:id/budget`), asked again when `refreshKey` changes or a change is announced. */
export function useBudget(refreshKey: unknown = 0): { budget: BudgetView | null; error: unknown; reload(): void } {
  const [budget, setBudget] = useState<BudgetView | null>(null);
  const [error, setError] = useState<unknown>(null);
  const reload = useCallback(() => {
    call<BudgetView>('GET', `${apiBase()}/budget`)
      .then((b) => { if (!Array.isArray(b?.blocked)) throw new Error('not a budget'); setBudget(b); setError(null); })
      .catch(setError);
  }, []);
  useEffect(reload, [reload, refreshKey]);
  useEffect(() => {
    window.addEventListener(CHANGED, reload);
    return () => window.removeEventListener(CHANGED, reload);
  }, [reload]);
  return { budget, error, reload };
}

/** The cap of one scope (null: no cap; 0: the scope is disabled). */
export function capOfScope(budget: BudgetView, scope: BudgetScope): number | null {
  return scope === 'total' ? budget.caps.totalUsd : scope === 'openai' ? budget.caps.openaiUsd : scope === 'elevenlabs' ? budget.caps.elevenlabsUsd : budget.caps.higgsfieldUsd;
}

export function useScopeNames(): Record<BudgetScope, string> {
  return useT().web.platform.budget.scopes;
}

/** In the top bar: a notice at 80% (`warn`) or 100% (`blocked`) of a cap; asked again whenever a job finishes. */
export function BudgetBanner() {
  const b = useT().web.platform.budget;
  const names = useScopeNames();
  const { live } = useShell();
  const finished = Object.values(live.jobs).filter((j) => j.state !== 'queued' && j.state !== 'running').length;
  const { budget } = useBudget(finished);
  // A cap of 0 disables its scope on purpose: nothing to announce about it.
  const reached = (budget?.blocked ?? []).filter((s) => capOfScope(budget!, s) !== 0);
  if (!budget || (!budget.warn && reached.length === 0)) return null;
  const blocked = reached.length > 0;
  return (
    <a className={`ms-budget-banner ${blocked ? 'ms-blocked' : 'ms-warn'}`} href={href.budget()}>
      {blocked ? b.bannerBlocked({ scopes: reached.map((s) => names[s]).join(', ') }) : b.bannerWarn}
    </a>
  );
}
