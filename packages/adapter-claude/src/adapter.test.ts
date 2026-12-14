import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Options, query as realQuery } from '@anthropic-ai/claude-agent-sdk';
import {
  AsyncQueue,
  EventCollector,
  noHands,
  runAdapterConformance,
  type SessionContext,
} from '@everlit/agent';
import {
  ClaudeAdapter,
  mapSdkMessage,
  newMapState,
  repoInstructions,
  spawnInSandbox,
} from './index.js';

/**
 * A stand-in for the SDK's query(): reads the prompt stream and answers like Claude Code would,
 * so the adapter's real code paths (permissions, interrupt, modes, resume) run without a model.
 */
function simulatedQuery(seen: { options?: Options; modes: string[] }) {
  let sessions = 0;
  return (({
    prompt,
    options,
  }: {
    prompt: AsyncIterable<{ message: { content: string } }>;
    options: Options;
  }) => {
    seen.options = options;
    const out = new AsyncQueue<unknown>();
    const sessionId = options.resume ?? `sess-${++sessions}`;
    let turns = 0;
    let interrupted: (() => void) | null = null;
    out.push({ type: 'system', subtype: 'init', session_id: sessionId });
    const result = () => {
      turns++;
      out.push({
        type: 'result',
        subtype: 'success',
        num_turns: turns,
        total_cost_usd: turns * 0.01,
        result: 'ok',
      });
    };
    void (async () => {
      for await (const m of prompt) {
        const text = m.message.content;
        if (text.includes('Count')) {
          for (let i = 1; i < 500; i++) {
            const stop = await new Promise<boolean>((r) => {
              interrupted = () => r(true);
              setTimeout(() => r(false), 10);
            });
            if (stop) break;
            out.push({
              type: 'stream_event',
              parent_tool_use_id: null,
              event: { type: 'content_block_delta', delta: { type: 'text_delta', text: `${i} ` } },
            });
          }
          out.push({
            type: 'result',
            subtype: 'error_during_execution',
            num_turns: turns,
            total_cost_usd: turns * 0.01,
            errors: [],
          });
          continue;
        }
        if (text.includes('tool')) {
          out.push({
            type: 'assistant',
            parent_tool_use_id: null,
            message: {
              content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }],
            },
          });
          const d = await options.canUseTool!('Bash', { command: 'ls' }, {
            signal: new AbortController().signal,
            toolUseID: 'tu1',
            requestId: 'r1',
          } as never);
          out.push({
            type: 'user',
            parent_tool_use_id: null,
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'tu1',
                  is_error: d!.behavior !== 'allow',
                  content: d!.behavior === 'allow' ? 'a.ts' : (d as { message: string }).message,
                },
              ],
            },
          });
        } else if (text.includes('ask me')) {
          out.push({
            type: 'assistant',
            parent_tool_use_id: null,
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'tu2',
                  name: 'AskUserQuestion',
                  input: {
                    questions: [
                      {
                        question: 'Postgres or SQLite?',
                        options: [{ label: 'Postgres' }, { label: 'SQLite' }],
                      },
                    ],
                  },
                },
              ],
            },
          });
          const d = await options.canUseTool!(
            'AskUserQuestion',
            {
              questions: [
                {
                  question: 'Postgres or SQLite?',
                  options: [{ label: 'Postgres' }, { label: 'SQLite' }],
                },
              ],
            },
            { signal: new AbortController().signal, toolUseID: 'tu2', requestId: 'r2' } as never,
          );
          out.push({
            type: 'user',
            parent_tool_use_id: null,
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'tu2',
                  is_error: true,
                  content: (d as { message: string }).message,
                },
              ],
            },
          });
        } else {
          out.push({
            type: 'assistant',
            parent_tool_use_id: null,
            message: { content: [{ type: 'text', text: `echo: ${text}` }] },
          });
        }
        result();
      }
      out.end();
    })();
    const q = Object.assign(out[Symbol.asyncIterator](), {
      [Symbol.asyncIterator]() {
        return q;
      },
      interrupt: async () => {
        interrupted?.();
        return undefined;
      },
      setPermissionMode: async (mode: string) => {
        seen.modes.push(mode);
        return undefined;
      },
      close: () => out.end(),
    });
    return q;
  }) as unknown as typeof realQuery;
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-claude-'));
const ctx = (over: Partial<SessionContext> = {}): SessionContext => ({
  requestPermission: async () => 'allow',
  hands: noHands,
  ...over,
});
const input = (firstMessage: string, over = {}) => ({
  sessionId: 's1',
  cwd: tmp(),
  firstMessage,
  mode: 'build' as const,
  maxTurns: 10,
  budgetUsd: 2,
  ...over,
});

