import type { DoctorCheck } from '@motion-studio/shared';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n.tsx';
import { SystemChecks } from '../src/screens/SystemChecks.tsx';

/**
 * The server's doctor checks (Settings → System check, the "server not ready" notice of a server admin). Ported from the
 * removed first-run setup's tests (Welcome step 1, user report 91): the component is the same one.
 */
const okChecks: DoctorCheck[] = [
  { id: 'claude', label: 'Claude Code', ok: true, required: true, version: '2.1.293', message: 'Installed' },
  { id: 'git', label: 'Git', ok: true, required: true, version: '2.47.1', message: 'Installed' },
];
type Props = Parameters<typeof SystemChecks>[0];
function setup(over: Partial<Props> = {}) {
  const props: Props = { checks: okChecks, checking: false, run: 1, revealedRun: { current: null }, loadError: null, onRecheck: vi.fn(), ...over };
  const view = render(<I18nProvider locale="en"><SystemChecks {...props} /></I18nProvider>);
  const rerender = (next: Partial<Props>) => { Object.assign(props, next); view.rerender(<I18nProvider locale="en"><SystemChecks {...props} /></I18nProvider>); };
  return { props, rerender };
}
const row = (label: string) => screen.getByText(label, { selector: '.ms-syscheck-label' }).closest('li')!;

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

describe('SystemChecks', () => {
  it('reveals the doctor checks one by one', () => {
    vi.useFakeTimers();
    setup();
    // Nothing is shown as passed before the first tick: every row is still checking.
    expect(screen.queryByText('2.1.293')).toBeNull();
    act(() => { vi.advanceTimersByTime(280); });
    expect(screen.getByText('2.1.293')).toBeTruthy();
    expect(screen.queryByText('2.47.1')).toBeNull();
    act(() => { vi.advanceTimersByTime(280); });
    expect(screen.getByText('2.47.1')).toBeTruthy();
  });

  it('a failed required check shows its remedy with Check again', () => {
    vi.useFakeTimers();
    const { props } = setup({ checks: [okChecks[0]!, { id: 'git', label: 'Git', ok: false, required: true, message: 'Not found', fix: 'brew install git' }] });
    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByText('brew install git')).toBeTruthy();
    expect(screen.getByText('Not found')).toBeTruthy();
    expect(screen.getByText('Missing')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(props.onRecheck).toHaveBeenCalled();
  });

  it('an optional failing check is recommended, with its remedy', () => {
    vi.useFakeTimers();
    setup({ checks: [...okChecks, { id: 'sandbox', label: 'Sandbox', ok: false, required: false, message: 'Not available', fix: 'install bubblewrap' }] });
    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByText('Recommended')).toBeTruthy();
    expect(screen.getByText('install bubblewrap')).toBeTruthy();
  });

  it('explains an unreachable server, with Check again', () => {
    const { props } = setup({ checks: null, loadError: 'Failed to fetch' });
    expect(screen.getByRole('alert').textContent).toBe("Can't reach the Motion Studio server: Failed to fetch. Check again in a moment; if it keeps happening, contact an admin.");
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(props.onRecheck).toHaveBeenCalled();
  });

  it('does not replay the reveal when only the texts change (language), but does after a recheck', () => {
    vi.useFakeTimers();
    const { rerender } = setup();
    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByText('2.1.293')).toBeTruthy();
    // Same run, new array (the core rewrote the texts in another language): shown at once.
    rerender({ checks: okChecks.map((c) => ({ ...c, message: 'Installato' })) });
    expect(screen.getByText('2.1.293')).toBeTruthy();
    expect(screen.getByText('2.47.1')).toBeTruthy();
    // A recheck: rows wait while it runs, then reveal one by one again.
    rerender({ checking: true });
    expect(screen.queryByText('2.1.293')).toBeNull();
    rerender({ checking: false, run: 2, checks: [...okChecks] });
    expect(screen.queryByText('2.1.293')).toBeNull();
    act(() => { vi.advanceTimersByTime(280); });
    expect(screen.getByText('2.1.293')).toBeTruthy();
    expect(screen.queryByText('2.47.1')).toBeNull();
  });

  it('the sign-in row waits for Claude Code: its message, no empty remedy box, no button; the paid plan is said plainly', () => {
    vi.useFakeTimers();
    setup({ checks: [
      { id: 'claude', label: 'Claude Code', required: true, ok: false, message: 'Claude Code not found', fix: 'Ask a server admin' },
      { id: 'claude-auth', label: 'Claude sign-in', required: true, ok: false, message: 'Install Claude Code first', waitsFor: 'claude' },
    ] });
    act(() => { vi.advanceTimersByTime(2000); });
    const auth = row('Claude sign-in');
    expect(within(auth).getByText('Install Claude Code first')).toBeTruthy();
    expect(auth.querySelector('.ms-remedy')).toBeNull();
    expect(within(auth).queryByRole('button')).toBeNull();
    expect(screen.getByText(/needs a paid Claude plan \(Pro, Max, Team or Enterprise\).*the free plan is not enough.*Claude desktop app alone is not enough/)).toBeTruthy();
  });

  it('a technical row nobody fixes from here is a note, without "Recommended" nor "Check again"', () => {
    vi.useFakeTimers();
    setup({ checks: [
      okChecks[1]!,
      { id: 'agent-deny-paths', label: 'Protected paths', required: false, ok: false, message: 'Some paths cannot be matched', fix: 'Rename the folders', technical: true },
    ] });
    act(() => { vi.advanceTimersByTime(2000); });
    const note = row('Protected paths');
    expect(within(note).getByText('Note')).toBeTruthy();
    expect(within(note).getByText('Rename the folders')).toBeTruthy();
    expect(within(note).queryByText('Recommended')).toBeNull();
    expect(within(note).queryByRole('button', { name: 'Check again' })).toBeNull();
  });
  it('the server\'s Claude accounts row: its remedy in plain words, no sign-in command and no note about Claude plans', () => {
    vi.useFakeTimers();
    setup({ checks: [
      okChecks[0]!,
      { id: 'claude-auth', label: 'Claude sign-in', required: true, ok: false, message: 'No Claude account is assigned to this workspace', fix: 'A server admin assigns one in Administration › Claude accounts' },
    ] });
    act(() => { vi.advanceTimersByTime(2000); });
    const auth = row('Claude sign-in');
    expect(within(auth).getByText('A server admin assigns one in Administration › Claude accounts')).toBeTruthy();
    expect(screen.queryByText(/claude auth login/)).toBeNull();
    expect(screen.queryByText(/needs a paid Claude plan/)).toBeNull();
  });
});
