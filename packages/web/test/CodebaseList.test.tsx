import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CodebaseList } from '../src/components/CodebaseList.tsx';

describe('CodebaseList', () => {
  it('flags missing folders, says they are read-only, and removes one', async () => {
    const onChange = vi.fn();
    render(<CodebaseList value={[{ path: '/Users/me/app', note: 'iOS' }]} checks={[{ path: '/Users/me/app', note: 'iOS', exists: false }]} onChange={onChange} />);
    expect(screen.getByText('Non trovata')).toBeTruthy();
    expect(screen.getByText(/L'agente può leggerle; gli strumenti di modifica sono bloccati e le modifiche nei repository git vengono segnalate\./)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Rimuovi /Users/me/app' }));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });
});
