import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@everlit/core';
import { FakeAdapter, noHands, type SessionContext } from './index.js';

const ctx: SessionContext = { requestPermission: async () => 'allow', hands: noHands };
const input = {
  sessionId: 's1',
  cwd: '/tmp',
  firstMessage: 'go',
  mode: 'plan' as const,
  maxTurns: 10,
  budgetUsd: 1,
};

async function take(events: AsyncIterable<AgentEvent>, n: number): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of events) {
    out.push(e);
    if (out.length === n) break;
  }
  return out;
}

describe('FakeAdapter', () => {
  it('replays a turn, then echoes messages in order', async () => {
    const a = new FakeAdapter(() => ({ turns: [[{ text: 'planning' }]] }));
    const s = a.start(input, ctx);
    const it = s.events[Symbol.asyncIterator]();
    const next = async () => (await it.next()).value as AgentEvent;
    expect(await next()).toEqual({ type: 'agent_session', id: 'fake-1' });
    expect(await next()).toEqual({ type: 'text', text: 'planning' });
    expect(await next()).toEqual({ type: 'turn_end' });
    await s.send('one');
    await s.send('two');
    expect([await next(), await next(), await next(), await next()]).toEqual([
      { type: 'text', text: 'ack: one' },
      { type: 'turn_end' },
      { type: 'text', text: 'ack: two' },
      { type: 'turn_end' },
    ]);
    expect(a.recordFor('s1')!.messages).toEqual(['go', 'one', 'two']);
    await s.close();
  });

  it('asks permission for tools and honours interrupt', async () => {
    let asked = 0;
    const a = new FakeAdapter(() => ({
      turns: [[{ tool: 'Bash', input: { command: 'ls' } }, { wait: 10_000 }, { text: 'never' }]],
    }));
    const s = a.start(input, { ...ctx, requestPermission: async () => (asked++, 'deny') });
    const evs = await take(s.events, 3);
    expect(evs[2]).toMatchObject({ type: 'tool_result', ok: false });
    expect(asked).toBe(1);
    await s.interrupt();
    const [end] = await take(s.events, 1);
    expect(end).toEqual({ type: 'turn_end' });
    await s.close();
  });

  it('resumes a conversation by agent session id', async () => {
    const a = new FakeAdapter(() => ({ turns: [[{ text: 'first' }], [{ text: 'second' }]] }));
    const s1 = a.start(input, ctx);
    await take(s1.events, 3);
    await s1.close();
    const s2 = a.start({ ...input, firstMessage: 'continue', resumeAgentSessionId: 'fake-1' }, ctx);
    const evs = await take(s2.events, 3);
    expect(evs).toEqual([
      { type: 'agent_session', id: 'fake-1' },
      { type: 'text', text: 'second' },
      { type: 'turn_end' },
    ]);
    await s2.close();
  });
});

import { runAdapterConformance } from './conformance.js';

describe('FakeAdapter conformance', () => {
  it('passes every check', async () => {
    const a = new FakeAdapter((i) =>
      i.firstMessage.startsWith('Count')
        ? { turns: [[{ wait: 5000 }]] }
        : { turns: [], afterScript: 'echo' },
    );
    const report = await runAdapterConformance(() => a, { cwd: '/tmp', timeoutMs: 2000 });
    expect(report.filter((c) => c.status === 'fail')).toEqual([]);
    expect(report.filter((c) => c.status === 'pass').length).toBeGreaterThanOrEqual(7);
  });
});
