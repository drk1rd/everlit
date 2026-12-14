import { describe, expect, it } from 'vitest';
import { EVERLIT_VERSION } from './index.js';

describe('version', () => {
  it('is semver', () => {
    expect(EVERLIT_VERSION).toMatch(/^\d+\.\d+\.\d+(-[\w.]+)?$/);
  });
});
