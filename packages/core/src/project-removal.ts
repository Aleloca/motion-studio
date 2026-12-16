import { jobRootTag, type JobSummary, type PlatformActor } from '@motion-studio/shared';

/**
 * Deleting a whole project: the platform's side. The hook moves the project's folder to the server's Trash, records the
 * removal (for the superadmin's Cestino) and answers the record's id. The core never deletes a project by itself.
 */
export interface ProjectRemovalHook {
  remove(input: { slug: string; name: string; projectDir: string; actor: PlatformActor | null }): Promise<{ recordId: string }>;
}

/** True when a queued or running job belongs to project `slug` of workspace `root` (keys are `<kind>:<root tag>:<slug>:…`). */
export function projectBusy(jobs: readonly JobSummary[], root: string, slug: string): boolean {
  const tag = jobRootTag(root);
  return jobs.some((j) => {
    if (j.state !== 'queued' && j.state !== 'running') return false;
    const [, jobTag, jobSlug] = j.key.split(':');
    return jobTag === tag && jobSlug === slug;
  });
}
