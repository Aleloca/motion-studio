import { describe, expect, it, vi } from 'vitest';
import { fetchServerInfo } from '../src/server-info.ts';

const answer = (status: number, body: unknown) => vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));

describe('fetchServerInfo', () => {
  it('asks GET <server>/api/server-info and answers version and previewOrigin', async () => {
    const f = answer(200, { version: '0.2.0', previewOrigin: 'https://preview.studio.example.com' });
    expect(await fetchServerInfo('https://studio.example.com', f)).toEqual({ version: '0.2.0', previewOrigin: 'https://preview.studio.example.com' });
    expect(f).toHaveBeenCalledOnce();
    expect((f.mock.calls[0] as unknown[])[0]).toBe('https://studio.example.com/api/server-info');
  });

  it('unreachable on timeout', async () => {
    vi.useFakeTimers();
    try {
      const f = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      }));
      const p = fetchServerInfo('https://studio.example.com', f as unknown as typeof fetch);
      await vi.advanceTimersByTimeAsync(7_999);
      let settled = false;
      void p.then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(await p).toEqual({ error: 'unreachable' });
    } finally { vi.useRealTimers(); }
  });

  it('unreachable on a network error or a 5xx', async () => {
    expect(await fetchServerInfo('https://studio.example.com', vi.fn(async () => { throw new TypeError('fetch failed'); }))).toEqual({ error: 'unreachable' });
    expect(await fetchServerInfo('https://studio.example.com', answer(502, 'Bad gateway'))).toEqual({ error: 'unreachable' });
  });

  it("not-motion-studio when previewOrigin is missing or on the server's host", async () => {
    const s = 'https://studio.example.com';
    for (const body of [
      { version: '0.2.0' },
      { version: '0.2.0', previewOrigin: 'https://studio.example.com' },
      { version: '0.2.0', previewOrigin: 'https://studio.example.com:8443' },
      { version: '0.2.0', previewOrigin: 'http://studio.example.com' },
      { version: '0.2.0', previewOrigin: 'https://preview.studio.example.com/path' },
      { version: '0.2.0', previewOrigin: 'ftp://preview.studio.example.com' },
      { version: '0.2.0', previewOrigin: 42 },
      { previewOrigin: 'https://preview.studio.example.com' },
      'not json',
    ]) {
      expect(await fetchServerInfo(s, answer(200, body)), JSON.stringify(body)).toEqual({ error: 'not-motion-studio' });
    }
    expect(await fetchServerInfo(s, answer(404, { error: 'Not found' }))).toEqual({ error: 'not-motion-studio' });
  });

  it('a redirect is not a Motion Studio answer (Node answers the 3xx, Electron net.fetch throws)', async () => {
    expect(await fetchServerInfo('https://studio.example.com', answer(302, ''))).toEqual({ error: 'not-motion-studio' });
    expect(await fetchServerInfo('https://studio.example.com', vi.fn(async () => { throw new Error('Redirect was cancelled'); }))).toEqual({ error: 'not-motion-studio' });
    const f = answer(200, {});
    await fetchServerInfo('https://studio.example.com', f);
    expect((f.mock.calls[0] as unknown[])[1]).toMatchObject({ redirect: 'manual', credentials: 'omit' });
  });

  it('a loopback server with a *.localhost preview is fine', async () => {
    expect(await fetchServerInfo('http://127.0.0.1:4400', answer(200, { version: '0.2.0', previewOrigin: 'http://preview.localhost:4400' })))
      .toEqual({ version: '0.2.0', previewOrigin: 'http://preview.localhost:4400' });
  });
});
