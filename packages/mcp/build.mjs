// Bundle the MCP server into one self-contained file shipped with the Claude Code plugin.
import { cpSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// The composition runtime the local preview serves (`preview` tool): its built dist/, next to the bundle.
const runtimeDist = fileURLToPath(new URL('../composition-runtime/dist/', import.meta.url));
const runtimeOut = fileURLToPath(new URL('../../plugin/server/runtime/', import.meta.url));
if (!existsSync(`${runtimeDist}index.html`)) {
  throw new Error('packages/composition-runtime/dist is missing: run `pnpm --filter @motion-studio/composition-runtime build` first.');
}

await build({
  entryPoints: ['src/index.ts'],
  outfile: '../../plugin/server/motion-studio-mcp.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  banner: { js: "// Motion Studio MCP server (bundled; source: packages/mcp). Do not edit.\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  legalComments: 'none',
  minify: true,
});
rmSync(runtimeOut, { recursive: true, force: true });
cpSync(runtimeDist, runtimeOut, { recursive: true });
console.log('Built plugin/server/motion-studio-mcp.mjs and plugin/server/runtime/');
