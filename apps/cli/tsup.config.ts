import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'tsup';

/*
 * The published `everlit` package: the CLI, the host (`everlit-host`) and the hands MCP shim in
 * one bundle, with the built dashboard in dist/web. Workspace packages are bundled in; every npm
 * package stays external and is listed in package.json (scripts/check-deps.mjs checks).
 */
export default defineConfig({
  entry: {
    main: 'src/main.ts',
    host: '../host/src/main.ts',
    'hands-mcp': '../host/src/hands-mcp.ts',
  },
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  clean: true,
  silent: true,
  noExternal: [/^@everlit\//],
  external: [/^(?!@everlit\/)(@[^/]+\/)?[^./][^/]*/],
  esbuildOptions(options) {
    options.conditions = ['source'];
  },
  banner: { js: '#!/usr/bin/env node' },
  async onSuccess() {
    const web = path.resolve('../web/dist');
    if (!fs.existsSync(path.join(web, 'index.html'))) {
      throw new Error('apps/web is not built; run pnpm build at the repo root');
    }
    fs.cpSync(web, path.resolve('dist/web'), { recursive: true });
  },
});
