import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Locale, User } from '@motion-studio/shared';
import type { z } from 'zod';
import type { McpMethod } from '../allow-list.ts';

/**
 * Remote MCP (spec §5.1, §5.4): what every tool module builds on. A tool acts as the signed-in person: it calls the
 * workspace routes in process (`ctx.call`), through the allow-list, so roles, locks, budgets, validation and audit are the
 * UI's. A module exports `register<Area>Tools(add)`; endpoint.ts lists the modules.
 */

/** What a tool answers: the SDK's `CallToolResult`. */
export type McpResult = CallToolResult;

export interface McpCallOptions {
  /** Sent as `multipart/form-data` instead of the JSON `body`. */
  multipart?: FormData;
  /** The answer as it came (status, headers, bytes), not parsed: a file's bytes, a zip. Non-2xx still throws. */
  raw?: boolean;
  /**
   * A body passed on as it streams (an upload link's multipart, read once by the route), with its own content type and
   * length: never buffered here.
   */
  stream?: { body: NodeJS.ReadableStream; contentType: string; contentLength?: string | undefined };
}

/** A `raw` call's answer. */
export interface McpRawResponse {
  status: number;
  headers: Record<string, string | string[] | number | undefined>;
  body: Buffer;
}

/**
 * An in-process call to a platform route as the person (`path` the platform path, `/api/w/<ws>/…`, with its query). A 2xx
 * answer is the parsed JSON (the text when it is not JSON; `McpRawResponse` with `raw`); anything else throws McpToolError.
 */
export type McpCaller = <T = unknown>(method: McpMethod, path: string, body?: unknown, opts?: McpCallOptions) => Promise<T>;

/**
 * A route's refusal, as the route answered it: its status, its `code` and its own localized `error` text (the message),
 * and the rest of its body (`lock`, `problems`…) as `details`.
 */
export class McpToolError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly details?: unknown) {
    super(message);
    this.name = 'McpToolError';
  }
}

/** Who a tool acts for and how it reaches the server. */
export interface McpContext {
  user: User;
  connectionId: string;
  /** The connector's client name (as the consent showed it; the audit names it). */
  clientName: string;
  call: McpCaller;
  /** The platform's origin (`PLATFORM_ORIGIN`, else the request's own), for links. */
  origin: string;
  locale: Locale;
}

export interface McpTool {
  name: string;
  /** For a model that has never seen Motion Studio: one or two sentences, plus the rule it must not miss. */
  description: string;
  input: z.ZodRawShape;
  /**
   * Every route the tool calls, as keys of the allow-list (`METHOD /api/…/:param`, see allow-list.ts). A call to any other
   * route fails the tool; a test checks that each key is allow-listed and that every allow-listed route is some tool's.
   * Only a test's extra tool may leave it out.
   */
  routes?: readonly string[];
  /** `args`: the parsed `input` (each tool names their type itself). */
  run: (ctx: McpContext, args: any) => Promise<McpResult>;
}

/** How a module adds its tools. */
export type AddMcpTool = (tool: McpTool) => void;

/** A tool's text answer. */
export const textResult = (text: string): McpResult => ({ content: [{ type: 'text', text }] });

/** A tool's refusal or failure, as text the person's Claude reads (`isError`). */
export const errorResult = (text: string): McpResult => ({ content: [{ type: 'text', text }], isError: true });
