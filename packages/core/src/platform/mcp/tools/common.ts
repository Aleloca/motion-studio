import type { PreviewSessionInfo } from '@motion-studio/shared';
import { z } from 'zod';
import { workspaceId } from './account.ts';
import { textResult, type McpContext, type McpResult } from './registry.ts';

/**
 * Remote MCP: what the project tools share: their `workspace` / `project` / `creative` arguments, the platform paths they
 * build from them, and how a link or a record is answered.
 */

const enc = encodeURIComponent;

export const wsArg = z.string().describe('the workspace id (or name), from list_projects');
export const projectArg = z.string().describe('the project slug, from list_projects');
export const creativeArg = z.string().describe('the creative slug, from list_creatives');

export type AtWs = { workspace: string };
export type AtProject = AtWs & { project: string };
export type AtCreative = AtProject & { creative: string };

/** The workspace's platform path, `/api/w/<id>`. */
export async function wsPath(ctx: McpContext, a: AtWs): Promise<string> {
  return `/api/w/${enc(await workspaceId(ctx, a.workspace))}`;
}

/** The project's platform path. */
export async function projectPath(ctx: McpContext, a: AtProject): Promise<string> {
  return `${await wsPath(ctx, a)}/projects/${enc(a.project)}`;
}

/** The creative's platform path. */
export async function creativePath(ctx: McpContext, a: AtCreative): Promise<string> {
  return `${await projectPath(ctx, a)}/creatives/${enc(a.creative)}`;
}

/** A tool's answer: a sentence for the person's Claude, then the record as JSON (compact). */
export const jsonResult = (head: string, data: unknown): McpResult => textResult(`${head}\n${JSON.stringify(data)}`);

/**
 * Spec §5.6: a live preview session as a link on the platform origin (`/p/<token>`, no login; the token is the capability,
 * valid 30 minutes). The answer's JSON is `{ url, expiresAt }`.
 */
export function previewLinkResult(ctx: McpContext, s: PreviewSessionInfo, what: string): McpResult {
  const link = { url: `${ctx.origin}/p/${s.token}`, expiresAt: s.expiresAt };
  return textResult([
    `Preview of ${what} (${s.width}×${s.height}, ${s.duration} s). Give the person this link: it plays in any browser, no login, until ${s.expiresAt}.`,
    JSON.stringify(link),
  ].join('\n'));
}

/** A dollar amount as the paid tools say it. */
export const usd = (x: number): string => `$${x < 0.01 ? x.toFixed(4) : x.toFixed(2)}`;

/**
 * A tool's `routes`: `keys`, and `GET /api/auth/me`, which every tool that takes a workspace may call (a workspace given by
 * its name is looked up among the person's).
 */
export const routes = (...keys: string[]): string[] => ['GET /api/auth/me', ...keys];
