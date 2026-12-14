import { describe, expect, it } from 'vitest';
import { canTransition, isTerminal, sessionStates } from './index.js';

describe('session state machine', () => {
  it('allows the happy path', () => {
    const path = [
      'queued',
      'starting',
      'running',
      'waiting',
      'running',
      'ready_for_review',
      'merged',
    ] as const;
    for (let i = 1; i < path.length; i++) expect(canTransition(path[i - 1]!, path[i]!)).toBe(true);
  });

  it('allows retry and cancel, refuses leaving terminal states', () => {
    expect(canTransition('failed', 'running')).toBe(true);
    expect(canTransition('ready_for_review', 'running')).toBe(true);
    for (const s of sessionStates) {
      if (!isTerminal(s)) expect(canTransition(s, 'cancelled')).toBe(true);
    }
    expect(canTransition('merged', 'running')).toBe(false);
    expect(canTransition('cancelled', 'queued')).toBe(false);
    expect(canTransition('queued', 'running')).toBe(false);
  });
});
