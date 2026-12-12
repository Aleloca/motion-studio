import { describe, expect, it, vi } from 'vitest';
import { messages } from '@motion-studio/shared';
import { bootStep, connectStep, connectingState, redirectedState } from '../src/main-flow.ts';

const it_ = messages('it').desktop;
const en = messages('en').desktop;
const info = { version: '0.2.0', previewOrigin: 'https://preview.studio.example.com' };

describe('bootStep', () => {
  it('no address → address page', () => {
    expect(bootStep({ saved: null, info: null }, it_)).toEqual({ kind: 'address-page' });
  });

  it('saved and reachable → load origin', () => {
    expect(bootStep({ saved: 'https://studio.example.com', info }, it_))
      .toEqual({ kind: 'load', origin: 'https://studio.example.com', previewOrigin: 'https://preview.studio.example.com' });
  });

  it('saved and unreachable → address page with message and the address filled', () => {
    expect(bootStep({ saved: 'https://studio.example.com', info: { error: 'unreachable' } }, it_)).toEqual({
      kind: 'address-page', address: 'https://studio.example.com', retry: true,
      message: 'Non riesco a raggiungere https://studio.example.com. Riprova o cambia indirizzo.',
    });
    expect(bootStep({ saved: 'https://studio.example.com', info: { error: 'unreachable' } }, en)).toMatchObject({
      message: "Can't reach https://studio.example.com. Try again or change the address.",
    });
  });

  it('saved but no longer a Motion Studio server → address page saying so, the address filled', () => {
    expect(bootStep({ saved: 'https://studio.example.com', info: { error: 'not-motion-studio' } }, it_)).toEqual({
      kind: 'address-page', address: 'https://studio.example.com', retry: true, message: 'Questo indirizzo non è un server Motion Studio',
    });
  });
});

describe('connectStep', () => {
  it('parses, asks the server, and answers the origin and the preview origin', async () => {
    const fetchInfo = vi.fn(async () => info);
    expect(await connectStep('studio.example.com', fetchInfo, it_)).toEqual({ ok: true, origin: 'https://studio.example.com', previewOrigin: info.previewOrigin });
    expect(fetchInfo).toHaveBeenCalledWith('https://studio.example.com');
  });

  it('says what is wrong with the address, in plain words, without asking any server', async () => {
    const fetchInfo = vi.fn(async () => info);
    expect(await connectStep('', fetchInfo, it_)).toEqual({ ok: false, message: 'Questo indirizzo non è valido' });
    expect(await connectStep('https://a b', fetchInfo, it_)).toEqual({ ok: false, message: 'Questo indirizzo non è valido' });
    expect(await connectStep('http://studio.example.com', fetchInfo, it_)).toEqual({ ok: false, message: 'Usa un indirizzo https://' });
    expect(await connectStep('studio.example.com/app', fetchInfo, it_)).toEqual({ ok: false, message: "Scrivi solo l'indirizzo del server, senza percorso" });
    expect(fetchInfo).not.toHaveBeenCalled();
  });

  it('an unreachable server or another site says so', async () => {
    expect(await connectStep('studio.example.com', async () => ({ error: 'unreachable' as const }), it_))
      .toEqual({ ok: false, message: 'Non riesco a raggiungere https://studio.example.com' });
    expect(await connectStep('studio.example.com', async () => ({ error: 'not-motion-studio' as const }), it_))
      .toEqual({ ok: false, message: 'Questo indirizzo non è un server Motion Studio' });
  });

  it('a non-string address is invalid', async () => {
    expect(await connectStep(42 as unknown as string, async () => info, it_)).toEqual({ ok: false, message: 'Questo indirizzo non è valido' });
  });
});

describe('never a blank window (Review Focus 3)', () => {
  it('a saved server: the address page shows at once, the address filled and «Collegamento…» running, before any answer', () => {
    expect(connectingState('https://studio.example.com')).toEqual({ address: 'https://studio.example.com', connecting: true });
  });

  it('a cross-origin redirect of the server page (an SSO proxy): the address page, the address filled, a plain message and «Riprova»', () => {
    expect(redirectedState('https://studio.example.com', it_)).toEqual({
      address: 'https://studio.example.com', retry: true,
      message: 'https://studio.example.com rimanda a un altro indirizzo, che l\'app non apre. Riprova o cambia indirizzo.',
    });
    expect(redirectedState('https://studio.example.com', en).message)
      .toBe('https://studio.example.com sends the app to another address, which it does not open. Try again or change the address.');
  });
});
