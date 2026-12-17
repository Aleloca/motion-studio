import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { currentLocale, t } from '../../i18n.ts';
import { PlatformError, readBearer, type RateLimit } from '../guards.ts';
import { routeIn } from './allow-list.ts';
import { createMcpCaller } from './caller.ts';
import { MCP_RESOURCE_PATH, type McpConnections } from './connections.ts';
import { GUIDE_TOPICS, guideText, MCP_INSTRUCTIONS } from './instructions.ts';
import { registerAccountTools } from './tools/account.ts';
import { registerBrandTools } from './tools/brand.ts';
import { registerCreativeTools } from './tools/creatives.ts';
import { registerDraftTools } from './tools/drafts.ts';
import { registerExportTools } from './tools/exports.ts';
import { registerFileTools } from './tools/files.ts';
import { registerJobTools } from './tools/jobs.ts';
import { registerLibraryTools } from './tools/library.ts';
import { registerLockTools } from './tools/locks.ts';
import { registerProjectTools } from './tools/projects.ts';
import { registerReadoutTools } from './tools/readouts.ts';
import { registerReviewTools } from './tools/review.ts';
import { registerServiceTools } from './tools/services.ts';
import { registerSubtitleTools } from './tools/subtitles.ts';
import { registerVersionTools } from './tools/versions.ts';
import { registerVideoTools } from './tools/video.ts';
import { errorResult, McpToolError, type AddMcpTool, type McpCaller, type McpContext, type McpTool } from './tools/registry.ts';

/** The tool modules, in the order tools/list shows them. A task that adds a module appends it here. */
const TOOL_MODULES: Array<(add: AddMcpTool) => void> = [
  registerAccountTools,
  registerProjectTools,
  registerCreativeTools,
  registerDraftTools,
  registerVersionTools,
  registerFileTools,
  registerLibraryTools,
  registerVideoTools,
  registerBrandTools,
  registerServiceTools,
  registerSubtitleTools,
  registerExportTools,
  registerReviewTools,
  registerLockTools,
  registerJobTools,
  registerReadoutTools,
];

/**
 * Spec §6: the tool calls one connection may make, per minute (a fixed window, the platform's `createRateLimit`). About
 * two a second: far above what a person's Claude needs (a draft loop makes a few calls a minute), low enough that a looping
 * client cannot keep a core busy. A refused call is a tool error the model reads, saying when to try again.
 */
export const MCP_TOOL_CALLS = { max: 120, windowMs: 60_000 } as const;

/** The largest MCP request body. */
export const MCP_BODY_LIMIT = 8 * 1024 * 1024;

export interface McpEndpointDeps {
  conns: McpConnections;
  /** `PLATFORM_ORIGIN` when configured; otherwise the request's own origin. */
  origin?: string | undefined;
  /** The secret of the in-process calls (see caller.ts). */
  secret: string;
  version: string;
  logError: (err: unknown) => void;
  /** More tool modules (tests). */
  extraTools?: Array<(add: AddMcpTool) => void>;
  /** The platform's rate limit (absent: none), keyed per connection for the tool calls. */
  rateLimit?: RateLimit;
}

/** The names of the remote tools, in the order tools/list shows them (the plugin's skill and commands name only these). */
export function mcpToolNames(): string[] {
  return collectTools([]).map((t) => t.name);
}

/** Every tool, collected once; a name used twice fails the build. */
function collectTools(extra: Array<(add: AddMcpTool) => void>): McpTool[] {
  const tools: McpTool[] = [];
  const add: AddMcpTool = (tool) => {
    if (tools.some((x) => x.name === tool.name)) throw new Error(`MCP tool ${tool.name} is registered twice.`);
    tools.push(tool);
  };
  for (const register of [...TOOL_MODULES, ...extra]) register(add);
  return tools;
}

/** The built-in tools (tests: the allow-list's check). */
export const builtInMcpTools = (): McpTool[] => collectTools([]);

/**
 * The caller a tool runs with: `call`, for the tool's own routes only (`tool.routes`). Any other route is a bug of the tool,
 * never reached; a test's extra tool (no `routes`) gets `call` as it is.
 */
