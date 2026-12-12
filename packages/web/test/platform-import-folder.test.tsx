import type { ProjectListItem } from '@motion-studio/shared';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventsState } from '../src/eventsReducer.ts';
import { I18nProvider } from '../src/i18n.tsx';
import { RoleProvider } from '../src/platform/role.tsx';

/** Server phase 6, Task 6: in the desktop shell, «Importa una cartella» next to the zip upload (the shell zips and sends it). */
const api = {
  listProjects: vi.fn(),
  createProject: vi.fn(),
  recentCreatives: vi.fn(async () => []),
  getFormats: vi.fn(async () => ({ presets: [], error: null, path: '/x' })),
  listCreatives: vi.fn(async () => []),
  getBrand: vi.fn(async () => ({ kit: { colors: [], fonts: [] }, sources: [] })),
  listAssets: vi.fn(async () => ({ assets: [], error: null, unregistered: [] })),
  fileUrl: () => '/x',
};
vi.mock('../src/api.ts', () => ({ api, ApiError: class extends Error {} }));
const { Projects } = await import('../src/screens/Projects.tsx');

const WS = '0f8fad5b-d9cb-469f-a165-70867728950e';
const at = '2026-12-10T10:00:00.000Z';
const project = (slug: string, name: string): ProjectListItem =>
  ({ slug, ok: true, project: { schemaVersion: 1, name, description: '', createdAt: at, updatedAt: at, linkedCodebases: [] } });
const live: EventsState = { approvals: {}, jobs: {}, events: {}, creativeTicks: {}, projectTicks: {} } as EventsState;
const view = () => render(<I18nProvider locale="it"><RoleProvider role="member"><Projects live={live} /></RoleProvider></I18nProvider>);
const bridge = (importProjectFolder?: (p: { workspaceId: string }) => Promise<unknown>) => {
  (window as unknown as { motionStudio?: unknown }).motionStudio = { isDesktop: true, platform: 'darwin', ...(importProjectFolder ? { importProjectFolder } : {}) };
};

beforeEach(() => {
  api.listProjects.mockResolvedValue([project('copy', 'Copy')]);
  window.history.pushState({}, '', `/w/${WS}/`);
});
afterEach(() => {
  vi.clearAllMocks();
  delete (window as unknown as { motionStudio?: unknown }).motionStudio;
  window.history.pushState({}, '', '/');
});

describe('Importa una cartella', () => {
  it('ImportProject shows Importa una cartella only with the bridge', async () => {
    const { unmount } = view();
    await screen.findByRole('button', { name: 'Importa un progetto' });
    expect(screen.queryByRole('button', { name: 'Importa una cartella' })).toBeNull();
    unmount();
    bridge();
    const second = view();
    await screen.findByRole('button', { name: 'Importa un progetto' });
    expect(screen.queryByRole('button', { name: 'Importa una cartella' })).toBeNull();
    second.unmount();
    bridge(vi.fn());
    view();
    expect(await screen.findByRole('button', { name: 'Importa una cartella' })).toBeTruthy();
  });

  it('the result is shown as for a zip, and the list refreshes', async () => {
    const importProjectFolder = vi.fn(async () => ({ slug: 'copy-2', name: 'Copy (2)', renamed: true, droppedCodebases: 0, stored: true }));
    bridge(importProjectFolder);
    view();
    await screen.findByText('Copy');
    api.listProjects.mockResolvedValue([project('copy', 'Copy'), project('copy-2', 'Copy (2)')]);
    fireEvent.click(await screen.findByRole('button', { name: 'Importa una cartella' }));
    expect((await screen.findByText(/Importato come/)).textContent).toBe('Importato come Copy (2)');
    expect(importProjectFolder).toHaveBeenCalledWith({ workspaceId: WS });
    expect(await screen.findByText('Copy (2)', { selector: '.ms-pcard-name' })).toBeTruthy();
  });

  it('says when the folder is not a project, too large, has too many files, is refused by the server; a cancel says nothing', async () => {
    const answers: unknown[] = [
      { error: 'not-a-project' }, { error: 'too-large' }, { error: 'too-many-files' }, { error: 'failed', message: 'Il server dice no' }, null,
    ];
    const importProjectFolder = vi.fn(async () => answers.shift());
    bridge(importProjectFolder);
    view();
    const button = await screen.findByRole('button', { name: 'Importa una cartella' });
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Questa cartella non è un progetto Motion Studio'));
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('La cartella è troppo grande da importare (massimo 2 GB)'));
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('La cartella ha troppi file da importare'));
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Il server dice no'));
    fireEvent.click(button);
    await waitFor(() => expect(importProjectFolder).toHaveBeenCalledTimes(5));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});
