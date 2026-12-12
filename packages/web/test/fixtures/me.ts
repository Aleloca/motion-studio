import type { CodebaseView, MeResponse } from '@motion-studio/shared';

/** The one workspace of the default signed-in member (test/setup.ts answers `GET /api/auth/me` with it). */
export const TEST_WORKSPACE_ID = '0a0b0c0d-1111-4222-8333-444455556666';

/** The page address inside the test workspace: `/w/<id>/` plus a hash route (`#/` by default). */
export const workspacePath = (hash = '#/'): string => `/w/${TEST_WORKSPACE_ID}/${hash}`;

type Role = MeResponse['workspaces'][number]['role'];

/** A signed-in user with one workspace: a member and not a server admin unless the test says otherwise. */
export function signedInMe(over: { role?: Role; isAdmin?: boolean; id?: string; name?: string } = {}): MeResponse {
  return {
    user: { id: over.id ?? 'u-test', email: 'ada@example.test', name: over.name ?? 'Ada', isAdmin: over.isAdmin ?? false, disabled: false, totpEnabled: true },
    workspaces: [{ id: TEST_WORKSPACE_ID, name: 'Acme', createdAt: 0, createdBy: 'u-admin', role: over.role ?? 'member' }],
    mustEnrollTotp: false,
    totpPending: false,
  };
}

let probe: MeResponse | null = signedInMe();
/** What the default probe answers in this test: a user (200), or `null` for signed out (401 `signed-out`). Reset before each test. */
export function setProbeMe(me: MeResponse | null): void { probe = me; }
export const probeMe = (): MeResponse | null => probe;

/** A ready codebase of the test workspace, linked by its server folder (`folder`). */
export const testCodebase = (name: string, folder: string): CodebaseView => ({
  id: `cb-${name}`, name, kind: 'git', url: null, ref: null, status: 'ready', error: null, sizeBytes: 1, syncedAt: 1, createdBy: 'u-test', createdAt: 1, folder,
});
let codebases: CodebaseView[] = [];
/** What `GET …/codebases` answers in this test (the codebase picker's list): none unless set. Reset before each test. */
export function setProbeCodebases(list: CodebaseView[]): void { codebases = list; }
export const probeCodebases = (): CodebaseView[] => codebases;

export function resetProbeMe(): void { probe = signedInMe(); codebases = []; }
