import { describe, expect, it } from 'vitest';
import { cleanChangelog } from '../src/creatives/review-publish.ts';

describe('cleanChangelog (the client changelog)', () => {
  it('drops the backslash an agent leaves before a quote, and nothing else', () => {
    expect(cleanChangelog('Versione 2: il testo \\"Motion Studio è online\\" è più grande')).toBe('Versione 2: il testo "Motion Studio è online" è più grande');
    expect(cleanChangelog('la parola \\“online\\”')).toBe('la parola “online”');
    expect(cleanChangelog('C:\\percorso e \\n restano, "virgolette" pure')).toBe('C:\\percorso e \\n restano, "virgolette" pure');
    expect(cleanChangelog('')).toBe('');
  });
});
