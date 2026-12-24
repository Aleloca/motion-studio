import { jobRootTag, type JobSummary, type PlatformActor } from '@motion-studio/shared';

/**
 * Deleting a whole project: the platform's side. The hook moves the project's folder to the server's Trash, records the
 * removal (for the superadmin's Cestino) and answers the record's id. The core never deletes a project by itself.
 *
 * `underLock(fn)` runs `fn` under the project's git lock, after checking again that nothing runs on the project (it
 * throws 409 `project-busy` otherwise). The hook does its own preparation (the bucket forgets the project) BEFORE it,
 * outside the lock: a snapshot of the project that is running needs that same lock to end; and moves the folder inside it.
 */
export interface ProjectRemovalHook {
  remove(input: {
    slug: string; name: string; projectDir: string; actor: PlatformActor | null;
    underLock: <T>(fn: () => Promise<T>) => Promise<T>;
  }): Promise<{ recordId: string }>;
}

/**
 * True when a queued or running job belongs to project `slug` of workspace `root`. Most keys are
 * `<kind>:<root tag>:<slug>:…`; some wrap such a key (`group:creative:<tag>:<slug>:…`,
 * `variant-directions:creative:<tag>:<slug>:…`), so the tag followed by the slug is looked for anywhere in the key. An
 * asset generation's key is `generate:<uuid>:<slug>` (no tag: the queue is the workspace's own).
 */
export function projectBusy(jobs: readonly JobSummary[], root: string, slug: string): boolean {
  const tag = jobRootTag(root);
  return jobs.some((j) => {
    if (j.state !== 'queued' && j.state !== 'running') return false;
    const parts = j.key.split(':');
    if (parts[0] === 'generate') return parts.at(-1) === slug;
    return parts.some((p, i) => p === tag && parts[i + 1] === slug);
  });
}

/**
 * The project a job key of workspace `root` names (`projectBusy`'s reading of keys: the root's tag followed by the slug, or
 * an asset generation's last part), or null.
 */
export function projectOfJobKey(key: string, root: string): string | null {
  const parts = key.split(':');
  if (parts[0] === 'generate') return parts.at(-1) ?? null;
  const i = parts.indexOf(jobRootTag(root));
  return i >= 0 && i + 1 < parts.length ? parts[i + 1]! : null;
}

/**
 * Service API (true deletion): whether a queued or running job may write into project `slug` of workspace `root` (any of
 * its jobs, as `projectBusy` reads them) or, with `creative`, into that creative (its key names the creative right after the
 * project: turns, renders, exports, subtitles...).
 */
export function jobTouches(j: JobSummary, root: string, slug: string, creative?: string): boolean {
  if (j.state !== 'queued' && j.state !== 'running') return false;
  if (!projectBusy([j], root, slug)) return false;
  if (creative === undefined) return true;
  const tag = jobRootTag(root);
  const parts = j.key.split(':');
  return parts.some((p, i) => p === tag && parts[i + 1] === slug && parts[i + 2] === creative);
}

/** Whether a job key (any state) belongs to project `slug` of workspace `root`, by `projectBusy`'s rule. */
export function keyInProject(key: string, root: string, slug: string): boolean {
  return projectBusy([{ key, state: 'queued' } as JobSummary], root, slug);
}
