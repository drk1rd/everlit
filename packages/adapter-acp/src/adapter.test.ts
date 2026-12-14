import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@everlit/core';
import {
  EventCollector,
  noHands,
  runAdapterConformance,
  type SessionContext,
} from '@everlit/agent';
import { AcpAdapter } from './index.js';

const fixture = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'test-fixtures',
  'mock-acp-agent.mjs',
);
const make = (extra: Partial<ConstructorParameters<typeof AcpAdapter>[0]> = {}) =>
  new AcpAdapter({
    id: 'mock',
    displayName: 'Mock ACP',
    command: process.execPath,
    args: [fixture],
    ...extra,
  });
const input = (firstMessage: string, over = {}) => ({
  sessionId: 's1',
  cwd: os.tmpdir(),
  firstMessage,
  mode: 'build' as const,
  maxTurns: 10,
  budgetUsd: 1,
  ...over,
});
const ctx = (over: Partial<SessionContext> = {}): SessionContext => ({
  requestPermission: async () => 'allow',
  hands: noHands,
  ...over,
});
const texts = (evs: AgentEvent[]) =>
  evs.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text);

describe('AcpAdapter', () => {
  it('probes the agent and learns that it can resume', async () => {
    const a = make();
    expect(a.capabilities.resume).toBe(false);
    const p = await a.probe();
    expect(p).toMatchObject({ ok: true, version: '9.9.9' });
    expect(a.capabilities.resume).toBe(true);
    const missing = await make({ command: '/nonexistent/agent' }).probe();
    expect(missing.ok).toBe(false);
  });

  it('passes the adapter conformance checks', async () => {
    const a = make();
    await a.probe();
    const report = await runAdapterConformance(() => a, {
      cwd: os.tmpdir(),
      permissionPrompt: 'use a tool please',
      timeoutMs: 5000,
    });
    expect(report.filter((c) => c.status === 'fail')).toEqual([]);
    expect(report.filter((c) => c.status === 'skip')).toEqual([]);
  });

  it('streams text, reports cost, and routes permission requests with the tool kind', async () => {
    const asked: unknown[] = [];
    const s = make().start(
      input('hello there'),
      ctx({
        requestPermission: async (r) => {
          asked.push(r);
          return 'deny';
        },
      }),
    );
    const ev = new EventCollector(s);
    await ev.waitFor(() => ev.count('turn_end') === 1, 5000, 'first turn');
    expect(texts(ev.events)).toEqual(['echo: hello there']);
    expect(ev.events.some((e) => e.type === 'text_delta')).toBe(true);
    expect(ev.events.find((e) => e.type === 'cost' && e.usd > 0)).toBeTruthy();

    await s.send('use a tool');
    await ev.waitFor(() => ev.count('turn_end') === 2, 5000, 'second turn');
    expect(asked).toEqual([
      { toolName: 'Write notes.md', input: { path: 'notes.md' }, toolUseId: 't1', kind: 'edit' },
    ]);
    expect(ev.events.find((e) => e.type === 'tool_result')).toMatchObject({
      ok: false,
      summary: 'not allowed',
    });
    expect(texts(ev.events).at(-1)).toBe('Okay, I will not write it.');
    await s.close();
  });

  it('passes env and hands MCP to the agent but never host secrets', async () => {
    const s = make({
      env: { EVERLIT_TEST_VAR: '${HOME_ISH}-x' },
      baseEnv: { HOME_ISH: 'h', EVERLIT_SECRET_KEY: 'k'.repeat(40), PATH: process.env.PATH },
    }).start(
      input('show env', { toolEnv: { SOME_TOOL_VAR: '1' } }),
      ctx({ handsMcp: { name: 'hands', command: 'node', args: ['shim.js'], env: { A: 'b' } } }),
    );
    const ev = new EventCollector(s);
    await ev.waitFor(() => ev.count('turn_end') === 1, 5000, 'turn');
    expect(texts(ev.events)[0]).toBe('var=h-x leaked=no mcp=1');
    await s.close();
  });

  it('reports a crashed agent as an error and ends the stream', async () => {
    const s = make().start(input('please crash'), ctx());
    const ev = new EventCollector(s);
    await ev.waitFor(() => ev.ended, 5000, 'end');
    expect(ev.events.find((e) => e.type === 'error')).toBeTruthy();
  });

  it('switches to the configured mode ids', async () => {
    const a = make({ modes: { plan: 'plan', build: 'default' } });
    expect(a.capabilities.modes).toBe('native');
    const s = a.start(input('hi', { mode: 'plan' }), ctx());
    const ev = new EventCollector(s);
    await ev.waitFor(() => ev.count('turn_end') === 1, 5000, 'turn');
    await s.setMode('build');
    await s.close();
  });
});
