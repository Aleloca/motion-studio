import { render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useServerEvents } from '../src/useServerEvents.ts';
import { setProbeMe, TEST_WORKSPACE_ID, workspacePath } from './fixtures/me.ts';

const urls: string[] = [];
const sockets: FakeWebSocket[] = [];
class FakeWebSocket {
  onmessage: unknown; onclose: (() => void) | null = null; onerror: unknown;
  constructor(url: string) { urls.push(url); sockets.push(this); }
  close() { this.onclose?.(); }
}
function Probe() { useServerEvents(); return null; }

afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); history.replaceState(null, '', '/'); urls.length = 0; sockets.length = 0; });

describe('useServerEvents', () => {
  it('the events socket url has no t= parameter', () => {
    // What the single-user core's link used to carry, and what an old build left in storage: neither reaches the socket.
    localStorage.setItem('motion-studio-ui-token', 'cd'.repeat(32));
    history.replaceState(null, '', `/w/${TEST_WORKSPACE_ID}/#t=${'cd'.repeat(32)}`);
    vi.stubGlobal('WebSocket', FakeWebSocket);
    render(<Probe />);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(new RegExp(`/api/w/${TEST_WORKSPACE_ID}/events$`));
    expect(urls[0]).not.toContain('t=');
  });
  it('a dropped socket reconnects while the session is alive, and stops once it is signed out', async () => {
    history.replaceState(null, '', workspacePath());
    vi.stubGlobal('WebSocket', FakeWebSocket);
    render(<Probe />);
    sockets[0]!.onclose!();
    await waitFor(() => expect(urls).toHaveLength(2), { timeout: 3000 });
    setProbeMe(null);
    sockets[1]!.onclose!();
    await new Promise((r) => setTimeout(r, 1500));
    expect(urls).toHaveLength(2);
  });
});
