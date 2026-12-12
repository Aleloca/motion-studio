import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Server phase 6: the single-user screens are gone. The first-run setup (Welcome), its one-click setup actions and the
 * local-folder bridge members have no place in a page served by the multi-user server.
 */
const SRC = join(import.meta.dirname, '../src');
const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? files(path) : /\.(tsx?|css)$/.test(name) ? [path] : [];
});

describe('single-user screens removed', () => {
  it('no screen imports Welcome or SetupAction', () => {
    for (const gone of ['screens/Welcome.tsx', 'screens/welcome.css', 'components/SetupAction.tsx', 'legacySetup.ts']) expect(existsSync(join(SRC, gone)), gone).toBe(false);
    const offenders = files(SRC).filter((f) => /from '[^']*\/(?:Welcome|SetupAction|legacySetup)(?:\.tsx?)?'|import '[^']*welcome\.css'/.test(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => relative(SRC, f))).toEqual([]);
  });

  it('nothing in the page reaches for local folders, the UI token or the platform switch', () => {
    const offenders = files(SRC).filter((f) => /\b(?:isPlatformMode|desktopToken|pickFolder|pickFile|revealPath|uiToken|setRendersRunning|getSetup|setWorkspace)\b/.test(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => relative(SRC, f))).toEqual([]);
  });
});
