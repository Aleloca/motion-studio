import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
// No real request to a paid provider or Google Fonts from any test (Task 8 review): see the module.
import './block-provider-network.ts';

/**
 * Global test isolation (decisions log 141, round 5): every test file runs with its own throwaway config folder and home,
 * so no code path that falls back to a default (`os.homedir()`, a `~/…` workspace, a script reading
 * `MOTION_STUDIO_CONFIG_DIR`) can reach the user's real `~/Library/Application Support/Motion Studio` or `~/MotionStudio`.
 * Registered in every package's vitest config. The stores also refuse a real path under vitest (`assertNotRealUserData`).
 * Server phase 6: the core has no default config folder any more (`defaultConfigDir()` is gone).
 */
const root = mkdtempSync(join(tmpdir(), 'ms-test-home-'));
const home = join(root, 'home');
const config = join(root, 'config');
for (const [k, v] of Object.entries({
  MOTION_STUDIO_CONFIG_DIR: config, HOME: home, USERPROFILE: home,
  XDG_CONFIG_HOME: join(home, '.config'), APPDATA: join(home, 'AppData', 'Roaming'),
})) process.env[k] = v;

afterAll(() => { rmSync(root, { recursive: true, force: true }); });
