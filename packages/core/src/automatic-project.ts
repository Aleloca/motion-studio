import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Service API (spec §5, "Nobody waits"): a project made by a service client is automatic. Nobody watches its jobs, so every
 * place a job could wait for a person answers by itself. These texts are read by Claude only (English).
 */
export const AUTOMATIC_QUESTION_ANSWER = 'Nobody can answer: choose the most reasonable option and say so in your summary.';
export const AUTOMATIC_PROMPT_LINE = 'This is an automatic project: nobody is watching. Never ask questions; decide and state your assumptions in the summary.';
/** The reason a permission prompt of an automatic project is refused with (the agent goes on without that tool). */
export const AUTOMATIC_TOOL_DENIED = 'Nobody can approve tools in an automatic project.';
/** The longest an automatic job may take, from its start request to its end (spec §5, Timeouts): then it fails `timeout`. */
export const AUTOMATIC_JOB_CEILING_MS = 45 * 60_000;

/** Whether the project is automatic. Never throws: an unreadable project file counts as not marked. */
export type AutomaticProjectOf = (p: { projectSlug: string; projectDir: string }) => Promise<boolean>;

/**
 * Automatic when EITHER the platform's record (`clientOf`, the service client that made the project) OR the project's own
 * `automatic` mark says so (fail closed, the rule the Git policy uses: a record that failed to be written, or a project file
 * edited by hand, never turns it off).
 */
export function automaticProjectOf(clientOf?: (projectSlug: string) => string | null): AutomaticProjectOf {
  return async ({ projectSlug, projectDir }) => {
    try { if (clientOf?.(projectSlug)) return true; } catch { return true; }
    try {
      return (JSON.parse(await readFile(join(projectDir, 'project.json'), 'utf8')) as { automatic?: unknown } | null)?.automatic !== undefined;
    } catch { return false; }
  };
}
