import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { build, defineConfig } from 'tsup';

const PAGE_SRC = 'src/address-page';
const PAGE_OUT = 'dist/address-page';

// Electron main and the two preloads are CommonJS; the shared i18n and the core's zip writer (the only part of the core the
// shell uses: «Importa una cartella») are bundled in, `electron` stays external, and so does the rest of the core, which the
// shell never ships (an import of it fails at start instead of pulling the server in). Then the address page (server
// phase 6): its script as a plain browser bundle, its html and css copied beside it.
export default defineConfig({
  entry: { main: 'src/main.ts', preload: 'src/preload.ts', 'address-preload': `${PAGE_SRC}/preload.ts` },
  format: ['cjs'],
  outExtension: () => ({ js: '.cjs' }),
  platform: 'node',
  target: 'node22',
  clean: true,
  shims: true,
  noExternal: [/^@motion-studio\/shared(?:\/|$)/, /^@motion-studio\/core\/zip-writer$/],
  external: ['electron', /^@motion-studio\/core(?!\/zip-writer$)/],
  async onSuccess() {
    await build({
      entry: { address: `${PAGE_SRC}/address.ts` }, format: ['iife'], platform: 'browser', target: 'chrome140', outDir: PAGE_OUT,
      outExtension: () => ({ js: '.js' }), clean: false, silent: true, config: false,
    });
    mkdirSync(PAGE_OUT, { recursive: true });
    for (const f of ['address.html', 'address.css']) copyFileSync(join(PAGE_SRC, f), join(PAGE_OUT, f));
  },
});
