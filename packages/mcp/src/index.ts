import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { z } from 'zod';
import plugin from '../../../plugin/.claude-plugin/plugin.json' with { type: 'json' };
import { ApiError } from './client.ts';
import { registerAccountTools } from './tools/account.ts';
import { registerLockTools } from './tools/locks.ts';
import { registerProjectTools } from './tools/projects.ts';
import { registerReviewTools } from './tools/review.ts';
import { registerServiceTools } from './tools/services.ts';
import { registerWorkTools } from './tools/work.ts';

export const serverInfo = { name: 'motion-studio', version: plugin.version };
const server = new McpServer(serverInfo);
const names: string[] = [];

export interface ToolSchema<S extends z.ZodRawShape> {
  title: string;
  description: string;
  inputSchema: S;
}
/** A tool's work: the text it answers with. A thrown error becomes the tool's error text (with the server's problems listed). */
export type ToolHandler<S extends z.ZodRawShape> = (args: z.infer<z.ZodObject<S>>) => Promise<string>;
export type RegisterTool = <S extends z.ZodRawShape>(name: string, schema: ToolSchema<S>, handler: ToolHandler<S>) => void;

function errorText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return e instanceof ApiError && e.problems?.length ? [msg, ...e.problems.map((p) => `- ${p}`)].join('\n') : msg;
}

export const registerTool: RegisterTool = (name, schema, handler) => {
  if (names.includes(name)) throw new Error(`Tool ${name} is registered twice.`);
  names.push(name);
  server.registerTool<z.ZodRawShape, z.ZodRawShape>(name, schema, async (args) => {
    try {
      return { content: [{ type: 'text' as const, text: await handler(args as Parameters<typeof handler>[0]) }] };
    } catch (e) {
      return { content: [{ type: 'text' as const, text: errorText(e) }], isError: true };
    }
  });
};

/** The names of every registered tool (the skill must only name these). */
export const toolNames = (): string[] => [...names];

registerAccountTools(registerTool);
registerProjectTools(registerTool);
registerLockTools(registerTool);
registerWorkTools(registerTool);
registerServiceTools(registerTool);
registerReviewTools(registerTool);

/** Run as the plugin's server (`node motion-studio-mcp.mjs`), not when a test imports the registry. */
function isMain(): boolean {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMain()) await server.connect(new StdioServerTransport());
