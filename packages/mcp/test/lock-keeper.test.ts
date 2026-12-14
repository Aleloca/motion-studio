import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type Api } from '../src/client.ts';
import { LockKeeper } from '../src/lock-keeper.ts';

const LINK = { server: 'https://ms.test', workspaceId: 'w1', project: 'acme' };

interface Call { method: string; path: string; body: unknown }

function fakeApi(answer: (c: Call) => unknown = () => ({})) {
  const calls: Call[] = [];
  const api = {
    request: vi.fn(async (method: string, path: string, body?: unknown) => {
      const c = { method, path, body };
      calls.push(c);
      const r = answer(c);
      if (r instanceof Error) throw r;
      return r ?? { project: 'acme', scope: (body as { scope: string }).scope };
    }),
  } as unknown as Api;
  return { api, calls };
}

beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
afterEach(() => vi.useRealTimers());

describe('LockKeeper', () => {
  it('hold posts the lock, then heartbeats every 30 s with active: true', async () => {
    const { api, calls } = fakeApi((c) => (c.path.endsWith('/locks') ? { project: 'acme', scope: 'promo' } : {}));
    const k = new LockKeeper(api, LINK);
    await k.hold('promo');
    expect(calls).toEqual([{ method: 'POST', path: '/api/w/w1/locks', body: { project: 'acme', scope: 'promo' } }]);
    expect(k.held()).toEqual(['promo']);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls[1]).toEqual({ method: 'POST', path: '/api/w/w1/locks/heartbeat', body: { project: 'acme', scope: 'promo', active: true } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(3);
    k.stop();
  });

  it('after 10 minutes without touched(), heartbeats carry active: false; touched() makes them active again', async () => {
    const { api, calls } = fakeApi();
    const k = new LockKeeper(api, LINK);
    await k.hold('promo');
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect((calls.at(-1)!.body as { active: boolean }).active).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect((calls.at(-1)!.body as { active: boolean }).active).toBe(false);
    k.touched();
    await vi.advanceTimersByTimeAsync(30_000);
    expect((calls.at(-1)!.body as { active: boolean }).active).toBe(true);
    k.stop();
  });

  it('releaseAll sends DELETE for each lock and stops the heartbeats', async () => {
    const { api, calls } = fakeApi();
    const k = new LockKeeper(api, LINK);
    await k.hold('promo');
    await k.hold('@project');
    await k.releaseAll();
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([
      { method: 'DELETE', path: '/api/w/w1/locks', body: { project: 'acme', scope: 'promo' } },
      { method: 'DELETE', path: '/api/w/w1/locks', body: { project: 'acme', scope: '@project' } },
    ]);
    expect(k.held()).toEqual([]);
    const n = calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(n);
  });

  it('a 423 heartbeat drops the scope and says why in the next answer', async () => {
    const { api, calls } = fakeApi((c) =>
      c.path.endsWith('/heartbeat')
        ? new ApiError(423, 'Motion Studio: locked', 'locked', undefined, { code: 'locked', lock: { scope: 'promo', holder: { userId: 'u2', name: 'Bob' } } })
        : undefined,
    );
    const k = new LockKeeper(api, LINK);
    await k.hold('promo');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(k.held()).toEqual([]);
    expect(k.drainNotes()).toEqual([expect.stringContaining('Bob holds it now')]);
    expect(k.drainNotes()).toEqual([]);
    const n = calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(n);
  });

  it('a network failure keeps the lock and tries again at the next beat', async () => {
    let fail = true;
    const { api, calls } = fakeApi((c) => (c.path.endsWith('/heartbeat') && fail ? new Error('ECONNRESET') : undefined));
    const k = new LockKeeper(api, LINK);
    await k.hold('promo');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(k.held()).toEqual(['promo']);
    fail = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls.filter((c) => c.path.endsWith('/heartbeat'))).toHaveLength(2);
    k.stop();
  });

  it('a variant locks its host: unlock of foo~b releases foo and no heartbeat takes it again', async () => {
    const { api, calls } = fakeApi((c) => (c.method === 'POST' && c.path.endsWith('/locks') ? { project: 'acme', scope: 'foo' } : undefined));
    const k = new LockKeeper(api, LINK);
    await k.hold('foo~b');
    expect(k.held()).toEqual(['foo']);
    await k.release('foo~b');
    expect(calls.at(-1)).toEqual({ method: 'DELETE', path: '/api/w/w1/locks', body: { project: 'acme', scope: 'foo' } });
    expect(k.held()).toEqual([]);
    const n = calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(n);
    await k.hold('foo~c');
    k.forget(['foo~c']);
    expect(k.held()).toEqual([]);
  });

  it('with an Api provider, every call uses the current sign-in (a new login after a revoked token)', async () => {
    const used: string[] = [];
    const make = (token: string) => ({
      request: vi.fn(async (_m: string, _p: string, body?: unknown) => {
        used.push(token);
        return { project: 'acme', scope: (body as { scope: string }).scope };
      }),
    }) as unknown as Api;
    let current = make('old');
    const k = new LockKeeper(async () => current, LINK);
    await k.hold('promo');
    await vi.advanceTimersByTimeAsync(30_000);
    current = make('new');
    await vi.advanceTimersByTimeAsync(30_000);
    await k.release('promo');
    expect(used).toEqual(['old', 'old', 'new', 'new']);
  });

  it('signed out (the Api provider throws): the locks are dropped with a note, no more beats', async () => {
    let signedIn = true;
    const { api, calls } = fakeApi();
    const k = new LockKeeper(async () => {
      if (!signedIn) throw new Error('The sign-in to https://ms.test expired. Use the login tool again.');
      return api;
    }, LINK);
    await k.hold('promo');
    signedIn = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(k.held()).toEqual([]);
    expect(k.drainNotes()).toEqual(['The lock on promo is no longer kept: The sign-in to https://ms.test expired. Use the login tool again.']);
    const n = calls.length;
    signedIn = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(n);
  });
});
