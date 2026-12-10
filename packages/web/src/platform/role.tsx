import { createContext, useContext, type ReactNode } from 'react';

/** The signed-in user's role in the open workspace; `null` outside the platform (single-user: everything is allowed). */
export type WorkspaceRole = 'admin' | 'member' | 'viewer' | 'server-admin';
const RoleContext = createContext<WorkspaceRole | null>(null);

export function RoleProvider({ role, children }: { role: WorkspaceRole | null; children: ReactNode }) {
  return <RoleContext.Provider value={role}>{children}</RoleContext.Provider>;
}

/**
 * A viewer reads and cannot create: New project, New creative, Generate and sending to the agent are not shown.
 * (A full read-only pass over every screen belongs to phase 4, together with locks.)
 */
export function useReadOnly(): boolean {
  return useContext(RoleContext) === 'viewer';
}

/** The role itself (`null` outside the platform): for what exists only on the platform, such as importing a project. */
export function useWorkspaceRole(): WorkspaceRole | null {
  return useContext(RoleContext);
}
