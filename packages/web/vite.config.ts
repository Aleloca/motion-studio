import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

const here = fileURLToPath(new URL('.', import.meta.url));

/** Dev server: a client review link (`/r/<token>`) opens the review page, as the platform server does (`GET /r/:token`). */
const reviewLinks: Plugin = {
  name: 'ms-review-links',
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      if (req.url && /^\/r\/[A-Za-z0-9_-]+\/?(?:\?.*)?$/.test(req.url)) req.url = '/review.html';
      next();
    });
  },
};

// The version shown in Settings → Updates: the one of the published CLI (the desktop app ships the same number).
const { version } = JSON.parse(readFileSync(new URL('../../apps/cli/package.json', import.meta.url), 'utf8')) as { version: string };

// The API the dev server proxies to: the single-user core by default; `MS_API_TARGET=http://127.0.0.1:4400` runs the UI
// against the platform server (`pnpm platform:dev`), websockets included.
const apiTarget = process.env['MS_API_TARGET'] ?? 'http://127.0.0.1:4317';

export default defineConfig({
  plugins: [react(), reviewLinks],
  define: { __APP_VERSION__: JSON.stringify(version) },
  server: { port: 5173, proxy: { '/api': { target: apiTarget, ws: true }, '/r-media': { target: apiTarget } } },
  build: {
    outDir: 'dist', emptyOutDir: true,
    // Local app served from disk: split the libraries and the shared catalogs/schemas from the app code so no chunk
    // crosses Vite's 500 kB warning (the build must stay warning-free).
    rollupOptions: {
      // Two pages: the app, and the client review page (phase 5), which loads none of the app shell.
      input: { main: resolve(here, 'index.html'), review: resolve(here, 'review.html') },
      // zod ships `/*#__PURE__*/` comments Rollup cannot place; harmless, and not ours to fix.
      onwarn(warning, warn) {
        if (warning.code === 'INVALID_ANNOTATION' && warning.id?.includes('node_modules')) return;
        warn(warning);
      },
      output: {
        manualChunks(id) {
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'react';
          if (id.includes('node_modules')) return 'vendor';
          // The two catalogs apart (each ≈300 kB): the client review page then loads no chunk past the 500 kB warning.
          const catalog = /[\\/]packages[\\/]shared[\\/]src[\\/]i18n[\\/](en|it)\.ts$/.exec(id);
          if (catalog) return `i18n-${catalog[1]}`;
          if (/[\\/]packages[\\/]shared[\\/]/.test(id)) return 'shared';
          return undefined;
        },
      },
    },
  },
  test: { environment: 'jsdom', setupFiles: ['../../test-support/isolate-user-data.ts', './test/setup-locale.ts', './test/setup.ts'], testTimeout: 20_000 },
});
