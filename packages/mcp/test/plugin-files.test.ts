// @vitest-environment node
/** Server phase 7, Task 12: the plugin's files (manifest, marketplace, skill, commands) and the tool names the skill teaches. */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repo = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const read = (p: string) => readFileSync(repo(p), 'utf8');

const SKILL = 'plugin/skills/motion-studio/SKILL.md';
const COMMANDS = ['clone', 'feedback', 'export'].map((c) => `plugin/commands/${c}.md`);

/**
 * Backticked lowercase words in the skill and commands that are not tool names: argument names and values the texts
 * mention on their own. Anything else of that shape must be a registered tool.
 */
const NOT_TOOLS = new Set(['project_dir', 'confirm', 'max_usd', 'mode', 'lang', 'method', 'version', 'formats', 'dest', 'message', 'creative',
  'resolved', 'answered', 'retime', 'whisper', 'none', 'true']);

/** The frontmatter fields of a Markdown file (`key: value` lines between the leading `---` fences). */
function frontmatter(text: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m) return {};
  return Object.fromEntries(m[1]!.split('\n').map((l) => /^([a-z-]+):\s*(.*)$/.exec(l)).filter((x) => x !== null).map((x) => [x[1]!, x[2]!]));
}

/** Backticked identifiers shaped like a tool name (`clone_project`, `push`). */
const toolLike = (text: string) => [...new Set([...text.matchAll(/`([a-z]+(?:_[a-z]+)*)`/g)].map((m) => m[1]!))];

describe('the plugin files', () => {
  it('has a manifest named motion-studio, listed by the repository marketplace', () => {
    expect(JSON.parse(read('plugin/.claude-plugin/plugin.json'))).toMatchObject({ name: 'motion-studio' });
    const market = JSON.parse(read('.claude-plugin/marketplace.json')) as { name: string; plugins: Array<{ name: string; source: string }> };
    expect(market.name).toBe('motion-studio');
    expect(market.plugins).toContainEqual(expect.objectContaining({ name: 'motion-studio', source: './plugin' }));
  });

  it('has the motion-studio skill, in English and under 250 lines, triggered by Motion Studio projects', () => {
    const text = read(SKILL);
    const fm = frontmatter(text);
    expect(fm.name).toBe('motion-studio');
    expect(fm.description).toContain('.motion-studio.json');
    expect(fm.description).toContain('Motion Studio');
    expect(text.split('\n').length).toBeLessThan(250);
  });

  it('has the clone, feedback and export commands, each with a description', () => {
    for (const c of COMMANDS) {
      expect(existsSync(repo(c)), c).toBe(true);
      expect(frontmatter(read(c)).description, c).toBeTruthy();
    }
  });

  it('names only registered tools in the skill and the commands', async () => {
    const { toolNames } = await import('../src/index.ts');
    const tools = new Set(toolNames());
    for (const word of NOT_TOOLS) expect(tools.has(word), `${word} is a tool: remove it from NOT_TOOLS`).toBe(false);
    const skillWords = toolLike(read(SKILL));
    // The skill teaches the main loop: it must name these, so the check below is not vacuous.
    for (const t of ['login', 'clone_project', 'pull', 'push', 'lock', 'validate', 'preview', 'export', 'check_feedback', 'share_with_client', 'reply']) {
      expect(skillWords, t).toContain(t);
    }
    for (const file of [SKILL, ...COMMANDS]) {
      const unknown = toolLike(read(file)).filter((w) => !tools.has(w) && !NOT_TOOLS.has(w));
      expect(unknown, file).toEqual([]);
    }
  });
});
