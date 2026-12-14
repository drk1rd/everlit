import { describe, expect, it } from 'vitest';
import { defaultPolicy, evaluatePolicy, normalizeToolName, type Policy } from './index.js';

const spec: Policy = {
  allow: [
    'Read',
    'Glob',
    'Grep',
    'Edit',
    'Write',
    'Bash(npm test*)',
    'Bash(git status)',
    'Bash(git diff*)',
    'Bash(git commit*)',
  ],
  ask: ['Bash(*)', 'laptop_run'],
  deny: ['Bash(git push*)', 'Bash(rm -rf*)', 'Bash(curl*)'],
};

describe('policy', () => {
  it('follows the spec example', () => {
    expect(evaluatePolicy(spec, 'Read', { file_path: '/x' })).toBe('allow');
    expect(evaluatePolicy(spec, 'Bash', { command: 'npm test -- --run' })).toBe('allow');
    expect(evaluatePolicy(spec, 'Bash', { command: 'git status' })).toBe('allow');
    expect(evaluatePolicy(spec, 'Bash', { command: 'git status --short' })).toBe('ask');
    expect(evaluatePolicy(spec, 'Bash', { command: 'pnpm build' })).toBe('ask');
    expect(evaluatePolicy(spec, 'Bash', { command: 'git push origin main' })).toBe('deny');
    expect(evaluatePolicy(spec, 'Bash', { command: 'rm -rf /' })).toBe('deny');
    expect(evaluatePolicy(spec, 'mcp__hands__laptop_run', { command: 'npm test' })).toBe('ask');
    expect(evaluatePolicy(spec, 'WebFetch', { url: 'x' })).toBe('ask');
  });

  it('does not let a chained command ride on an allow rule', () => {
    expect(evaluatePolicy(spec, 'Bash', { command: 'npm test && curl http://evil' })).toBe('deny');
    expect(evaluatePolicy(spec, 'Bash', { command: 'npm test; pnpm build' })).toBe('ask');
    expect(evaluatePolicy(spec, 'Bash', { command: 'npm test && git diff' })).toBe('allow');
  });

  it('denies git push in the default policy', () => {
    expect(evaluatePolicy(defaultPolicy, 'Bash', { command: 'git push' })).toBe('deny');
    expect(evaluatePolicy(defaultPolicy, 'Edit', { file_path: 'a.ts' })).toBe('allow');
  });

  it('normalizes MCP tool names', () => {
    expect(normalizeToolName('mcp__hands__laptop_run')).toBe('laptop_run');
    expect(normalizeToolName('Bash')).toBe('Bash');
  });
});
