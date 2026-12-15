/** The administration's shared server status: a read that started earlier never overwrites one that started later. */
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

const pending: { url: string; resolve(v: unknown): void }[] = [];
vi.mock('../src/platform/session.ts', () => ({
  call: vi.fn((_method: string, url: string) => new Promise((resolve) => { pending.push({ url, resolve }); })),
}));
const { ServerStatusProvider, useServerStatus } = await import('../src/platform/admin/serverStatus.tsx');

const storage = (held: boolean) => ({ configured: true, endpoint: null, bucket: null, held, units: 0, synced: 0, pending: 0, failing: 0, failingUnits: [], oldestUnsyncedAt: null, lastSyncAt: null, lastError: null, lastBackup: null, backupError: null });

describe('server status reads', () => {
  it('an older storage read answering after a newer one is dropped', async () => {
    const wrapper = ({ children }: { children: ReactNode }) => <ServerStatusProvider>{children}</ServerStatusProvider>;
    const { result } = renderHook(() => useServerStatus(), { wrapper });
    const reads = () => pending.filter((r) => r.url === '/api/admin/storage');
    await waitFor(() => expect(reads()).toHaveLength(1));
    // A fresh read (after a backup) starts while the first is still under way.
    let fresh: Promise<void> = Promise.resolve();
    act(() => { fresh = result.current.reloadStorage(true); });
    expect(reads()).toHaveLength(2);
    await act(async () => { reads()[1]!.resolve(storage(true)); await fresh; });
    expect(result.current.storage.value?.held).toBe(true);
    await act(async () => { reads()[0]!.resolve(storage(false)); await Promise.resolve(); });
    expect(result.current.storage.value?.held).toBe(true);
  });
});
