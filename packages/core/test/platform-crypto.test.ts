import { describe, expect, it } from 'vitest';
import {
  hashPassword, loadSecretKey, newTotpSecret, otpauthUri, randomToken, seal, sha256,
  totpCode, unseal, verifyPassword, verifyTotp,
} from '../src/platform/crypto.ts';

// base32 (RFC 4648) of ASCII "12345678901234567890"
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('platform crypto', () => {
  it('password round trip', async () => {
    const h = await hashPassword('s3cret');
    expect(h.startsWith('scrypt$16384$8$1$')).toBe(true);
    expect(await verifyPassword('s3cret', h)).toBe(true);
    expect(await verifyPassword('wrong', h)).toBe(false);
  });

  it('two hashes of one password differ', async () => {
    expect(await hashPassword('same')).not.toBe(await hashPassword('same'));
  });

  it('seal/unseal round trip and tamper detection', () => {
    const key = loadSecretKey('a'.repeat(64));
    const sealed = seal(key, 'hello');
    expect(sealed.startsWith('v1.')).toBe(true);
    expect(unseal(key, sealed)).toBe('hello');
    const parts = sealed.split('.');
    parts[3] = (parts[3]![0] === 'A' ? 'B' : 'A') + parts[3]!.slice(1);
    expect(() => unseal(key, parts.join('.'))).toThrow();
  });

  it('unseal rejects a truncated auth tag', () => {
    const key = loadSecretKey('a'.repeat(64));
    const parts = seal(key, 'hello').split('.');
    parts[2] = Buffer.from(parts[2]!, 'base64url').subarray(0, 4).toString('base64url');
    expect(() => unseal(key, parts.join('.'))).toThrow();
  });

  it('loadSecretKey rejects 31 bytes', () => {
    expect(() => loadSecretKey('ab'.repeat(31))).toThrow(/32 bytes/);
    expect(() => loadSecretKey(undefined)).toThrow(/32 bytes/);
    expect(loadSecretKey(Buffer.alloc(32, 7).toString('base64')).length).toBe(32);
  });

  it('random tokens and sha256', () => {
    expect(randomToken()).not.toBe(randomToken());
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('RFC 6238 vector', () => {
    expect(totpCode(RFC_SECRET, Math.floor(59 / 30))).toBe('287082');
    expect(totpCode(RFC_SECRET, Math.floor(1111111109 / 30))).toBe('081804');
  });

  it('verifyTotp accepts ±1 step and refuses reuse', () => {
    const s = newTotpSecret();
    const now = 1_700_000_000_000;
    const step = Math.floor(now / 1000 / 30);
    expect(verifyTotp(s, totpCode(s, step), now, null)).toBe(step);
    expect(verifyTotp(s, totpCode(s, step - 1), now, null)).toBe(step - 1);
    expect(verifyTotp(s, totpCode(s, step + 1), now, null)).toBe(step + 1);
    expect(verifyTotp(s, totpCode(s, step + 2), now, null)).toBeNull();
    const code = totpCode(s, step);
    expect(verifyTotp(s, code, now, step)).toBeNull();
  });

  it('otpauthUri', () => {
    const u = otpauthUri(RFC_SECRET, 'a@b.test');
    expect(u).toContain('secret=' + RFC_SECRET);
    expect(u).toContain('issuer=Motion%20Studio');
    expect(u).toContain('period=30');
    expect(u).toContain('digits=6');
  });
});
