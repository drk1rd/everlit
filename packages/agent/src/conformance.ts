import { agentEventSchema, type AgentEvent } from '@everlit/core';
import { validateAdapter } from './registry.js';
import {
  noHands,
  type AgentAdapter,
  type AgentSession,
  type PermissionDecision,
  type SessionContext,
  type StartInput,
  type ToolRequest,
} from './types.js';

/** Collects a session's events and lets checks wait for one. */
export class EventCollector {
  readonly events: AgentEvent[] = [];
  ended = false;
  private listeners: (() => void)[] = [];

  constructor(session: AgentSession) {
    void (async () => {
      try {
        for await (const e of session.events) {
          this.events.push(e);
          this.listeners.forEach((l) => l());
        }
      } finally {
        this.ended = true;
        this.listeners.forEach((l) => l());
      }
    })();
  }

  count(type: AgentEvent['type']): number {
    return this.events.filter((e) => e.type === type).length;
  }

  /** Resolve when `pred` holds, reject after `timeoutMs`. */
  waitFor(pred: () => boolean, timeoutMs: number, what: string): Promise<void> {
    if (pred()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners = this.listeners.filter((l) => l !== check);
        reject(new Error(`timed out after ${timeoutMs} ms waiting for ${what}`));
      }, timeoutMs);
      const check = () => {
        if (pred()) {
          clearTimeout(timer);
          this.listeners = this.listeners.filter((l) => l !== check);
          resolve();
        }
      };
      this.listeners.push(check);
    });
  }
}

export interface ConformanceOptions {
  /** Working directory for the sessions (a scratch git repo for real agents). */
  cwd: string;
  /** A prompt the agent answers quickly without tools. */
  simplePrompt?: string;
  /** A prompt that keeps the agent busy long enough to interrupt. */
  longPrompt?: string;
  /** A prompt that makes the agent ask permission for a tool. Skips the check if absent. */
  permissionPrompt?: string;
  /** Per-step timeout (real agents need tens of seconds). */
  timeoutMs?: number;
}

export interface ConformanceCheck {
  name: string;
  status: 'pass' | 'fail' | 'skip';
  detail?: string;
}

/**
 * Run the adapter contract checks against any adapter. Returns a report instead of asserting,
 * so it works with any test runner and from `everlit doctor`:
 *
 *   const report = await runAdapterConformance(() => myAdapter, { cwd });
 *   expect(report.filter((c) => c.status === 'fail')).toEqual([]);
 */
export async function runAdapterConformance(
  makeAdapter: () => AgentAdapter | Promise<AgentAdapter>,
  opts: ConformanceOptions,
): Promise<ConformanceCheck[]> {
  const timeout = opts.timeoutMs ?? 10_000;
  const simple = opts.simplePrompt ?? 'Reply with the single word: ready';
  const long = opts.longPrompt ?? 'Count slowly from 1 to 200, one number per line.';
  const report: ConformanceCheck[] = [];
  const check = async (name: string, fn: () => Promise<void | 'skip'>, skipWhy?: string) => {
    if (skipWhy) {
      report.push({ name, status: 'skip', detail: skipWhy });
      return;
    }
    try {
      const r = await fn();
      report.push({ name, status: r === 'skip' ? 'skip' : 'pass' });
    } catch (err) {
      report.push({ name, status: 'fail', detail: (err as Error).message });
    }
  };

  let adapter: AgentAdapter;
  try {
    adapter = validateAdapter(await makeAdapter(), 'adapter');
    report.push({ name: 'declares a valid id, name and capabilities', status: 'pass' });
  } catch (err) {
    report.push({
      name: 'declares a valid id, name and capabilities',
      status: 'fail',
      detail: (err as Error).message,
    });
    return report;
  }
  const caps = adapter.capabilities;
  const permissionCalls: ToolRequest[] = [];
  let decision: PermissionDecision = 'deny';
  const ctx: SessionContext = {
    requestPermission: async (req) => {
      permissionCalls.push(req);
      return decision;
    },
    hands: noHands,
  };
  const input = (over: Partial<StartInput> = {}): StartInput => ({
    sessionId: `conformance-${Math.random().toString(36).slice(2, 8)}`,
    cwd: opts.cwd,
    firstMessage: simple,
    mode: 'build',
    maxTurns: 10,
    budgetUsd: 1,
    ...over,
  });

  const session = adapter.start(input(), ctx);
  const ev = new EventCollector(session);
  let agentSessionId: string | undefined;

  await check('reports its conversation id first', async () => {
    await ev.waitFor(() => ev.events.length > 0, timeout, 'the first event');
    const first = ev.events[0]!;
    if (first.type !== 'agent_session')
      throw new Error(`first event was ${first.type}, expected agent_session`);
    agentSessionId = first.id;
  });

  await check('completes a turn for the first message', async () => {
    await ev.waitFor(() => ev.count('turn_end') + ev.count('done') >= 1, timeout, 'turn_end');
  });

  await check('takes further messages, one turn each, in order', async () => {
    const before = ev.count('turn_end');
    await session.send(simple);
    await session.send(simple);
    await ev.waitFor(
      () => ev.count('turn_end') >= before + 2,
      timeout * 2,
      'two more turn_end events',
    );
  });

  await check(
    'interrupt ends the current turn without ending the session',
    async () => {
      const before = ev.count('turn_end');
      await session.send(long);
      await new Promise((r) => setTimeout(r, Math.min(500, timeout / 4)));
      await session.interrupt();
      await ev.waitFor(() => ev.count('turn_end') > before, timeout, 'turn_end after interrupt');
      if (ev.ended) throw new Error('the session ended after interrupt');
    },
    caps.interrupt ? undefined : 'adapter does not support interrupt',
  );

  await check(
    'asks the host before running a tool',
    async () => {
      decision = 'deny';
      const before = permissionCalls.length;
      const turns = ev.count('turn_end');
      await session.send(opts.permissionPrompt!);
      await ev.waitFor(() => ev.count('turn_end') > turns, timeout * 2, 'turn_end');
      if (permissionCalls.length === before)
        throw new Error('no permission request reached the host');
    },
    caps.permissions !== 'per_tool'
      ? 'adapter does not ask per tool'
      : opts.permissionPrompt
        ? undefined
        : 'no permissionPrompt given',
  );

  await check('every event matches the event schema', async () => {
    const bad = ev.events.find((e) => !agentEventSchema.safeParse(e).success);
    if (bad) throw new Error(`invalid event: ${JSON.stringify(bad).slice(0, 200)}`);
  });

  await check('close ends the event stream', async () => {
    await session.close();
    await ev.waitFor(() => ev.ended, timeout, 'the event stream to end');
  });

  await check(
    'resumes the same conversation by id',
    async () => {
      if (!agentSessionId) throw new Error('no conversation id from the first session');
      const resumed = adapter.start(input({ resumeAgentSessionId: agentSessionId }), ctx);
      const ev2 = new EventCollector(resumed);
      try {
        await ev2.waitFor(() => ev2.count('agent_session') > 0, timeout, 'agent_session');
        const id = (ev2.events.find((e) => e.type === 'agent_session') as { id: string }).id;
        if (id !== agentSessionId) throw new Error(`resumed as ${id}, expected ${agentSessionId}`);
        await ev2.waitFor(
          () => ev2.count('turn_end') + ev2.count('done') >= 1,
          timeout,
          'turn_end',
        );
      } finally {
        await resumed.close();
      }
    },
    caps.resume ? undefined : 'adapter does not support resume',
  );

  return report;
}
