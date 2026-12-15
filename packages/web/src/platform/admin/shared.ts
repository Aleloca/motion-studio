import { useCallback, useEffect, useState } from 'react';
import type { AdminSection } from '../../routes.ts';
import { call, usePathname, workspaceIdOfPath } from '../session.ts';

/** Reloads a list from `url`; `null` until the first answer. */
export function useList<T>(url: string) {
  const [list, setList] = useState<T[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const reload = useCallback(() => { call<T[]>('GET', url).then((l) => { setList(l); }).catch(setError); }, [url]);
  useEffect(reload, [reload]);
  return { list, error, reload, setError };
}

/** Outside a workspace (`/admin`) a section is `#/<section>` (the audit log `#/audit`); inside one, `#/admin/<section>`. */
export function useAdminHref(): (s: AdminSection | 'audit') => string {
  const standalone = workspaceIdOfPath(usePathname()) === null;
  return (s) => (standalone ? `#/${s}` : `#/admin/${s}`);
}
