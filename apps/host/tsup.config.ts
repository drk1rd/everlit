import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/main.ts', 'src/hands-mcp.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  clean: true,
  silent: true,
  // Workspace packages are bundled in; every npm package stays external and must be listed in
  // this app's package.json dependencies (see scripts/check-deps.mjs).
  noExternal: [/^@everlit\//],
  external: [/^(?!@everlit\/)(@[^/]+\/)?[^./][^/]*/],
  esbuildOptions(options) {
    options.conditions = ['source'];
  },
  banner: { js: '#!/usr/bin/env node' },
});
