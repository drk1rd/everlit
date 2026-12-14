// A tiny ACP agent for tests. Behaviour depends on the prompt text:
//   "tool"  → asks permission to write a file, reports the result
//   "Count" → streams until cancelled
//   "env"   → echoes $EVERLIT_TEST_VAR and whether EVERLIT_SECRET_KEY leaked
//   "crash" → exits with code 3
//   other   → echoes the prompt and reports usage
import readline from 'node:readline';

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const sessions = new Map();
let n = 0;
let reqId = 1000;
const waiting = new Map();
const cancelled = new Set();
let usage = 0;

function update(sessionId, update) {
  send({ method: 'session/update', params: { sessionId, update } });
}
function chunk(sessionId, text) {
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
}
function ask(method, params) {
  const id = reqId++;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

async function prompt(id, { sessionId, prompt }) {
  const text = prompt.map((b) => b.text ?? '').join('');
  const s = sessions.get(sessionId);
  s.history.push(text);
  if (text.includes('crash')) process.exit(3);
  if (text.includes('Count')) {
    cancelled.delete(sessionId);
    for (let i = 1; i <= 400 && !cancelled.has(sessionId); i++) {
      chunk(sessionId, `${i}\n`);
      await new Promise((r) => setTimeout(r, 20));
    }
    return send({
      id,
      result: { stopReason: cancelled.has(sessionId) ? 'cancelled' : 'end_turn' },
    });
  }
  if (text.includes('tool')) {
    update(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      title: 'Write notes.md',
      kind: 'edit',
      status: 'pending',
      rawInput: { path: 'notes.md' },
    });
    const r = await ask('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: 't1' },
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    });
    const ok = r.outcome?.outcome === 'selected' && r.outcome.optionId === 'yes';
    update(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: ok ? 'completed' : 'failed',
      content: [
        { type: 'content', content: { type: 'text', text: ok ? 'wrote notes.md' : 'not allowed' } },
      ],
    });
    chunk(sessionId, ok ? 'Done.' : 'Okay, I will not write it.');
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (text.includes('env')) {
    chunk(
      sessionId,
      `var=${process.env.EVERLIT_TEST_VAR ?? ''} leaked=${process.env.EVERLIT_SECRET_KEY ? 'yes' : 'no'} mcp=${s.mcpServers.length}`,
    );
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  chunk(sessionId, 'echo: ');
  chunk(sessionId, text);
  usage += 0.01;
  update(sessionId, {
    sessionUpdate: 'usage_update',
    used: 100,
    size: 1000,
    cost: { amount: Number(usage.toFixed(2)), currency: 'USD' },
  });
  send({ id, result: { stopReason: 'end_turn' } });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === undefined) {
    waiting.get(m.id)?.(m.result ?? {});
    waiting.delete(m.id);
    return;
  }
  const p = m.params ?? {};
  switch (m.method) {
    case 'initialize':
      return send({
        id: m.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
          agentInfo: { name: 'mock-acp', version: '9.9.9' },
          authMethods: [],
        },
      });
    case 'session/new': {
      const sessionId = `mock-${++n}`;
      sessions.set(sessionId, { history: [], mode: 'default', mcpServers: p.mcpServers ?? [] });
      return send({
        id: m.id,
        result: {
          sessionId,
          modes: {
            currentModeId: 'default',
            availableModes: [
              { id: 'plan', name: 'Plan' },
              { id: 'default', name: 'Default' },
            ],
          },
        },
      });
    }
    case 'session/resume':
      if (!sessions.has(p.sessionId))
        sessions.set(p.sessionId, { history: [], mode: 'default', mcpServers: p.mcpServers ?? [] });
      return send({ id: m.id, result: {} });
    case 'session/set_mode':
      sessions.get(p.sessionId).mode = p.modeId;
      chunk(p.sessionId, '');
      return send({ id: m.id, result: {} });
    case 'session/prompt':
      return void prompt(m.id, p);
    case 'session/cancel':
      cancelled.add(p.sessionId);
      return;
    default:
      if (m.id !== undefined)
        send({ id: m.id, error: { code: -32601, message: 'method not found' } });
  }
});
