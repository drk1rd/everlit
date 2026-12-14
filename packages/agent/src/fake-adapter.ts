import type { AgentEvent, SessionMode } from '@everlit/core';
import { AsyncQueue } from './async-queue.js';
import type {
  AgentAdapter,
  AgentCapabilities,
  AgentSession,
  HandsResult,
  HandsToolName,
  SessionContext,
  StartInput,
} from './types.js';

/**
 * One step of a scripted fake turn.
 * - event: emit an AgentEvent as-is
 * - text: shorthand for a text event
 * - tool: emit tool_call, ask permission, emit tool_result (ok if allowed)
 * - hands: emit tool_call for a laptop tool, call ctx.hands, emit tool_result
 * - wait: pause (interrupt cuts it short)
 * - cost: emit a cumulative cost event
 * - question: emit a question (the turn then ends awaiting the user)
 * - done / error: end the session
 */
export type FakeStep =
  | { event: AgentEvent }
  | { text: string }
  | { tool: string; input?: unknown }
  | { hands: HandsToolName; args?: Record<string, unknown> }
  | { wait: number }
  | { cost: number }
  | { question: string }
  | { done: string }
  | { error: string };

export interface FakeScript {
  /** turns[0] runs after the first message; turns[i] after the i-th later message. */
  turns: FakeStep[][];
  /** What to do with messages beyond the scripted turns. Default: echo. */
  afterScript?: 'echo' | 'done';
  /** Added to the cumulative cost on each turn end (simulates spend). */
  costPerTurn?: number;
}

export interface FakeRecord {
  agentSessionId: string;
  messages: string[];
  modes: SessionMode[];
  interrupts: number;
  starts: StartInput[];
  closed: boolean;
}

/**
 * A deterministic adapter for tests and development: replays scripted events, accepts messages
 * in order, honours interrupt and mode switches, and resumes by agent session id.
 */
export class FakeAdapter implements AgentAdapter {
  readonly id: string = 'fake';
  readonly displayName = 'Fake agent (tests and development)';
  readonly capabilities: AgentCapabilities;
  /** By agent session id: what each conversation received (survives close for resume). */
  readonly records = new Map<
    string,
    FakeRecord & { turnIndex: number; cost: number; turns: number }
  >();
  private counter = 0;

  constructor(
    private scriptFor: (input: StartInput) => FakeScript = () => ({ turns: [[{ text: 'ok' }]] }),
    capabilities: Partial<AgentCapabilities> = {},
  ) {
    this.capabilities = {
      modes: 'native',
      interrupt: true,
      resume: true,
      permissions: 'per_tool',
      cost: true,
      hands: 'mcp',
      toolEnv: 'tools_only',
      streaming: false,
      ...capabilities,
    };
  }

  /** The record for an Everlit session id (last conversation started for it). */
  recordFor(sessionId: string): FakeRecord | undefined {
    for (const r of [...this.records.values()].reverse()) {
      if (r.starts.some((s) => s.sessionId === sessionId)) return r;
    }
    return undefined;
  }

  start(input: StartInput, ctx: SessionContext): AgentSession {
    let rec = input.resumeAgentSessionId ? this.records.get(input.resumeAgentSessionId) : undefined;
    if (!rec) {
      const agentSessionId = `fake-${++this.counter}`;
      rec = {
        agentSessionId,
        messages: [],
        modes: [input.mode],
        interrupts: 0,
        starts: [],
        closed: false,
        turnIndex: 0,
        cost: 0,
        turns: 0,
      };
      this.records.set(agentSessionId, rec);
    }
    rec.closed = false;
    // Cost and turns count from zero for each agent process (see AgentSession.events).
    rec.cost = 0;
    rec.turns = 0;
    rec.starts.push(input);
    return new FakeSession(rec, this.scriptFor(input), input, ctx);
  }
}

class FakeSession implements AgentSession {
  readonly events = new AsyncQueue<AgentEvent>();
  private inbox: string[] = [];
  private busy = false;
  private interrupted = false;
  private wake: (() => void) | null = null;
  private mode: SessionMode;
  private finished = false;

