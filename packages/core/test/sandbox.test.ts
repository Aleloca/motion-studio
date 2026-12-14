import { describe, expect, it } from 'vitest';
import { DEFAULT_ALLOWED_DOMAINS, detectSandbox, sensitiveHomePaths } from '../src/agent/sandbox.ts';
import type { CommandExec } from '../src/exec.ts';

const ok: CommandExec = async () => ({ code: 0, stdout: '', stderr: '', notFound: false });
const missing: CommandExec = async () => ({ code: -1, stdout: '', stderr: '', notFound: true });

describe('detectSandbox', () => {
  it('macOS depends on sandbox-exec', async () => {
    expect(await detectSandbox({ platform: 'darwin', exists: async () => true })).toMatchObject({ available: true });
    expect((await detectSandbox({ platform: 'darwin', exists: async () => false })).available).toBe(false);
  });
  it('linux needs bwrap and socat', async () => {
    expect((await detectSandbox({ platform: 'linux', exec: ok })).available).toBe(true);
    const r = await detectSandbox({ platform: 'linux', exec: missing });
    expect(r.available).toBe(false);
    expect(r.reason).toContain('bubblewrap');
  });
  it('linux names only what is missing', async () => {
    const onlyBwrap: CommandExec = async (cmd) => ({ code: cmd === 'bwrap' ? 0 : -1, stdout: '', stderr: '', notFound: cmd !== 'bwrap' });
    const r = await detectSandbox({ platform: 'linux', exec: onlyBwrap });
    expect(r.available).toBe(false);
    expect(r.reason).toContain('socat');
    expect(r.reason).not.toContain('Mancano bubblewrap');
  });
  it('linux: bwrap that cannot create its namespaces is not a sandbox, and the reason carries bwrap\'s own line', async () => {
    const calls: string[][] = [];
    const noUserns: CommandExec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return cmd === 'bwrap' && !args.includes('--version')
        ? { code: 1, stdout: '', stderr: 'bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces.\n', notFound: false }
        : { code: 0, stdout: '', stderr: '', notFound: false };
    };
    const r = await detectSandbox({ platform: 'linux', exec: noUserns });
    expect(r.available).toBe(false);
    expect(r.reason).toContain('bwrap: No permissions to create new namespace');
    expect(r.reason).toContain('namespace');
    // The probe asks for what Claude Code's sandbox needs: its own network and process namespaces.
    const probe = calls.find(([c, ...a]) => c === 'bwrap' && !a.includes('--version'))!;
    expect(probe).toEqual(expect.arrayContaining(['--unshare-net', '--unshare-pid']));
  });
  it('other platforms are unsupported', async () => {
    expect(await detectSandbox({ platform: 'freebsd' })).toMatchObject({ available: false, reason: 'La sandbox non è supportata su freebsd' });
  });
  it('windows is unsupported', async () => {
    expect(await detectSandbox({ platform: 'win32' })).toMatchObject({ available: false, reason: 'La sandbox di Claude Code non è disponibile su Windows' });
  });
});

describe('constants', () => {
  it('lists package registries and sensitive folders', () => {
    expect(DEFAULT_ALLOWED_DOMAINS).toContain('registry.npmjs.org');
    expect(sensitiveHomePaths('/Users/me')).toContain('/Users/me/.ssh');
  });
});
