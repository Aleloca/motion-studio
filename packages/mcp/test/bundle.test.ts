import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import plugin from '../../../plugin/.claude-plugin/plugin.json' with { type: 'json' };
import { describe, expect, it } from 'vitest';

const BUNDLE = fileURLToPath(new URL('../../../plugin/server/motion-studio-mcp.mjs', import.meta.url));

describe('the MCP server', () => {
  it('registers the account, project, lock, work, service and review tools, and does not start on stdio when imported', async () => {
    const { serverInfo, toolNames } = await import('../src/index.ts');
    expect(serverInfo).toEqual({ name: 'motion-studio', version: plugin.version });
    expect(toolNames()).toEqual(['login', 'whoami', 'list_projects', 'clone_project', 'pull', 'push', 'resolve', 'status', 'import_project', 'lock', 'unlock', 'validate', 'preview', 'export',
      'generate_image', 'tts', 'sound_effect', 'music', 'list_voices', 'stock_search', 'stock_download', 'fonts_fetch', 'start_subtitles', 'check_feedback', 'share_with_client', 'reply']);
  });

  it.skipIf(!existsSync(BUNDLE))('answers initialize as motion-studio', async () => {
    const child = spawn(process.execPath, [BUNDLE], { stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      const line = await new Promise<string>((resolve, reject) => {
        let out = '';
        child.stdout.on('data', (c: Buffer) => {
          out += c;
          const nl = out.indexOf('\n');
          if (nl >= 0) resolve(out.slice(0, nl));
        });
        child.on('error', reject);
        child.on('exit', (code) => reject(new Error(`exited with ${code}`)));
        child.stdin.write(JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
        }) + '\n');
      });
      const msg = JSON.parse(line) as { id: number; result: { serverInfo: { name: string; version: string } } };
      expect(msg.id).toBe(1);
      expect(msg.result.serverInfo).toEqual({ name: 'motion-studio', version: plugin.version });
    } finally {
      child.kill();
    }
  }, 20_000);
});
