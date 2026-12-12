// @vitest-environment node
/**
 * User report 91: the tool PATH. Claude Code's native installer puts `claude` in `~/.local/bin`, FFmpeg may be in the data
 * folder's tools, and on Windows the registry holds the PATH installers write. Everything uses fakes (a fake `reg`, a
 * node-script `claude`).
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execCommand, type CommandExec, type CommandResult } from '../src/exec.ts';
import { claudeLocalBin, expandWindowsVars, ffmpegBinDir, mergePath, parseRegPath, readWindowsRegistryPath, refreshToolPath } from '../src/setup/tool-path.ts';

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '', notFound: false });
let base: string;
beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'ms-test-tool-path-')); });
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

describe('tool PATH (Claude Code in ~/.local/bin, FFmpeg in the data folder, the Windows registry)', () => {
  it('appends the folders, never twice, never in front', () => {
    expect(mergePath('/usr/bin:/bin', ['/home/u/.local/bin', '/usr/bin/'], 'linux')).toBe('/usr/bin:/bin:/home/u/.local/bin');
    expect(mergePath('C:\\Windows;C:\\Tools', ['c:\\tools\\', 'C:\\Users\\u\\.local\\bin'], 'win32')).toBe('C:\\Windows;C:\\Tools;C:\\Users\\u\\.local\\bin');
    expect(mergePath('', ['/a'], 'darwin')).toBe('/a');
  });
  it('expands %VARS% case-insensitively and leaves unknown ones', () => {
    expect(expandWindowsVars('%USERPROFILE%\\bin;%SystemRoot%\\x;%NOPE%', { UserProfile: 'C:\\Users\\u', SYSTEMROOT: 'C:\\Windows' }))
      .toBe('C:\\Users\\u\\bin;C:\\Windows\\x;%NOPE%');
  });
  it('reads the user and machine PATH from `reg query` (a fake reg)', async () => {
    expect(parseRegPath('\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\.local\\bin;C:\\Git\\cmd\r\n')).toBe('%USERPROFILE%\\.local\\bin;C:\\Git\\cmd');
    const calls: string[] = [];
    const exec: CommandExec = async (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      if (args[1]!.startsWith('HKLM')) return ok('    Path    REG_SZ    C:\\Windows\\system32;C:\\Program Files\\Git\\cmd\r\n');
      return ok('    Path    REG_EXPAND_SZ    %USERPROFILE%\\AppData\\Local\\Microsoft\\WinGet\\Links\r\n');
    };
    expect(await readWindowsRegistryPath(exec, { USERPROFILE: 'C:\\Users\\u' })).toEqual([
      'C:\\Windows\\system32', 'C:\\Program Files\\Git\\cmd', 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WinGet\\Links',
    ]);
    expect(calls).toEqual([
      'reg query HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment /v Path', 'reg query HKCU\\Environment /v Path',
    ]);
    // A failing reg gives nothing (never throws).
    expect(await readWindowsRegistryPath(async () => ({ code: 1, stdout: '', stderr: 'x', notFound: false }), {})).toEqual([]);
  });
  it('Windows: a tool installed while the app runs (Git for Windows) is found at the next check, merged after the process PATH', async () => {
    const env: NodeJS.ProcessEnv = { PATH: 'C:\\Windows\\system32', USERPROFILE: 'C:\\Users\\u' };
    let machine = 'C:\\Windows\\system32';
    const exec: CommandExec = async (_cmd, args) => ok(`    Path    REG_SZ    ${args[1]!.startsWith('HKLM') ? machine : ''}\r\n`);
    await refreshToolPath({ env, platform: 'win32', home: 'C:\\Users\\u', configDir: 'C:\\cfg', exec });
    expect(env.PATH!.split(';')).not.toContain('C:\\Program Files\\Git\\cmd');
    machine = 'C:\\Windows\\system32;C:\\Program Files\\Git\\cmd';
    await refreshToolPath({ env, platform: 'win32', home: 'C:\\Users\\u', configDir: 'C:\\cfg', exec });
    const parts = env.PATH!.split(';');
    expect(parts[0]).toBe('C:\\Windows\\system32');
    expect(parts).toContain('C:\\Program Files\\Git\\cmd');
  });
  it('elsewhere the registry is never read', async () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    await refreshToolPath({ env, platform: 'darwin', home: '/h', configDir: '/c', exec: async () => { throw new Error('reg must not run'); } });
    expect(env.PATH).toBe(['/usr/bin', claudeLocalBin('/h'), ffmpegBinDir('/c')].join(':'));
  });
  it.skipIf(process.platform === 'win32')('a claude installed in ~/.local/bin after start is found without a restart', async () => {
    const home = join(base, 'home');
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' };
    const run = () => execCommand('claude', ['--version'], { env });
    await refreshToolPath({ env, home, configDir: join(base, 'cfg'), exec: execCommand });
    expect((await run()).notFound).toBe(true);
    // The native installer drops the launcher there.
    mkdirSync(claudeLocalBin(home), { recursive: true });
    const bin = join(claudeLocalBin(home), 'claude');
    writeFileSync(bin, `#!/bin/sh\necho "2.1.301 (Claude Code)"\n`);
    chmodSync(bin, 0o755);
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('2.1.301');
    expect(env.PATH!.split(delimiter)).toContain(claudeLocalBin(home));
  });
});
