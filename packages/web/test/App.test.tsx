import type { DoctorCheck, WorkspaceInfo } from '@motion-studio/shared';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api.ts';
import { App } from '../src/App.tsx';
import { resetSessionForTests } from '../src/platform/session.ts';
import { setProbeMe, signedInMe, TEST_WORKSPACE_ID, workspacePath } from './fixtures/me.ts';

vi.mock('../src/api.ts', () => ({
  ApiError: class extends Error {},
  api: {
    getDoctor: vi.fn(),
    getWorkspace: vi.fn(),
    createProject: vi.fn(),
    updateSettings: vi.fn(),
    listProjects: vi.fn(() => Promise.resolve([])),
    getSecrets: vi.fn(() => Promise.resolve([])),
  },
}));

class FakeWebSocket {
  onmessage: unknown; onclose: unknown; onerror: unknown;
  close() {}
}

const NOT_READY = 'Il server non è ancora pronto. Rivolgiti a un amministratore.';
const okChecks: DoctorCheck[] = [{ id: 'git', label: 'Git', ok: true, required: true, message: 'Installato' }];
const settings = { schemaVersion: 1 as const, maxConcurrentJobs: 2, expertMode: false, theme: 'system' as const, model: null, sandboxMode: 'auto' as const, extraAllowedDomains: [] as string[], confirmPaidProviders: true, autoApproveSandboxed: true, exportNamePattern: '{title}-{format}-v{v}', agentLiveInput: false, agentInterrupt: false };

function start(workspace: Promise<WorkspaceInfo>, doctor: Promise<DoctorCheck[]> = Promise.resolve(okChecks)) {
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.mocked(api.getDoctor).mockReturnValue(doctor);
  vi.mocked(api.getWorkspace).mockReturnValue(workspace);
  render(<App />);
}

