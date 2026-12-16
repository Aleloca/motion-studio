import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n.tsx';

class ApiError extends Error {
  constructor(readonly status: number, msg: string) { super(msg); }
}
const api = { getProject: vi.fn() };
vi.mock('../src/api.ts', () => ({ api, ApiError }));
const show = vi.fn();
vi.mock('../src/ui/index.ts', () => ({ toast: { show } }));
const { useProjectGone } = await import('../src/shell/useProjectGone.ts');

function Probe({ slug, tick }: { slug: string | null; tick: number }) {
  useProjectGone(slug, tick);
  return null;
}
const view = (slug: string | null, tick: number) => <I18nProvider locale="it"><Probe slug={slug} tick={tick} /></I18nProvider>;
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

beforeEach(() => { location.hash = '#/p/alfa'; });
afterEach(() => { vi.clearAllMocks(); });

describe('useProjectGone', () => {
  it('a project tick that finds the open project gone (404) goes back to the projects list with a toast', async () => {
    api.getProject.mockRejectedValue(new ApiError(404, 'not found'));
    const r = render(view('alfa', 0));
    await flush();
    // Opening the project asks nothing more.
    expect(api.getProject).not.toHaveBeenCalled();
    r.rerender(view('alfa', 1));
    await flush();
    expect(api.getProject).toHaveBeenCalledWith('alfa');
    expect(show).toHaveBeenCalledWith('Il progetto che avevi aperto è stato eliminato.', { tone: 'neutral' });
    expect(location.hash).toBe('#/');
  });

  it('stays when the project is still there or the server fails otherwise', async () => {
    api.getProject.mockResolvedValueOnce({}).mockRejectedValueOnce(new ApiError(500, 'boom'));
    const r = render(view('alfa', 0));
    r.rerender(view('alfa', 1));
    await flush();
    r.rerender(view('alfa', 2));
    await flush();
    expect(api.getProject).toHaveBeenCalledTimes(2);
    expect(show).not.toHaveBeenCalled();
    expect(location.hash).toBe('#/p/alfa');
  });
});