  constructor(
    private rec: FakeRecord & { turnIndex: number; cost: number; turns: number },
    private script: FakeScript,
    input: StartInput,
    private ctx: SessionContext,
  ) {
    this.mode = input.mode;
    this.events.push({ type: 'agent_session', id: rec.agentSessionId });
    this.inbox.push(input.firstMessage);
    void this.pump();
  }

  async send(text: string): Promise<void> {
    if (this.finished) throw new Error('session closed');
    this.inbox.push(text);
    void this.pump();
  }

  async interrupt(): Promise<void> {
    this.rec.interrupts++;
    if (this.busy) {
      this.interrupted = true;
      this.wake?.();
    }
  }

  async setMode(mode: SessionMode): Promise<void> {
    this.mode = mode;
    this.rec.modes.push(mode);
  }

  async close(): Promise<void> {
    this.finished = true;
    this.rec.closed = true;
    this.wake?.();
    this.events.end();
  }

  private async pump(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.inbox.length && !this.finished) {
        const msg = this.inbox.shift()!;
        this.rec.messages.push(msg);
        this.interrupted = false;
        const turn = this.nextTurn(msg);
        await this.runTurn(turn);
      }
    } finally {
      this.busy = false;
    }
  }

  private nextTurn(msg: string): FakeStep[] {
    const i = this.rec.turnIndex++;
    const scripted = this.script.turns[i];
    if (scripted) return scripted;
    if (this.script.afterScript === 'done') return [{ done: 'finished' }];
    return [{ text: `ack: ${msg}` }];
  }

  private async runTurn(steps: FakeStep[]): Promise<void> {
    for (const step of steps) {
      if (this.finished) return;
      if (this.interrupted) break;
      if ('event' in step) this.emit(step.event);
      else if ('text' in step) this.emit({ type: 'text', text: step.text });
      else if ('question' in step) this.emit({ type: 'question', text: step.question });
      else if ('cost' in step) {
        this.rec.cost = step.cost;
        this.emit({ type: 'cost', usd: this.rec.cost, turns: this.rec.turns });
      } else if ('wait' in step) await this.sleep(step.wait);
      else if ('tool' in step) {
        const id = `tool-${Math.random().toString(36).slice(2, 8)}`;
        this.emit({ type: 'tool_call', id, name: step.tool, input: step.input ?? {} });
        const decision = await this.ctx.requestPermission({
          toolName: step.tool,
          input: step.input ?? {},
          toolUseId: id,
        });
        if (this.finished) return;
        const ok = decision === 'allow';
        this.emit({ type: 'tool_result', id, ok, summary: ok ? 'done' : `denied (${decision})` });
      } else if ('hands' in step) {
        const id = `hands-${Math.random().toString(36).slice(2, 8)}`;
        this.emit({
          type: 'tool_call',
          id,
          name: `mcp__hands__${step.hands}`,
          input: step.args ?? {},
        });
        const r: HandsResult = await this.ctx.hands.call(step.hands, step.args ?? {});
        if (this.finished) return;
        this.emit({
          type: 'tool_result',
          id,
          ok: r.ok,
          summary: r.ok ? `exit ${r.exit_code ?? 0}` : (r.reason ?? r.status ?? 'failed'),
        });
      } else if ('done' in step) {
        this.endTurnCost();
        this.emit({ type: 'done', result: step.done });
        await this.close();
        return;
      } else if ('error' in step) {
        this.emit({ type: 'error', message: step.error });
        await this.close();
        return;
      }
    }
    if (this.finished) return;
    this.endTurnCost();
    this.emit({ type: 'turn_end' });
  }

  private endTurnCost(): void {
    this.rec.turns++;
    if (this.script.costPerTurn) {
      this.rec.cost += this.script.costPerTurn;
      this.emit({ type: 'cost', usd: Number(this.rec.cost.toFixed(6)), turns: this.rec.turns });
    }
  }

  private emit(e: AgentEvent): void {
    if (!this.finished) this.events.push(e);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wake = null;
        resolve();
      }, ms);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }

  /** Current mode (for assertions through the adapter record). */
  get currentMode(): SessionMode {
    return this.mode;
  }
}