function scopedCaller(call: McpCaller, tool: McpTool): McpCaller {
  const own = tool.routes;
  if (!own) return call;
  return (method, path, body, opts) => {
    if (!routeIn(own, method, path)) throw new Error(`MCP tool ${tool.name} called ${method} ${path.split('?', 1)[0]}, not one of its routes.`);
    return call(method, path, body, opts);
  };
}

/** A refusal as the person's Claude reads it: the route's own text, then what else it said (`lock`, `problems`…). */
function refusalText(e: McpToolError): string {
  return e.details === undefined ? e.message : `${e.message}\n${JSON.stringify(e.details, null, 2)}`;
}

/**
 * Remote MCP (spec §5.1, §5.3): `POST <origin>/mcp`, Streamable HTTP, stateless. Each request signs in with a connector's
 * access token (none or a bad one: 401 with the `WWW-Authenticate` pointer to the protected-resource metadata), then gets a
 * fresh MCP server whose tools act as the person through in-process calls. With no session to resume, `GET` (a server
 * stream) and `DELETE` (a session's end) answer 405.
 */
export function registerMcpEndpoint(app: FastifyInstance, deps: McpEndpointDeps): void {
  const tools = collectTools(deps.extraTools ?? []);
  const configured = deps.origin ? new URL(deps.origin).origin : null;
  const originOf = (req: FastifyRequest) => configured ?? `${req.protocol}://${req.host}`;

  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    const bearer = readBearer(req.headers.authorization);
    const access = bearer ? deps.conns.verifyAccess(bearer) : null;
    const origin = originOf(req);
    if (!access) {
      return reply.status(401)
        .header('WWW-Authenticate', `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${MCP_RESOURCE_PATH}"`)
        .header('Cache-Control', 'no-store')
        .send({ code: 'signed-out', error: t().platform.signedOut });
    }
    if (req.method !== 'POST') {
      return reply.status(405).header('Allow', 'POST')
        .send({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: this server is stateless.' }, id: null });
    }

    const ctx: McpContext = {
      user: access.user, connectionId: access.connectionId, clientName: access.clientName, origin, locale: currentLocale(),
      call: createMcpCaller(app, { secret: deps.secret, connectionId: access.connectionId, ip: req.ip, host: req.headers.host }),
    };
    const server = new McpServer({ name: 'motion-studio', version: deps.version }, { instructions: MCP_INSTRUCTIONS });
    for (const tool of tools) {
      const toolCtx: McpContext = { ...ctx, call: scopedCaller(ctx.call, tool) };
      server.registerTool(tool.name, { description: tool.description, inputSchema: tool.input }, async (args: unknown) => {
        try {
          deps.rateLimit?.(`mcp-tools:${access.connectionId}`, MCP_TOOL_CALLS.max, MCP_TOOL_CALLS.windowMs);
        } catch (e) {
          if (!(e instanceof PlatformError)) throw e;
          return errorResult(`${e.message} (at most ${MCP_TOOL_CALLS.max} tool calls a minute). Try again in ${e.retryAfterSec ?? 60} s.`);
        }
        try {
          return await tool.run(toolCtx, args);
        } catch (e) {
          if (e instanceof McpToolError) return errorResult(refusalText(e));
          deps.logError(e);
          return errorResult(t().platform.mcpToolFailed);
        }
      });
    }
    // The guide's texts, also as resources (spec §5.3).
    for (const topic of GUIDE_TOPICS) {
      server.registerResource(`guide-${topic}`, `motion-studio://guide/${topic}`, { mimeType: 'text/markdown' }, async (uri) => ({
        contents: [{ uri: uri.href, mimeType: 'text/markdown', text: guideText(topic) ?? '' }],
      }));
    }

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } catch (err) {
      deps.logError(err);
      if (!reply.raw.headersSent) reply.raw.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      reply.raw.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: t().platform.internal }, id: null }));
    }
  };
  // 8 MiB: a `write_file` of a 5 MiB file as base64 (6.7 MiB) in its JSON-RPC body fits (Fastify's default is 1 MiB).
  app.route({ method: ['GET', 'POST', 'DELETE'], url: MCP_RESOURCE_PATH, bodyLimit: MCP_BODY_LIMIT, handler });
}
