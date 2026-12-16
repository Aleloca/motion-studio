import type { ProjectListItem } from '@motion-studio/shared';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventsState } from '../src/eventsReducer.ts';
import { I18nProvider } from '../src/i18n.tsx';
import { RoleProvider, type WorkspaceRole } from '../src/platform/role.tsx';

const api = {
  listProjects: vi.fn(),
  createProject: vi.fn(),
  archiveProject: vi.fn(),
  unarchiveProject: vi.fn(),
  deleteProject: vi.fn(),
  recentCreatives: vi.fn(async () => []),
  getFormats: vi.fn(async () => ({ presets: [], error: null, path: '/x' })),
  listCreatives: vi.fn(async () => []),
  getBrand: vi.fn(async () => ({ kit: { colors: [], fonts: [] }, sources: [] })),
  listAssets: vi.fn(async () => ({ assets: [], error: null, unregistered: [] })),
  fileUrl: () => '/x',
};
vi.mock('../src/api.ts', () => ({ api, ApiError: class extends Error {} }));
const { Projects } = await import('../src/screens/Projects.tsx');

const at = '2026-12-10T10:00:00.000Z';
const project = (slug: string, name: string, archivedAt?: string): ProjectListItem =>
  ({ slug, ok: true, project: { schemaVersion: 1, name, description: '', createdAt: at, updatedAt: at, linkedCodebases: [], ...(archivedAt ? { archivedAt } : {}) } });
const live: EventsState = { approvals: {}, jobs: {}, events: {}, creativeTicks: {}, projectTicks: {} } as EventsState;
const view = (role: WorkspaceRole | null) => render(
  <I18nProvider locale="it"><RoleProvider role={role}><Projects live={live} /></RoleProvider></I18nProvider>,
);
const menu = () => screen.findByRole('button', { name: 'Azioni per Alfa' });

beforeEach(() => { api.listProjects.mockResolvedValue([project('alfa', 'Alfa'), project('beta', 'Beta', at)]); });
afterEach(() => { vi.clearAllMocks(); });

describe('Archive and delete a project', () => {
  it('an administrator has Archivia and Elimina', async () => {
    view('admin');
    fireEvent.click(await menu());
    expect(screen.getByRole('menuitem', { name: 'Archivia' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Elimina' })).toBeTruthy();
  });

  it('a member has no menu', async () => {
    view('member');
    await screen.findByText('Alfa');
    expect(screen.queryByRole('button', { name: 'Azioni per Alfa' })).toBeNull();
  });

  it('with no role (desktop) the menu has Archivia only', async () => {
    view(null);
    fireEvent.click(await menu());
    expect(screen.getByRole('menuitem', { name: 'Archivia' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Elimina' })).toBeNull();
  });

  it('archived projects are hidden from the grid and counted; the list has Ripristina and Elimina for an admin', async () => {
    view('admin');
    await screen.findByText('Alfa', { selector: '.ms-pcard-name' });
    expect(screen.queryByText('Beta', { selector: '.ms-pcard-name' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '1 archiviati' }));
    const list = await screen.findByRole('list', { name: 'Progetti archiviati' });
    expect(within(list).getByText('Beta')).toBeTruthy();
    expect(within(list).getByRole('button', { name: 'Ripristina' })).toBeTruthy();
    expect(within(list).getByRole('button', { name: 'Elimina' })).toBeTruthy();
  });

  it('a member sees the archived rows without actions', async () => {
    view('member');
    fireEvent.click(await screen.findByRole('button', { name: '1 archiviati' }));
    const list = await screen.findByRole('list', { name: 'Progetti archiviati' });
    expect(within(list).getByText('Beta')).toBeTruthy();
    expect(within(list).queryByRole('button')).toBeNull();
  });

  it('Archivia calls the api', async () => {
    api.archiveProject.mockResolvedValue({});
    view('admin');
    fireEvent.click(await menu());
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archivia' }));
    await waitFor(() => expect(api.archiveProject).toHaveBeenCalledWith('alfa'));
  });

  it('Elimina asks first, names the project and calls the api only once confirmed', async () => {
    api.deleteProject.mockResolvedValue({ recordId: 'r1' });
    view('server-admin');
    fireEvent.click(await menu());
    fireEvent.click(screen.getByRole('menuitem', { name: 'Elimina' }));
    const dialog = await screen.findByTestId('project-delete-dialog');
    expect(within(dialog).getByText('Eliminare «Alfa»?')).toBeTruthy();
    expect(within(dialog).getByText('Il progetto sparisce per tutti e i link di revisione smettono di funzionare. Il superadmin può recuperarlo per 30 giorni.')).toBeTruthy();
    expect(api.deleteProject).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Elimina' }));
    await waitFor(() => expect(api.deleteProject).toHaveBeenCalledWith('alfa'));
  });

  it('a refusal of the server shows inside the dialog', async () => {
    api.deleteProject.mockRejectedValue(new Error('Un lavoro del progetto è in corso.'));
    view('admin');
    fireEvent.click(await menu());
    fireEvent.click(screen.getByRole('menuitem', { name: 'Elimina' }));
    const dialog = await screen.findByTestId('project-delete-dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Elimina' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Un lavoro del progetto è in corso.');
  });
});