describe('ClaudeAdapter', () => {
  it('passes the adapter conformance checks (simulated Claude Code)', async () => {
    const seen = { modes: [] as string[] };
    const a = new ClaudeAdapter({
      apiKey: 'sk-ant-test',
      configDir: tmp(),
      queryFn: simulatedQuery(seen),
    });
    const report = await runAdapterConformance(() => a, {
      cwd: tmp(),
      permissionPrompt: 'use a tool',
      timeoutMs: 3000,
    });
    expect(report.filter((c) => c.status !== 'pass')).toEqual([]);
  });

  it('configures Claude Code for Everlit: plan mode, budget, isolation and a scrubbed key', async () => {
    const seen: { options?: Options; modes: string[] } = { modes: [] };
    const cwd = tmp();
    fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'Use tabs.');
    const a = new ClaudeAdapter({
      apiKey: 'sk-ant-test',
      configDir: path.join(cwd, 'cfg'),
      queryFn: simulatedQuery(seen),
    });
    const s = a.start(
      input('hi', {
        cwd,
        mode: 'plan',
        resumeAgentSessionId: 'sess-9',
        toolEnv: { PATH: '/x', STRIPE: 'k' },
      }),
      ctx(),
    );
    const ev = new EventCollector(s);
    await ev.waitFor(() => ev.count('turn_end') === 1, 3000, 'turn');
    const o = seen.options!;
    expect(o).toMatchObject({
      permissionMode: 'plan',
      resume: 'sess-9',
      maxTurns: 10,
      maxBudgetUsd: 2,
      settingSources: [],
      includePartialMessages: true,
    });
    expect(o.env).toMatchObject({
      PATH: '/x',
      STRIPE: 'k',
      ANTHROPIC_API_KEY: 'sk-ant-test',
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
      CLAUDE_CONFIG_DIR: path.join(cwd, 'cfg'),
    });
    expect(o.env!.EVERLIT_SECRET_KEY).toBeUndefined();
    expect(JSON.stringify(o.systemPrompt)).toContain('Use tabs.');
    expect(Object.keys(o.mcpServers!)).toEqual(['hands']);
    expect(ev.events[0]).toEqual({ type: 'agent_session', id: 'sess-9' });
    await s.setMode('build');
    expect(seen.modes).toEqual(['default']);
    await s.close();
  });

  it('turns AskUserQuestion into a question for the owner', async () => {
    const seen = { modes: [] as string[] };
    const asked: string[] = [];
    const a = new ClaudeAdapter({ apiKey: 'k', configDir: tmp(), queryFn: simulatedQuery(seen) });
    const s = a.start(
      input('please ask me'),
      ctx({ requestPermission: async (r) => (asked.push(r.toolName), 'allow') }),
    );
    const ev = new EventCollector(s);
    await ev.waitFor(() => ev.count('turn_end') === 1, 3000, 'turn');
    expect(asked).toEqual([]);
    expect(ev.events.find((e) => e.type === 'question')).toEqual({
      type: 'question',
      text: 'Postgres or SQLite?\n- Postgres\n- SQLite',
    });
    expect(ev.events.find((e) => e.type === 'tool_result')).toMatchObject({
      ok: true,
      summary: 'shown to the owner',
    });
    await s.close();
  });

  it('reports a missing API key in probe', async () => {
    expect(await new ClaudeAdapter({ configDir: tmp() }).probe()).toMatchObject({ ok: false });
    expect(await new ClaudeAdapter({ apiKey: 'k', configDir: tmp() }).probe()).toMatchObject({
      ok: true,
    });
  });
});

