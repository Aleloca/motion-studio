import type { ProjectListItem } from '@motion-studio/shared';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventsState } from '../src/eventsReducer.ts';
import { I18nProvider } from '../src/i18n.tsx';
import { RoleProvider, type WorkspaceRole } from '../src/platform/role.tsx';

/** Server phase 3, Task 5: "Import a project" next to "New project", for members and administrators of a workspace. */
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

const at = '2026-12-10T10:00:00.000Z';
const project = (slug: string, name: string): ProjectListItem =>
  ({ slug, ok: true, project: { schemaVersion: 1, name, description: '', createdAt: at, updatedAt: at, linkedCodebases: [] } });
const live: EventsState = { approvals: {}, jobs: {}, events: {}, creativeTicks: {}, projectTicks: {} } as EventsState;
const view = (role: WorkspaceRole | null) => render(
  <I18nProvider locale="en"><RoleProvider role={role}><Projects live={live} /></RoleProvider></I18nProvider>,
);
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const zip = () => new File([new Uint8Array([0x50, 0x4b, 5, 6])], 'Copy.zip', { type: 'application/zip' });

beforeEach(() => { api.listProjects.mockResolvedValue([project('copy', 'Copy')]); });
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });

describe('Import a project', () => {
  it('is shown to a member and an administrator', async () => {
    view('member');
    expect(await screen.findByRole('button', { name: 'Import a project' })).toBeTruthy();
  });

  it('is hidden from a viewer and in the single-user app', async () => {
    const { unmount } = view('viewer');
    await screen.findByText('Copy');
    expect(screen.queryByRole('button', { name: 'Import a project' })).toBeNull();
    unmount();
    view(null);
    await screen.findByText('Copy');
    expect(screen.queryByRole('button', { name: 'Import a project' })).toBeNull();
  });

  it('a successful upload adds the project to the list and says it came in as a copy', async () => {
    const fetch = vi.fn(async () => reply(201, { slug: 'copy-2', name: 'Copy (2)', renamed: true, droppedCodebases: 0, stored: true }));
    vi.stubGlobal('fetch', fetch);
    view('admin');
    await screen.findByText('Copy');
    api.listProjects.mockResolvedValue([project('copy', 'Copy'), project('copy-2', 'Copy (2)')]);
    fireEvent.change(screen.getByTestId('import-project-file'), { target: { files: [zip()] } });
    expect((await screen.findByText(/Imported as/)).textContent).toBe('Imported as Copy (2)');
    expect(await screen.findByText('Copy (2)', { selector: '.ms-pcard-name' })).toBeTruthy();
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/projects/import');
    expect(init.method).toBe('POST');
    expect((init.body as FormData).get('file')).toBeInstanceOf(File);
    expect(screen.queryByText(/saved to the bucket/)).toBeNull();
  });

  it('says when the bucket does not have it yet', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(201, { slug: 'copy', name: 'Copy', renamed: false, droppedCodebases: 1, stored: false })));
    view('member');
    await screen.findByText('Copy');
    fireEvent.change(screen.getByTestId('import-project-file'), { target: { files: [zip()] } });
    const note = await screen.findByText(/Project “Copy” imported/);
    expect(note.textContent).toContain('It will be saved to the bucket as soon as the bucket is reachable again.');
    expect(note.textContent).toContain('linked codebase was a folder on your computer');
  });

  it('an error shows the server\'s message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(422, { code: 'import-not-a-project', error: 'The zip does not hold a Motion Studio project.' })));
    view('member');
    await screen.findByText('Copy');
    fireEvent.change(screen.getByTestId('import-project-file'), { target: { files: [zip()] } });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('The zip does not hold a Motion Studio project.'));
  });
});
