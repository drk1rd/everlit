import { defineConfig } from 'vitest/config';

// One root config with a project per workspace package (the successor to vitest.workspace.ts).
export default defineConfig({
  resolve: { conditions: ['source'] },
  test: {
    projects: ['packages/*', 'apps/*'],
  },
});
