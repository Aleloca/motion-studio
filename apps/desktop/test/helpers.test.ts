import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { focusOnReady, shellLocale, userDataDir } from '../src/helpers.ts';

describe('desktop helpers', () => {
  it('keeps Electron\'s own data outside the Motion Studio config folder', () => {
    const appData = join(homedir(), 'Library', 'Application Support');
    expect(userDataDir(appData)).toBe(join(appData, 'Motion Studio Electron'));
    // The macOS default of defaultConfigDir() (which refuses to compute a real path under vitest, test isolation).
    expect(userDataDir(appData)).not.toBe(join(appData, 'Motion Studio'));
  });
  it('remembers a focus request that arrives before the window is ready', () => {
    const calls: string[] = [];
    const win = { isMinimized: () => true, restore: () => calls.push('restore'), focus: () => calls.push('focus') };
    const focus = focusOnReady();
    focus.request();
    expect(calls).toEqual([]);
    focus.ready(win);
    expect(calls).toEqual(['restore', 'focus']);
    focus.ready(win);
    expect(calls).toHaveLength(2); // a request is served once
    focus.request();
    expect(calls).toEqual(['restore', 'focus', 'restore', 'focus']);
  });
  it('does not focus on ready when nobody asked', () => {
    const calls: string[] = [];
    focusOnReady().ready({ isMinimized: () => false, restore: () => calls.push('restore'), focus: () => calls.push('focus') });
    expect(calls).toEqual([]);
  });
});

describe('shell language', () => {
  it('comes from the system languages through the shared resolveLocale: first supported, else English', () => {
    expect(shellLocale(['it-IT', 'en-US'])).toBe('it');
    expect(shellLocale(['de-DE', 'it'])).toBe('it');
    expect(shellLocale(['de-DE'])).toBe('en');
    expect(shellLocale([])).toBe('en');
  });
});
