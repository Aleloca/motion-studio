import type { DoctorCheck } from '@motion-studio/shared';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useT } from '../i18n.tsx';
import { pop, reducedMotion } from '../motion/index.ts';
import { Button, Icon, Pill, Spinner, cx } from '../ui/index.ts';
import './systemchecks.css';

/** Pace of the check reveal (prototype: 280 ms per row). */
const REVEAL_MS = 280;
/** The fix of the machine's own Claude sign-in row (core doctor.ts); the server's accounts row has another. */
const CLAUDE_SIGN_IN = 'claude auth login';

/**
 * The server's doctor checks (Settings → System check; the "server not ready" notice for a server admin), revealed one by
 * one once per doctor run (`run`); new texts for the same run (a language switch) show them at once. While `checking`,
 * every row waits again. Failures show their remedy with "Check again".
 */
export function SystemChecks({ checks, checking, run, revealedRun, loadError, onRecheck }: {
  checks: DoctorCheck[] | null; checking: boolean; run: number; revealedRun: { current: number | null }; loadError: string | null; onRecheck(): void;
}) {
  const w = useT().web.systemChecks;
  const [revealed, setRevealed] = useState(() => (revealedRun.current === run ? Infinity : 0));
  const count = checks?.length ?? 0;
  const ready = checks !== null && !checking;
  useEffect(() => {
    if (!ready) return;
    if (revealedRun.current === run || reducedMotion()) { revealedRun.current = run; setRevealed(Infinity); return; }
    setRevealed(0);
    let i = 0;
    const id = setInterval(() => {
      i += 1;
      setRevealed(i);
      if (i >= count) { clearInterval(id); revealedRun.current = run; setRevealed(Infinity); }
    }, REVEAL_MS);
    return () => clearInterval(id);
    // Keyed on the run, not on the checks array: a reload of the same result (new language) must not replay it.
  }, [run, ready]); // eslint-disable-line react-hooks/exhaustive-deps
  const visible = checking ? 0 : revealed;

  if (loadError && !checking) {
    return (
      <div className="ms-syscheck-error">
        <p role="alert">{w.serverUnreachable({ detail: loadError })}</p>
        <Button variant="outline" onClick={onRecheck}><Icon name="refresh" size={14} />{w.checkAgain}</Button>
      </div>
    );
  }
  if (!checks) {
    return (
      <ul className="ms-syschecks" aria-label={w.checksList} aria-busy="true">
        <li className="ms-syscheck"><Spinner decorative size={16} /><span className="ms-syscheck-label ms-muted">{w.checking}</span></li>
      </ul>
    );
  }
  const done = visible >= checks.length;
  // The plain-words requirement, under the Claude Code rows while one of them is not ready (user report 91). Not for the
  // server's Claude accounts row (no sign-in command there): the accounts are a server admin's, not a plan to buy here.
  const claudeNotReady = checks.some((c) => !c.ok && (c.id === 'claude' || (c.id === 'claude-auth' && c.fix === CLAUDE_SIGN_IN)));
  const lastClaude = Math.max(checks.findIndex((c) => c.id === 'claude'), checks.findIndex((c) => c.id === 'claude-auth'));
  return (
    <ul className="ms-syschecks" aria-label={w.checksList} aria-busy={!done || undefined}>
      {checks.map((c, i) => (i < visible ? (
        <CheckRow key={c.id} check={c} onRecheck={onRecheck}
          after={claudeNotReady && i === lastClaude ? <li className="ms-syscheck-plan"><Icon name="user" size={13} /><span>{w.planNote}</span></li> : null} />
      ) : (
        <li key={c.id} className="ms-syscheck">
          <Spinner decorative size={16} />
          <span className="ms-syscheck-label ms-muted">{c.label}</span>
          <span className="ms-syscheck-value">{w.checkingRow}</span>
        </li>
      )))}
    </ul>
  );
}

function CheckRow({ check: c, onRecheck, after }: { check: DoctorCheck; onRecheck(): void; after?: ReactNode }) {
  const w = useT().web.systemChecks;
  const mark = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => { void pop(mark.current); }, []);
  if (c.ok) {
    return (
      <>
        <li className="ms-syscheck">
          <span ref={mark} className="ms-syscheck-mark ms-ok" aria-hidden="true"><Icon name="check" size={10} strokeWidth={2.4} /></span>
          <span className="ms-syscheck-label">{c.label}</span>
          <span className="ms-syscheck-value">{c.version ?? c.message}</span>
        </li>
        {after}
      </>
    );
  }
  // A technical row nobody acts on from here: a neutral note with its advice, no "Recommended" and no "Check again".
  const noteOnly = !c.required && Boolean(c.technical);
  return (
    <>
      <li className={cx('ms-syscheck', 'ms-fail', c.required && 'ms-required')}>
        <div className="ms-syscheck-line">
          <span ref={mark} className={cx('ms-syscheck-mark', c.required ? 'ms-warn' : 'ms-note')} aria-hidden="true">
            <Icon name={c.required ? 'close' : 'minus'} size={10} strokeWidth={2.4} />
          </span>
          <span className="ms-syscheck-label">{c.label}</span>
          <Pill tone={c.required ? 'warn' : 'neutral'}>{c.required ? w.missing : noteOnly ? w.note : w.recommended}</Pill>
        </div>
        <p className="ms-syscheck-message">{c.message}</p>
        {c.waitsFor ? null
        : noteOnly ? (c.fix ? <p className="ms-syscheck-message ms-syscheck-advice">{c.fix}</p> : null)
        : c.fix || c.required ? (
          <div className="ms-remedy">
            {c.fix ? (
              <div className="ms-remedy-text">
                <span className="ms-remedy-cap">{w.remedy}</span>
                <span className="ms-remedy-plain">{c.fix}</span>
              </div>
            ) : <div className="ms-grow" />}
            <Button size="sm" variant="outline" onClick={onRecheck}><Icon name="refresh" size={12} />{w.checkAgain}</Button>
          </div>
        ) : null}
      </li>
      {after}
    </>
  );
}
