/**
 * Server phase 6, Task 8: the single-user server is gone. The core is built only behind a front (the platform), and the
 * package exports nothing of the old local server (startServer, the UI token, the boot lock, the running instance, the
 * login-shell PATH).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as core from '../src/index.ts';
import { AppConfigStore } from '../src/app-config.ts';
import { Git } from '../src/git.ts';
import { buildServer, type ServerDeps } from '../src/server/app.ts';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { buildTestCore } from './helpers/core-app.ts';
import { testDownloads } from './helpers/downloads.ts';

let base: string;
beforeEach(async () => { base = await mkdtemp(join(tmpdir(), 'ms-core-app-')); });
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

const deps = (): Omit<ServerDeps, 'trustedFront'> => ({
  appConfig: new AppConfigStore(join(base, 'config')), configDir: join(base, 'config'), git: new Git(), runner: new ClaudeCodeRunner(['claude']),
  doctor: async () => [], downloads: testDownloads(join(base, 'downloads')), uiOrigins: () => [],
});

describe('the core without the single-user server', () => {
  it('index.ts exports no startServer, AlreadyRunningError, ui-token or shell-path symbol', () => {
    // `createSharedCoreDeps` was not deleted: it moved to platform/core-deps.ts (the platform's start uses it); it is just
    // no longer part of the package's index.
    const gone = [
      'startServer', 'AlreadyRunningError', 'uiOriginsOf', 'isLoopbackHost', 'createSharedCoreDeps',
      'loadOrCreateUiToken', 'readUiToken', 'tokenMatches', 'uiUrl', 'writeServerInfo', 'readServerInfo', 'removeServerInfo', 'isProcessAlive',
      'findRunningInstance', 'answersHealth', 'resolveLoginShellPath', 'spawnBounded', 'moveToTrash',
    ];
    expect(gone.filter((name) => name in core)).toEqual([]);
    // What stays: the core's builder.
    expect(typeof core.buildServer).toBe('function');
  });

  it('a core without trustedFront does not compile', () => {
    // @ts-expect-error trustedFront is required: a core always runs behind the platform.
    const build = () => buildServer(deps());
    expect(typeof build).toBe('function');
  });

  it('buildTestCore: a pass-through front, /api URLs, health without a pid', async () => {
    const app = await buildTestCore({ requireSandbox: false, ...deps(), workspace: join(base, 'ws') });
    try {
      expect((await app.inject('/api/health')).json()).toEqual({ ok: true });
      expect((await app.inject('/api/workspace')).json()).toMatchObject({ path: null, error: null, settings: { maxConcurrentJobs: 2 } });
      expect((await app.inject('/api/workspace')).json()).not.toHaveProperty('suggestedPath');
    } finally {
      await app.close();
    }
  });
});
