import { describe, expect, it } from 'vitest';
import { encodeQr, qrPath } from '../src/platform/qr.ts';

const URI = 'otpauth://totp/Motion%20Studio:ada%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=Motion%20Studio&algorithm=SHA1&digits=6&period=30';
const rows = (m: ReturnType<typeof encodeQr>, ...at: number[]) => at.map((y) => m.modules[y]!.map((d) => (d ? '1' : '0')).join(''));

describe('QR encoder', () => {
  // The expected rows come from an encoding that an independent decoder (OpenCV's QRCodeDetector) read back as exactly URI.
  it('encodes an otpauth URI as version 8 (49 modules) with the known modules', () => {
    const m = encodeQr(URI);
    expect(m.version).toBe(8);
    expect(m.size).toBe(49);
    expect(rows(m, 0, 1, 24, 48)).toEqual([
      '1111111000010100100010011000001101001100101111111',
      '1000001000001010100101101101011001001111101000001',
      '1001101010010011010111101010010100011000101011101',
      '1111111010100100111111010100100111101001010000111',
    ]);
  });
  it('draws the finder and timing patterns, the dark module and a valid format word', () => {
    const m = encodeQr(URI);
    const dark = (x: number, y: number) => m.modules[y]![x]!;
    for (const [x, y] of [[0, 0], [m.size - 7, 0], [0, m.size - 7]] as const) {
      expect([0, 6].every((d) => dark(x + d, y) && dark(x, y + d) && dark(x + 6, y + d))).toBe(true);
      expect(dark(x + 3, y + 3)).toBe(true);
      expect(dark(x + 1, y + 1)).toBe(false);
    }
    for (let i = 8; i < m.size - 8; i++) expect([dark(i, 6), dark(6, i)]).toEqual([i % 2 === 0, i % 2 === 0]);
    expect(dark(8, m.size - 8)).toBe(true);
    // The format bits around the top-left finder hold a codeword of the BCH(15,5) code.
    const at = (i: number): [number, number] => (i < 6 ? [8, i] : i === 6 ? [8, 7] : i === 7 ? [8, 8] : i === 8 ? [7, 8] : [14 - i, 8]);
    const bits = Array.from({ length: 15 }, (_, i) => (dark(...at(i)) ? 1 : 0));
    const word = bits.reduce<number>((n, b, i) => n | (b << i), 0) ^ 0x5412;
    let rem = word;
    for (let i = 14; i >= 10; i--) if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
    expect(rem).toBe(0);
  });
  it('picks the smallest version that fits and refuses text that is too long', () => {
    expect(encodeQr('hi').version).toBe(1);
    expect(encodeQr('x'.repeat(100)).version).toBe(6);
    expect(encodeQr('z'.repeat(213)).version).toBe(10);
    expect(() => encodeQr('z'.repeat(214))).toThrow();
  });
  it('turns the matrix into one SVG path with a quiet zone', () => {
    const { d, side } = qrPath(encodeQr('hi'));
    expect(side).toBe(21 + 8);
    expect(d.startsWith('M4 4h1v1h-1z')).toBe(true);
  });
});
