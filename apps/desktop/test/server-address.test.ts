import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseServerAddress, readServerAddress, writeServerAddress } from '../src/server-address.ts';

const dirs: string[] = [];
const scratch = () => { const d = mkdtempSync(join(tmpdir(), 'ms-shell-address-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe('parseServerAddress', () => {
  it('bare host gets https', () => {
    expect(parseServerAddress('studio.example.com')).toEqual({ ok: true, origin: 'https://studio.example.com' });
    expect(parseServerAddress('  Studio.Example.com:8443/ ')).toEqual({ ok: true, origin: 'https://studio.example.com:8443' });
    expect(parseServerAddress('https://studio.example.com:443')).toEqual({ ok: true, origin: 'https://studio.example.com' });
  });

  it('empty is empty', () => {
    expect(parseServerAddress('')).toEqual({ ok: false, reason: 'empty' });
    expect(parseServerAddress('   ')).toEqual({ ok: false, reason: 'empty' });
  });

  it('http to a remote host is insecure', () => {
    expect(parseServerAddress('http://studio.example.com')).toEqual({ ok: false, reason: 'insecure' });
    expect(parseServerAddress('http://192.168.1.10:4400')).toEqual({ ok: false, reason: 'insecure' });
    expect(parseServerAddress('http://localhost.example.com')).toEqual({ ok: false, reason: 'insecure' });
    expect(parseServerAddress('http://127.0.0.2')).toEqual({ ok: false, reason: 'insecure' });
  });

  it('http://127.0.0.1:4400 and http://preview.localhost are accepted', () => {
    expect(parseServerAddress('http://127.0.0.1:4400')).toEqual({ ok: true, origin: 'http://127.0.0.1:4400' });
    expect(parseServerAddress('http://preview.localhost')).toEqual({ ok: true, origin: 'http://preview.localhost' });
    expect(parseServerAddress('http://localhost:3000')).toEqual({ ok: true, origin: 'http://localhost:3000' });
  });

  it('edge cases: IPv6 loopback over http is insecure, upper case is lowercased, a backslash never smuggles a .localhost host', () => {
    expect(parseServerAddress('http://[::1]')).toEqual({ ok: false, reason: 'insecure' });
    expect(parseServerAddress('http://[::1]:4400')).toEqual({ ok: false, reason: 'insecure' });
    expect(parseServerAddress('HTTP://LOCALHOST:4400')).toEqual({ ok: true, origin: 'http://localhost:4400' });
    expect(parseServerAddress('HTTPS://Studio.EXAMPLE.com')).toEqual({ ok: true, origin: 'https://studio.example.com' });
    expect(parseServerAddress('http://evil.com\\.localhost').ok).toBe(false);
    expect(parseServerAddress('http://evil.com\\.localhost')).toEqual({ ok: false, reason: 'has-path' });
    expect(parseServerAddress('http://evil.com%5C.localhost').ok).toBe(false);
  });

  it('a path, query or user:pass is has-path or invalid', () => {
    for (const s of ['https://studio.example.com/app', 'https://studio.example.com/?x=1', 'https://studio.example.com?', 'https://studio.example.com#top',
      'studio.example.com/w/1', 'https://studio.example.com\\app']) {
      expect(parseServerAddress(s), s).toEqual({ ok: false, reason: 'has-path' });
    }
    for (const s of ['https://user:pass@studio.example.com', 'user@studio.example.com', 'ftp://studio.example.com', 'file:///etc/passwd',
      'javascript:alert(1)', 'https://', 'https://exa mple.com', 'https://[zz]', 'localhost:abc']) {
      expect(parseServerAddress(s), s).toEqual({ ok: false, reason: 'invalid' });
    }
  });
});

describe('shell.json', () => {
  it('write is 0600 and read returns the origin', () => {
    const d = scratch();
    expect(readServerAddress(d)).toBeNull();
    writeServerAddress(d, 'https://studio.example.com');
    const file = join(d, 'shell.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ server: 'https://studio.example.com' });
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readServerAddress(d)).toBe('https://studio.example.com');
    writeServerAddress(d, 'http://127.0.0.1:4400');
    expect(readServerAddress(d)).toBe('http://127.0.0.1:4400');
  });

  it('a damaged file, or one with anything but an origin, reads as none', () => {
    const d = scratch();
    const file = join(d, 'shell.json');
    for (const body of ['{', '[]', '{"server":42}', '{"server":"http://studio.example.com"}', '{"server":"https://studio.example.com/x"}']) {
      writeFileSync(file, body);
      expect(readServerAddress(d), body).toBeNull();
    }
  });

  it('refuses to store anything but an origin', () => {
    expect(() => writeServerAddress(scratch(), 'https://studio.example.com/app')).toThrow();
  });
});
