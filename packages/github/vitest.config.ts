import { defineProject } from 'vitest/config';

// Resolve workspace packages to their TypeScript source (the `source` export condition).
const conditions = ['source', 'module', 'node', 'import', 'default'];

export default defineProject({
  resolve: { conditions },
  ssr: { resolve: { conditions, externalConditions: conditions } },
  test: { environment: 'node', include: ['src/**/*.test.{ts,tsx}'] },
});