describe('App startup', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); history.replaceState(null, '', '/'); });
  it('App renders PlatformApp for a signed-in member, sign-in for signed-out', async () => {
    history.replaceState(null, '', '/');
    start(Promise.resolve({ path: '/w', settings, error: null }));
    // The member lands in their one workspace, with the workspace app inside.
    expect(await screen.findByRole('button', { name: /^Attività/ })).toBeTruthy();
    expect(location.pathname).toBe(`/w/${TEST_WORKSPACE_ID}/`);
    expect(screen.queryByRole('heading', { name: 'Accedi a Motion Studio' })).toBeNull();
    cleanup();
    vi.clearAllMocks();
    // Signed out: the sign-in screen, and nothing of the workspace app is asked for.
    setProbeMe(null);
    resetSessionForTests();
    history.replaceState(null, '', '/');
    start(Promise.resolve({ path: '/w', settings, error: null }));
    expect(await screen.findByRole('heading', { name: 'Accedi a Motion Studio' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Attività/ })).toBeNull();
    expect(api.getWorkspace).not.toHaveBeenCalled();
  });
  it('a server that cannot be read shows the not-ready notice, with the reason for a server admin', async () => {
    setProbeMe(signedInMe({ isAdmin: true }));
    history.replaceState(null, '', workspacePath());
    start(Promise.reject(new Error('Failed to fetch')), Promise.reject(new Error('Failed to fetch')));
    expect(await screen.findByText(NOT_READY)).toBeTruthy();
    // The reason, in the system checks' own alert (with "Check again").
    expect(screen.getByRole('alert').textContent).toMatch(/Failed to fetch/);
    expect(screen.queryByRole('button', { name: /^Attività/ })).toBeNull();
  });
  it('shows an error when saving settings fails', async () => {
    setProbeMe(signedInMe({ role: 'admin' }));
    history.replaceState(null, '', workspacePath('#/settings'));
    start(Promise.resolve({ path: '/w', settings, error: null }));
    vi.mocked(api.updateSettings).mockRejectedValue(new Error('disco pieno'));
    // The theme moved from the top bar to Settings → General.
    await userEvent.click(await screen.findByRole('radio', { name: 'Scuro' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Impossibile salvare le impostazioni: disco pieno'));
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
  });
  it('the theme chosen in Settings changes data-theme', async () => {
    setProbeMe(signedInMe({ role: 'admin' }));
    history.replaceState(null, '', workspacePath('#/settings/general'));
    start(Promise.resolve({ path: '/w', settings, error: null }));
    vi.mocked(api.updateSettings).mockImplementation(async (patch) => ({ ...settings, ...patch }));
    await userEvent.click(await screen.findByRole('radio', { name: 'Scuro' }));
    await waitFor(() => expect(document.documentElement.getAttribute('data-theme')).toBe('dark'));
    expect(api.updateSettings).toHaveBeenCalledWith({ theme: 'dark' });
    expect(screen.getByRole('radio', { name: 'Scuro' }).getAttribute('aria-checked')).toBe('true');
    await userEvent.click(screen.getByRole('radio', { name: 'Sistema' }));
    await waitFor(() => expect(document.documentElement.hasAttribute('data-theme')).toBe(false));
    // Expert mode is gone (spec §3.2).
    expect(screen.queryByText(/esperto/i)).toBeNull();
  });
  it('sends an old Agent console link to the project creatives, without a history entry', async () => {
    history.replaceState(null, '', workspacePath('#/p/acme/console'));
    const length = history.length;
    start(new Promise(() => {}));
    await waitFor(() => expect(location.hash).toBe('#/p/acme'));
    expect(history.length).toBe(length);
  });
  it('does not show the not-ready notice when only the optional sandbox check fails', async () => {
    const checks: DoctorCheck[] = [...okChecks, { id: 'sandbox', label: 'Sandbox', ok: false, required: false, message: 'Non disponibile' }];
    start(Promise.resolve({ path: '/w', settings, error: null }), Promise.resolve(checks));
    expect(await screen.findByRole('button', { name: /^Attività/ })).toBeTruthy();
    expect(screen.queryByText(NOT_READY)).toBeNull();
  });
  it('a required check that fails shows the not-ready notice instead of the workspace', async () => {
    const failing: DoctorCheck[] = [{ id: 'git', label: 'Git', ok: false, required: true, message: 'Non trovato', fix: 'brew install git' }];
    history.replaceState(null, '', workspacePath());
    start(Promise.resolve({ path: '/w', settings, error: null }), Promise.resolve(failing));
    expect(await screen.findByText(NOT_READY)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Attività/ })).toBeNull();
    // A member is told to ask an admin; only a server admin sees which check fails.
    expect(screen.queryByText('Git: Non trovato')).toBeNull();
  });
});

describe('App notifications', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); history.replaceState(null, '', '/'); });
  it('survives a Notification constructor that throws', async () => {
    let sockets: FakeEventsSocket[] = [];
    class FakeEventsSocket { onmessage: ((e: { data: string }) => void) | null = null; onclose: unknown; onerror: unknown; constructor() { sockets.push(this); } close() {} }
    class ThrowingNotification { static permission = 'granted'; constructor() { throw new Error('Illegal constructor'); } }
    vi.stubGlobal('Notification', ThrowingNotification);
    // A workspace admin: the request of a job they did not start still calls for their attention.
    setProbeMe(signedInMe({ role: 'admin' }));
    history.replaceState(null, '', workspacePath());
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    vi.mocked(api.getDoctor).mockReturnValue(Promise.resolve(okChecks));
    vi.mocked(api.getWorkspace).mockReturnValue(Promise.resolve({ path: '/w', settings, error: null }));
    vi.stubGlobal('WebSocket', FakeEventsSocket);
    render(<App />);
    await screen.findByRole('button', { name: /^Attività/ });
    const approval = { id: 'a1', jobId: 'j1', projectSlug: 'acme', creativeSlug: null, kind: 'tool', title: 'Eseguire un comando', detail: 'ls', toolName: 'Bash', alwaysRule: null, explanation: null, agentReason: null, createdAt: 'x', expiresAt: '2026-10-08T10:10:00.000Z' };
    act(() => sockets.at(-1)!.onmessage!({ data: JSON.stringify({ type: 'approval', approval }) }));
    expect(await screen.findByRole('button', { name: 'Attività, 1 in attesa' })).toBeTruthy();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    sockets = [];
  });
});

