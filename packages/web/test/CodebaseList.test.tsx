import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodebaseList } from '../src/components/CodebaseList.tsx';
import { setProbeCodebases, testCodebase } from './fixtures/me.ts';

describe('CodebaseList', () => {
  afterEach(() => { delete (window as unknown as { motionStudio?: unknown }).motionStudio; });

  it('flags missing folders, says they are read-only, and removes one', async () => {
    const onChange = vi.fn();
    render(<CodebaseList value={[{ path: '/Users/me/app', note: 'iOS' }]} checks={[{ path: '/Users/me/app', note: 'iOS', exists: false }]} onChange={onChange} />);
    expect(screen.getByText('Non trovata')).toBeTruthy();
    expect(screen.getByText(/L'agente può leggerle; gli strumenti di modifica sono bloccati e le modifiche nei repository git vengono segnalate\./)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Rimuovi /Users/me/app' }));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('CodebaseList always uses the codebase picker', async () => {
    // Even in the desktop app: the server shell has no folder dialog, and a path is never typed.
    (window as unknown as { motionStudio: unknown }).motionStudio = { isDesktop: true, platform: 'darwin' };
    setProbeCodebases([testCodebase('App', '/data/workspaces/w/codebases/c1/')]);
    const onChange = vi.fn();
    render(<CodebaseList value={[]} onChange={onChange} />);
    expect(screen.getByRole('group', { name: /codebase/i })).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /Scegli cartella|Choose folder/ })).toBeNull();
    await userEvent.click(await screen.findByRole('button', { name: 'App' }));
    expect(onChange).toHaveBeenLastCalledWith([{ path: '/data/workspaces/w/codebases/c1/', note: 'App' }]);
  });
});
