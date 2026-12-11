import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildClaudeArgs } from '../src/agent/claude-code-runner.ts';
import { findNestedAgentConfig, isAgentConfigName, NESTED_AGENT_NAMES, neutralizeNestedAgentConfig } from '../src/agent/nested-config.ts';

const cleanup: string[] = [];
afterEach(async () => { for (const d of cleanup.splice(0)) await rm(d, { recursive: true, force: true }); });
async function project() {
  const dir = await mkdtemp(join(tmpdir(), 'ms-nested è '));
  cleanup.push(dir);
  return dir;
}

describe('findNestedAgentConfig (decision 2066, point 3)', () => {
  it('names exactly CLAUDE.md, CLAUDE.local.md, .claude and .mcp.json', () => {
    expect(NESTED_AGENT_NAMES).toEqual(['CLAUDE.md', 'CLAUDE.local.md', '.claude', '.mcp.json']);
    expect(isAgentConfigName('claude.MD')).toBe(true);
    expect(isAgentConfigName('CLAUDE.md.disabled')).toBe(false);
  });

  it('finds nested CLAUDE.md, .claude and .mcp.json, never the root ones', async () => {
    const dir = await project();
    for (const n of ['CLAUDE.md', 'CLAUDE.local.md', '.mcp.json']) await writeFile(join(dir, n), 'root');
    await mkdir(join(dir, '.claude', 'sub'), { recursive: true });
    await writeFile(join(dir, '.claude', 'sub', 'CLAUDE.md'), 'inside the root .claude: the protected-file logic owns it');
    await mkdir(join(dir, 'assets', '.analysis', 'v1', '.claude'), { recursive: true });
    await writeFile(join(dir, 'assets', 'CLAUDE.md'), 'x');
    await writeFile(join(dir, 'assets', 'CLAUDE.local.md'), 'x');
    await mkdir(join(dir, 'creatives', 'c1'), { recursive: true });
    await writeFile(join(dir, 'creatives', 'c1', '.mcp.json'), '{}');
    await writeFile(join(dir, 'creatives', 'c1', 'notes.md'), 'not config');
    const found = await findNestedAgentConfig(dir);
    expect([...found].sort()).toEqual([
      join(dir, 'assets', '.analysis', 'v1', '.claude'),
      join(dir, 'assets', 'CLAUDE.local.md'),
      join(dir, 'assets', 'CLAUDE.md'),
      join(dir, 'creatives', 'c1', '.mcp.json'),
    ].sort());
    expect(found.truncated).toBe(false);
  });

  it('skips node_modules and does not follow a linked folder', async () => {
    const dir = await project();
    const outside = await project();
    await writeFile(join(outside, 'CLAUDE.md'), 'outside');
    await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(dir, 'node_modules', 'pkg', 'CLAUDE.md'), 'x');
    await mkdir(join(dir, '.git', 'x'), { recursive: true });
    await writeFile(join(dir, '.git', 'x', 'CLAUDE.md'), 'x');
    await mkdir(join(dir, '.cache', 'npm'), { recursive: true });
    await writeFile(join(dir, '.cache', 'npm', '.mcp.json'), 'x');
    await symlink(outside, join(dir, 'linked'));
    expect([...await findNestedAgentConfig(dir)]).toEqual([]);
    // A link whose own name is a config name is a match itself (it would be loaded through), never followed.
    await mkdir(join(dir, 'a'));
    await symlink(outside, join(dir, 'a', '.claude'));
    expect([...await findNestedAgentConfig(dir)]).toEqual([join(dir, 'a', '.claude')]);
  });

  it('stops at the entry limit and says so', async () => {
    const dir = await project();
    await mkdir(join(dir, 'many'));
    for (let i = 0; i < 20; i++) await writeFile(join(dir, 'many', `f${i}`), '');
    await mkdir(join(dir, 'z'));
    await writeFile(join(dir, 'z', 'CLAUDE.md'), '');
    const found = await findNestedAgentConfig(dir, { limit: 5 });
    expect(found.truncated).toBe(true);
  });
});

describe('neutralizeNestedAgentConfig', () => {
  it('renames each match to <name>.disabled, then .disabled-2 when taken', async () => {
    const dir = await project();
    await mkdir(join(dir, 'a', '.claude'), { recursive: true });
    await writeFile(join(dir, 'a', 'CLAUDE.md'), 'new');
    await writeFile(join(dir, 'a', 'CLAUDE.md.disabled'), 'older');
    const renamed = await neutralizeNestedAgentConfig([join(dir, 'a', 'CLAUDE.md'), join(dir, 'a', '.claude')]);
    expect(renamed).toEqual([join(dir, 'a', 'CLAUDE.md.disabled-2'), join(dir, 'a', '.claude.disabled')]);
    expect((await readdir(join(dir, 'a'))).sort()).toEqual(['.claude.disabled', 'CLAUDE.md.disabled', 'CLAUDE.md.disabled-2']);
    expect([...await findNestedAgentConfig(dir)]).toEqual([]);
  });
});

describe('buildClaudeArgs settingSources', () => {
  it('buildClaudeArgs passes --setting-sources when settingSources is set', () => {
    expect(buildClaudeArgs({ cwd: '/x', prompt: 'p' })).not.toContain('--setting-sources');
    const args = buildClaudeArgs({ cwd: '/x', prompt: 'p', settingSources: ['user'] });
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('user');
    const both = buildClaudeArgs({ cwd: '/x', prompt: 'p', settingSources: ['user', 'local'], allowedTools: ['Read'] });
    expect(both[both.indexOf('--setting-sources') + 1]).toBe('user,local');
    // The variadic allow list stays last.
    expect(both.at(-1)).toBe('Read');
  });
});
