import { describe, expect, it, vi } from 'vitest';
import { setLocale, t } from '../src/i18n.ts';
import { CONFIRM_TTL_MS, DRAFTS_UNSAVED, countArg, createDraftGuard, draftsPrompt, registerDraftGuard, reloadPrompt, unloadWithoutAsking } from '../src/render-guard.ts';

// Server phase 6: renders run on the server, so only the editor's unsaved drafts (Phase 10b) make a close, a quit or a
// change of server ask first.

describe('draft guard IPC', () => {
  const setup = (trusted = true) => {
    const handlers: Record<string, (e: unknown, arg: unknown) => unknown> = {};
    const guard = createDraftGuard({ ask: vi.fn(async () => true) });
    registerDraftGuard({ handle: (ch, fn) => { handlers[ch] = fn as never; } }, { trusted: () => trusted, guard, invalid: () => new Error('Invalid request') });
    return { handlers, call: (arg: unknown) => handlers[DRAFTS_UNSAVED]!({ sender: 'win' }, arg), guard };
  };
  it('accepts a whole count from 0 to 1000 only', () => {
    expect(countArg(0)).toBe(0);
    expect(countArg(3)).toBe(3);
    for (const bad of [-1, 1.5, 1001, Number.NaN, '2', null, undefined, {}, [2], true]) expect(countArg(bad)).toBeNull();
  });
  it('the page reports a whole count over its own channel, from the app page only', () => {
    const s = setup();
    s.call(2);
    expect(s.guard.drafts()).toBe(2);
    expect(() => s.call(-1)).toThrow('Invalid request');
    expect(s.guard.drafts()).toBe(2);
    const u = setup(false);
    expect(() => u.call(1)).toThrow('Invalid request');
    expect(u.guard.drafts()).toBe(0);
  });
  it('only drafts ask: there is no render channel any more', () => {
    const s = setup();
    expect(Object.keys(s.handlers)).toEqual([DRAFTS_UNSAVED]);
    expect(DRAFTS_UNSAVED).toBe('ms:drafts-unsaved');
  });
});

describe('createDraftGuard', () => {
  it('no draft: closes without asking', async () => {
    const ask = vi.fn(async () => true);
    const g = createDraftGuard({ ask });
    expect(await g.mayClose()).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });
  it('a draft: asks with the count, and remembers a yes for the rest of the quit', async () => {
    const ask = vi.fn(async () => true);
    const g = createDraftGuard({ ask });
    g.setDrafts(1);
    expect(g.confirmed()).toBe(false);
    expect(await g.mayClose()).toBe(true);
    expect(ask).toHaveBeenCalledWith(1);
    expect(g.confirmed()).toBe(true);
    expect(await g.mayClose()).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
  });
  it('a no keeps the window, and asks again next time', async () => {
    const ask = vi.fn(async () => false);
    const g = createDraftGuard({ ask });
    g.setDrafts(2);
    expect(await g.mayClose()).toBe(false);
    expect(await g.mayClose()).toBe(false);
    expect(ask).toHaveBeenCalledTimes(2);
  });
  it('one question at a time (a close and a quit together)', async () => {
    let answer: (v: boolean) => void = () => {};
    const ask = vi.fn(() => new Promise<boolean>((r) => { answer = r; }));
    const g = createDraftGuard({ ask });
    g.setDrafts(1);
    const a = g.mayClose();
    const b = g.mayClose();
    answer(true);
    expect(await a).toBe(true);
    expect(await b).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
  });
  it('drafts saved while the question was open: the window closes whatever the answer', async () => {
    let answer: (v: boolean) => void = () => {};
    const g = createDraftGuard({ ask: () => new Promise<boolean>((r) => { answer = r; }) });
    g.setDrafts(1);
    const closing = g.mayClose();
    g.setDrafts(0);
    answer(false);
    expect(await closing).toBe(true);
    expect(g.confirmed()).toBe(false);
  });
  it('a yes is forgotten when the quit did not happen: another draft, or after a minute', async () => {
    let now = 1000;
    const ask = vi.fn(async () => true);
    const g = createDraftGuard({ ask, now: () => now });
    g.setDrafts(1);
    expect(await g.mayClose()).toBe(true);
    expect(g.confirmed()).toBe(true);
    g.setDrafts(2);
    expect(g.confirmed()).toBe(false);
    expect(await g.mayClose()).toBe(true);
    expect(ask).toHaveBeenCalledTimes(2);
    now += CONFIRM_TTL_MS;
    expect(g.confirmed()).toBe(false);
    expect(await g.mayClose()).toBe(true);
    expect(ask).toHaveBeenCalledTimes(3);
  });
  it('the prompt asks about the edits, keeping the editor as the default and Escape', () => {
    setLocale('en');
    const p = draftsPrompt(t().desktop, 2);
    expect(p.message).toBe('You have unsaved edits in 2 editors');
    expect(p.buttons).toEqual(['Discard and quit', 'Keep editing']);
    expect(p.defaultId).toBe(1);
    expect(p.cancelId).toBe(1);
    setLocale('it');
  });
});

describe('reload with unsaved drafts (final review I3)', () => {
  it('asks "Discard and reload" / "Keep editing", Keep being the default and Escape, in both languages', () => {
    setLocale('en');
    const en = reloadPrompt(t().desktop, 2);
    expect(en).toMatchObject({ buttons: ['Discard and reload', 'Keep editing'], defaultId: 1, cancelId: 1 });
    expect(en.message).toContain('2 editors');
    expect(en.detail).toMatch(/Reloading discards/);
    setLocale('it');
    expect(reloadPrompt(t().desktop, 1).buttons).toEqual(['Scarta e ricarica', 'Continua a modificare']);
  });
  it('an unload goes on without asking only when quitting, already confirmed, or no draft is left', () => {
    const g = createDraftGuard({ ask: async () => true });
    expect(unloadWithoutAsking(g, false)).toBe(true); // no draft
    g.setDrafts(1);
    expect(unloadWithoutAsking(g, false)).toBe(false);
    expect(unloadWithoutAsking(g, true)).toBe(true);
    return g.mayClose().then(() => { expect(unloadWithoutAsking(g, false)).toBe(true); });
  });
});

describe('«Cambia server…» with unsaved drafts', () => {
  it('asks through the drafts question: discard and change server, or keep editing (the default and Escape)', async () => {
    const { changeServerPrompt } = await import('../src/render-guard.ts');
    setLocale('it');
    expect(changeServerPrompt(t().desktop, 1)).toMatchObject({
      message: "Hai modifiche non salvate nell'editor", buttons: ['Scarta e cambia server', 'Continua a modificare'], defaultId: 1, cancelId: 1,
    });
  });
});
