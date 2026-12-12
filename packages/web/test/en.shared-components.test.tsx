import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n.tsx';

vi.mock('../src/api.ts', () => ({ api: {}, ApiError: class extends Error {} }));
const { CodebaseList } = await import('../src/components/CodebaseList.tsx');
const en = (node: React.ReactNode) => render(<I18nProvider locale="en">{node}</I18nProvider>);

describe('shared components in English', () => {
  it('explains codebase states', async () => {
    en(<CodebaseList value={[{ path: '/a' }]} checks={[{ path: '/a', exists: false }]} onChange={() => {}} />);
    expect(screen.getByText('Not found')).toBeTruthy();
    // The workspace has no codebase ready: the picker says where they come from.
    expect(await screen.findByText('No codebase is ready. A workspace admin adds them under Codebases.')).toBeTruthy();
  });
});
