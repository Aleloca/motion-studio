import { useEffect, useRef } from 'react';
import { api, ApiError } from '../api.ts';
import { useT } from '../i18n.tsx';
import { href } from '../routes.ts';
import { toast } from '../ui/index.ts';
import { go } from './ShellContext.tsx';

/**
 * The open project was deleted (by someone else, or in another tab): each project tick for it (`tick`, the `project`
 * events) asks the server for it again, and a 404 sends the person back to the projects list with a toast. Opening a
 * project asks nothing more: its screen already loads it.
 */
export function useProjectGone(slug: string | null, tick: number): void {
  const gone = useT().web.projects.removal.gone;
  const seen = useRef({ slug, tick });
  useEffect(() => {
    const prev = seen.current;
    seen.current = { slug, tick };
    if (slug === null || prev.slug !== slug || prev.tick === tick) return;
    let alive = true;
    api.getProject(slug).catch((e: unknown) => {
      if (!alive || !(e instanceof ApiError) || e.status !== 404) return;
      toast.show(gone, { tone: 'neutral' });
      go(href.projects());
    });
    return () => { alive = false; };
  }, [slug, tick, gone]);
}