describe('mapSdkMessage', () => {
  it('maps messages, drops subagent traffic and ends turns on results', () => {
    const st = newMapState();
    expect(
      mapSdkMessage(
        {
          type: 'assistant',
          parent_tool_use_id: 'task1',
          message: { content: [{ type: 'text', text: 'sub' }] },
        },
        st,
      ),
    ).toEqual([]);
    expect(
      mapSdkMessage(
        {
          type: 'assistant',
          parent_tool_use_id: null,
          message: {
            content: [
              { type: 'thinking', thinking: '' },
              { type: 'text', text: 'Hi' },
            ],
          },
        },
        st,
      ),
    ).toEqual([{ type: 'text', text: 'Hi' }]);
    expect(
      mapSdkMessage(
        { type: 'result', subtype: 'error_max_budget_usd', num_turns: 3, total_cost_usd: 2.5 },
        st,
      ),
    ).toEqual([{ type: 'cost', usd: 2.5, turns: 3 }, { type: 'turn_end' }]);
    expect(
      mapSdkMessage(
        {
          type: 'result',
          subtype: 'error_during_execution',
          num_turns: 1,
          total_cost_usd: 0,
          errors: ['boom'],
        },
        st,
      ),
    ).toEqual([
      { type: 'cost', usd: 0, turns: 1 },
      { type: 'error', message: 'boom' },
    ]);
    st.interrupted = true;
    expect(
      mapSdkMessage(
        { type: 'result', subtype: 'error_during_execution', num_turns: 1, total_cost_usd: 0 },
        st,
      ).at(-1),
    ).toEqual({ type: 'turn_end' });
    expect(mapSdkMessage({ type: 'unknown_future_type' }, st)).toEqual([]);
  });

  it('reads CLAUDE.md files', () => {
    const d = tmp();
    expect(repoInstructions(d)).toBe('');
    fs.mkdirSync(path.join(d, '.claude'));
    fs.writeFileSync(path.join(d, '.claude', 'CLAUDE.md'), 'x');
    expect(repoInstructions(d)).toContain('(.claude/CLAUDE.md)');
  });
});

describe('spawnInSandbox (v0.2 session containers)', () => {
  it('starts Claude Code through the sandbox, values in the environment and not on the command line', async () => {
    const seen: { command: string; args: string[]; env: Record<string, string | undefined> }[] = [];
    const sandbox = {
      describe: 'test sandbox',
      wrap(
        command: string,
        args: string[],
        opts: { cwd?: string; env: Record<string, string | undefined> },
      ) {
        seen.push({ command, args, env: opts.env });
        // Stand in for `docker exec`: run the command here.
        return {
          command: process.execPath,
          args: ['-e', 'process.stdout.write(process.env.ANTHROPIC_API_KEY ?? "")'],
          env: { ANTHROPIC_API_KEY: String(opts.env.ANTHROPIC_API_KEY) },
        };
      },
    };
    const child = spawnInSandbox(sandbox, {
      command: process.execPath,
      args: ['cli.js', '--output-format', 'stream-json'],
      cwd: '/work',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
      signal: new AbortController().signal,
    });
    const out = await new Promise<string>((resolve) => {
      let s = '';
      child.stdout.on('data', (d: Buffer) => (s += d.toString()));
      child.on('exit', () => resolve(s));
    });
    // A JavaScript build runs on the container's own Node; the key arrives through the environment.
    expect(seen[0]).toMatchObject({
      command: 'node',
      args: ['cli.js', '--output-format', 'stream-json'],
    });
    expect(out).toBe('sk-ant-test');
  });
});
