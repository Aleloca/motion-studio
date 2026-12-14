import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CREDENTIALS_FILE, normalizeServer, readCredentials, readProjectLink, saveCredentials, writeProjectLink } from '../src/config.ts';

describe('credentials', () => {
  it('lives under XDG_CONFIG_HOME and is written 0600 in a 0700 folder', async () => {
    expect(CREDENTIALS_FILE).toBe(join(process.env.XDG_CONFIG_HOME!, 'motion-studio', 'credentials.json'));
    await saveCredentials({ default: 'https://ms.example.com', servers: { 'https://ms.example.com': { token: 'ms_x', email: 'a@b.c', name: 'A', expiresAt: '2030-01-01T00:00:00.000Z' } } });
    expect((await stat(CREDENTIALS_FILE)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(CREDENTIALS_FILE))).mode & 0o777).toBe(0o700);
    expect(await readCredentials()).toEqual(JSON.parse(await readFile(CREDENTIALS_FILE, 'utf8')));
    expect((await readCredentials()).default).toBe('https://ms.example.com');
  });
});

describe('normalizeServer', () => {
  it('adds https and drops the trailing slash', () => {
    expect(normalizeServer('ms.example.com/')).toBe('https://ms.example.com');
    expect(normalizeServer(' https://ms.example.com/app/ ')).toBe('https://ms.example.com');
  });
  it('refuses plain http on a real host', () => {
    expect(() => normalizeServer('http://ms.example.com')).toThrow(/https/);
  });
  it('keeps http on loopback hosts', () => {
    expect(normalizeServer('http://localhost:4400')).toBe('http://localhost:4400');
    expect(normalizeServer('http://127.0.0.1:4400/')).toBe('http://127.0.0.1:4400');
    expect(normalizeServer('http://ms.localhost:4400')).toBe('http://ms.localhost:4400');
  });
});

describe('project link', () => {
  it('is undefined when the file is missing, and round-trips', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ms-mcp-link-'));
    expect(await readProjectLink(root)).toBeUndefined();
    const link = { server: 'https://ms.example.com', workspaceId: 'w1', project: 'launch', name: 'Launch' };
    await writeProjectLink(root, link);
    expect(await readProjectLink(root)).toEqual(link);
  });
});
