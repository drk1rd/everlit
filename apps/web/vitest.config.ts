import { defineProject } from 'vitest/config';

export default defineProject({
  resolve: { conditions: ['source'] },
  test: { environment: 'jsdom', include: ['src/**/*.test.{ts,tsx}'] },
});
