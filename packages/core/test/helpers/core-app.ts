/**
 * Server phase 6, Task 8: a workspace core for the route suites. A core always runs behind a front now (the platform);
 * here a pass-through one: every request is let in and acts for `TEST_ACTOR` (a server admin, so it may act on every job),
 * URLs start with `/api`, and no UI origin may embed a live preview unless a test passes its own `uiOrigins`.
 * `workspace`: the projects folder the core opens at start (created first), as the platform's WorkspaceHost does.
 * Server phase 6, Task 9: `configDir` is required by the core; absent here, each core gets a fresh folder in the OS temp
 * folder (removed after the file's tests). `requireSandbox` is the core's default (`true`): a test whose fake turns run
 * without a sandbox passes `false`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll } from 'vitest';
import type { PlatformActor } from '@motion-studio/shared';
import type { AppConfigStore } from '../../src/app-config.ts';
import type { Git } from '../../src/git.ts';
import { buildServer, type ServerDeps } from '../../src/server/app.ts';
import { WorkspaceStore } from '../../src/workspace-store.ts';

export const TEST_ACTOR: PlatformActor = { userId: 'test-user', label: 'Test', role: 'server-admin' };

export const passThroughFront = (actor: PlatformActor | null = TEST_ACTOR): ServerDeps['trustedFront'] => ({
  publicApiBase: '/api', actor: () => actor, authorize: () => undefined,
});

/** The temp config folders made by `testConfigDir()` in this test file: removed after its tests. */
const made: string[] = [];
afterAll(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A fresh config folder for a core or an approval broker (server phase 6: there is no default one), removed after the file's tests. */
export function testConfigDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ms-test-config-'));
  made.push(dir);
  return dir;
}

export type TestCoreDeps = Omit<ServerDeps, 'trustedFront' | 'uiOrigins' | 'configDir'> & Partial<Pick<ServerDeps, 'trustedFront' | 'uiOrigins' | 'configDir'>> & {
  /** The workspace (projects folder) the core opens at start: created when missing. */
  workspace?: string;
};

/** Creates the workspace folder `path` (when missing) and saves it as the core's workspace: the core opens it at start. */
export async function useWorkspace(appConfig: AppConfigStore, git: Git, path: string): Promise<void> {
  await WorkspaceStore.open(path, git);
  await appConfig.setWorkspacePath(path);
}

export async function buildTestCore(deps: TestCoreDeps): Promise<FastifyInstance> {
  const { workspace, ...rest } = deps;
  if (workspace !== undefined) await useWorkspace(rest.appConfig, rest.git, workspace);
  return buildServer({ requireSandbox: false, trustedFront: passThroughFront(), uiOrigins: () => [], ...rest, configDir: rest.configDir ?? testConfigDir() });
}
