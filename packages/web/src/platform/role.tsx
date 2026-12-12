import type { JobSummary } from '@motion-studio/shared';
import { createContext, useCallback, useContext, type ReactNode } from 'react';
import { useSession } from './session.ts';

/** The signed-in user's role in the open workspace; `null` when none is known yet (no RoleProvider: nothing is forbidden). */
export type WorkspaceRole = 'admin' | 'member' | 'viewer' | 'server-admin';
const RoleContext = createContext<WorkspaceRole | null>(null);

export function RoleProvider({ role, children }: { role: WorkspaceRole | null; children: ReactNode }) {
  return <RoleContext.Provider value={role}>{children}</RoleContext.Provider>;
}

/**
 * Server phase 4, Task 9: true inside a LockProvider (platform/locks.tsx) whose lock another person holds. Lives here, not
 * in locks.tsx, so `useReadOnly` reads it without an import cycle.
 */
export const LockedByOtherContext = createContext(false);

/**
 * Read-only: a viewer (always), or anyone on a screen whose creative or project another person holds the lock of (spec §9,
 * §11). Every control that changes something is hidden or disabled then; looking, previews, versions and downloads stay.
 */
export function useReadOnly(): boolean {
  const locked = useContext(LockedByOtherContext);
  return useContext(RoleContext) === 'viewer' || locked;
}

/** Only the viewer part of `useReadOnly` (what the role forbids, whoever holds the locks). */
export function useIsViewer(): boolean {
  return useContext(RoleContext) === 'viewer';
}

/** The role itself (`null` when none is known yet): for what only some roles do, such as importing a project. */
export function useWorkspaceRole(): WorkspaceRole | null {
  return useContext(RoleContext);
}

/**
 * Server phase 4, Task 9 (spec §10, §11; ruling T8-E): who may act on a job (Stop, Redirect, write to it, answer its
 * approvals): the person who started it (`startedBy`), a workspace admin or a server admin. With no role known: anyone. A job the
 * page does not know (or one with no starter) is left to admins, as the server does.
 */
export function useMayActOnJob(): (job: Pick<JobSummary, 'startedBy'> | null | undefined) => boolean {
  const role = useContext(RoleContext);
  const { me } = useSession();
  const meId = me?.user.id ?? null;
  const admin = role === 'admin' || role === 'server-admin' || me?.user.isAdmin === true;
  return useCallback((job) => role === null || admin || (meId !== null && job?.startedBy === meId), [role, admin, meId]);
}
