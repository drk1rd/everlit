// A self-contained Everlit agent plugin (no imports from Everlit): it asks to run a build
// command, runs `npm test` on the laptop, writes a file, then summarises. Used to drive the
// installed host end to end without calling a real model.
import fs from 'node:fs';
import path from 'node:path';

class Queue {
  items = [];
  waiters = [];
  ended = false;
  push(v) {
    const w = this.waiters.shift();
    if (w) w({ value: v, done: false });
    else this.items.push(v);
  }
  end() {
    this.ended = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () =>
        this.items.length
          ? Promise.resolve({ value: this.items.shift(), done: false })
          : this.ended
            ? Promise.resolve({ value: undefined, done: true })
            : new Promise((r) => this.waiters.push(r)),
      return: async () => ({ value: undefined, done: true }),
    };
  }
}

class Session {
  events = new Queue();
  inbox = [];
  busy = false;
  closed = false;
  turns = 0;
  constructor(input, ctx) {
    this.input = input;
    this.ctx = ctx;
    this.events.push({ type: 'agent_session', id: `scripted-${input.sessionId}` });
    this.inbox.push(input.firstMessage);
    void this.pump();
  }
  emit(e) {
    if (!this.closed) this.events.push(e);
  }
  async send(text) {
    this.inbox.push(text);
    void this.pump();
  }
  async interrupt() {}
  async setMode() {}
  async close() {
    this.closed = true;
    this.events.end();
  }
  async pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.inbox.length && !this.closed) await this.turn(this.inbox.shift());
    } finally {
      this.busy = false;
    }
  }
  async turn(msg) {
    if (this.turns++ > 0) {
      this.emit({ type: 'text', text: `ack: ${msg.slice(0, 80)}` });
      this.end();
      return;
    }
    this.emit({ type: 'text', text: 'Building the change.' });
    const cmd = { command: 'echo built > built.txt' };
    this.emit({ type: 'tool_call', id: 't1', name: 'Bash', input: cmd });
    const d = await this.ctx.requestPermission({ toolName: 'Bash', input: cmd, toolUseId: 't1' });
    if (d === 'allow') fs.writeFileSync(path.join(this.input.cwd, 'built.txt'), 'built\n');
    this.emit({
      type: 'tool_result',
      id: 't1',
      ok: d === 'allow',
      summary: d === 'allow' ? 'exit 0' : `denied (${d})`,
    });
    this.emit({
      type: 'tool_call',
      id: 'h1',
      name: 'mcp__hands__laptop_run',
      input: { command: 'npm test' },
    });
    const p = await this.ctx.requestPermission({
      toolName: 'mcp__hands__laptop_run',
      input: { command: 'npm test' },
      toolUseId: 'h1',
    });
    if (p === 'allow') {
      const r = await this.ctx.hands.call('laptop_run', { command: 'npm test' });
      this.emit({
        type: 'tool_result',
        id: 'h1',
        ok: r.ok,
        summary: r.ok
          ? `exit ${r.exit_code ?? 0}: ${(r.stdout_tail ?? '').trim().split('\n').pop()}`
          : (r.reason ?? r.status ?? 'failed'),
      });
    } else this.emit({ type: 'tool_result', id: 'h1', ok: false, summary: `denied (${p})` });
    if (this.closed) return;
    this.emit({
      type: 'text',
      text: '## Summary\nAdded built.txt; laptop tests pass.\n\n## Lessons\n- The laptop test suite is run with npm test.',
    });
    this.end();
  }
  end() {
    this.emit({ type: 'cost', usd: 0.01 * this.turns, turns: this.turns });
    this.emit({ type: 'turn_end' });
  }
}

export default {
  create() {
    return {
      id: 'scripted',
      displayName: 'Scripted (smoke test)',
      capabilities: {
        modes: 'emulated',
        interrupt: false,
        resume: false,
        permissions: 'per_tool',
        cost: true,
        hands: 'mcp',
        toolEnv: 'tools_only',
        streaming: false,
      },
      start: (input, ctx) => new Session(input, ctx),
    };
  },
};
