import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  createSdkMcpServer,
  query,
  tool,
  type CanUseTool,
  type EffortLevel,
  type Options,
  type PermissionResult,
  type Query,
  type SDKUserMessage,
  type SpawnedProcess,
  type SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { EVERLIT_VERSION, type AgentEvent, type Sandbox, type SessionMode } from '@everlit/core';
import {
  AsyncQueue,
  formatHandsResult,
  type AdapterLogger,
  type AgentAdapter,
  type AgentCapabilities,
  type AgentSession,
  type HandsToolset,
  type ProbeResult,
  type SessionContext,
  type StartInput,
} from '@everlit/agent';
import { formatAskUserQuestion, mapSdkMessage, newMapState, type MapState } from './messages.js';

export interface ClaudeAdapterOptions {
  /** The Anthropic API key. Handed only to the Claude Code process, never to its tools. */
  apiKey?: string;
  /** Model id; default claude-opus-5-5. */
  model?: string;
  /** Effort level; default high. */
  effort?: EffortLevel;
  /**
   * Claude Code's own state (conversations for resume), kept apart from the host user's
   * ~/.claude so no personal settings or sign-ins leak into sessions.
   */
  configDir: string;
  /** Use a specific Claude Code executable instead of the one bundled with the SDK. */
  executablePath?: string;
  logger?: AdapterLogger;
  /** Overrides query() (tests). */
  queryFn?: typeof query;
}

const quietLogger: AdapterLogger = { debug() {}, info() {}, warn() {}, error() {} };

export const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5';

/** Repo instruction files Claude Code would load from project settings. */
const INSTRUCTION_FILES = ['CLAUDE.md', '.claude/CLAUDE.md'];

/**
 * The built-in Claude agent, on the Claude Agent SDK in streaming input mode. Plan and build map
 * to Claude Code's permission modes; every permission prompt goes to the runner (and so to
 * Everlit's policy and approvals); laptop tools are an in-process MCP server; the API key is
 * scrubbed from the environment of every command the agent runs.
 */
export class ClaudeAdapter implements AgentAdapter {
  readonly id = 'claude';
  readonly displayName = 'Claude';
  readonly capabilities: AgentCapabilities = {
    modes: 'native',
    interrupt: true,
    resume: true,
    permissions: 'per_tool',
    cost: true,
    hands: 'mcp',
    toolEnv: 'tools_only',
    streaming: true,
  };
  private log: AdapterLogger;

  constructor(readonly options: ClaudeAdapterOptions) {
    this.log = options.logger ?? quietLogger;
  }

  async probe(): Promise<ProbeResult> {
    if (!this.options.apiKey) {
      return { ok: false, message: 'ANTHROPIC_API_KEY is not set in /etc/everlit/everlit.env' };
    }
    if (this.options.executablePath && !fs.existsSync(this.options.executablePath)) {
      return { ok: false, message: `Claude Code not found at ${this.options.executablePath}` };
    }
    return {
      ok: true,
      message: `Claude (${this.options.model ?? DEFAULT_CLAUDE_MODEL}) via the Agent SDK`,
    };
  }

  start(input: StartInput, ctx: SessionContext): AgentSession {
    return new ClaudeSession(this.options, input, ctx, this.log);
  }
}

/** Laptop tools as an in-process MCP server named "hands" (tools appear as mcp__hands__*). */
export function handsMcpServer(hands: HandsToolset) {
  const text = async (r: Awaited<ReturnType<HandsToolset['call']>>) => ({
    content: [{ type: 'text' as const, text: formatHandsResult(r) }],
    isError: !r.ok,
  });
  return createSdkMcpServer({
    name: 'hands',
    version: EVERLIT_VERSION,
    tools: [
      tool(
        'laptop_status',
        "Check whether the owner's laptop is awake and which commands and folders it allows.",
        {},
        async () => text(await hands.call('laptop_status', {})),
      ),
      tool(
        'laptop_run',
        "Run an allowlisted command on the owner's laptop, for things only the laptop has (a local database, a simulator, hardware). If the laptop is asleep the call waits until it wakes.",
        {
          command: z.string().describe('The exact command, e.g. "npm test".'),
          cwd: z.string().optional().describe('An allowlisted folder on the laptop.'),
          timeout_seconds: z.number().optional(),
        },
        async (args) => text(await hands.call('laptop_run', args)),
      ),
      tool(
        'laptop_read_file',
        "Read a text file from an allowlisted folder on the owner's laptop.",
        { path: z.string() },
        async (args) => text(await hands.call('laptop_read_file', args)),
      ),
    ],
  });
}

class ClaudeSession implements AgentSession {
  readonly events = new AsyncQueue<AgentEvent>();
  private input = new AsyncQueue<SDKUserMessage>();
  private q: Query;
  private abort = new AbortController();
  private closed = false;
  private state: MapState = newMapState();

  constructor(
    opts: ClaudeAdapterOptions,
    private start: StartInput,
    private ctx: SessionContext,
    private log: AdapterLogger,
  ) {
    fs.mkdirSync(opts.configDir, { recursive: true });
    this.push(start.firstMessage);
    const options: Options = {
      cwd: start.cwd,
      abortController: this.abort,
      model: opts.model ?? DEFAULT_CLAUDE_MODEL,
      effort: opts.effort ?? 'high',
      permissionMode: start.mode === 'plan' ? 'plan' : 'default',
      canUseTool: this.canUseTool,
      mcpServers: { hands: handsMcpServer(ctx.hands) },
      includePartialMessages: true,
      maxTurns: start.maxTurns,
      ...(start.budgetUsd > 0 ? { maxBudgetUsd: start.budgetUsd } : {}),
      ...(start.resumeAgentSessionId ? { resume: start.resumeAgentSessionId } : {}),
      // No filesystem settings: a repo's .claude/settings.json must not loosen Everlit's
      // policy. The repo's CLAUDE.md is still given to the agent through the system prompt.
      settingSources: [],
      systemPrompt: { type: 'preset', preset: 'claude_code', append: repoInstructions(start.cwd) },
      env: this.processEnv(opts),
      ...(opts.executablePath ? { pathToClaudeCodeExecutable: opts.executablePath } : {}),
      // An isolated session runs Claude Code itself inside the session's container, so every
      // command it runs stays there too.
      ...(start.sandbox
        ? { spawnClaudeCodeProcess: (o: SpawnOptions) => spawnInSandbox(start.sandbox!, o) }
        : {}),
      stderr: (data) =>
        log.debug({ sessionId: start.sessionId, stderr: data.slice(0, 2000) }, 'claude stderr'),
    };
    this.q = (opts.queryFn ?? query)({ prompt: this.input, options });
    void this.pump();
  }

  /**
   * The Claude Code process gets the tool environment (repo env, secrets, ports, runtimes)
   * plus the API key, with CLAUDE_CODE_SUBPROCESS_ENV_SCRUB so that the key and other provider
   * credentials are removed from the environment of every command the agent runs.
   */
  private processEnv(opts: ClaudeAdapterOptions): Record<string, string> {
    const base = this.start.toolEnv ?? {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? '/',
    };
    const env: Record<string, string> = {
      ...base,
      CLAUDE_CONFIG_DIR: opts.configDir,
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
      CLAUDE_AGENT_SDK_CLIENT_APP: `everlit/${EVERLIT_VERSION}`,
      DISABLE_AUTOUPDATER: '1',
    };
    if (opts.apiKey) env.ANTHROPIC_API_KEY = opts.apiKey;
    return env;
  }

  private push(text: string): void {
    this.input.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
    } as SDKUserMessage);
  }

  private canUseTool: CanUseTool = async (
    toolName,
    toolInput,
    options,
  ): Promise<PermissionResult> => {
    // Plan presentations and structured questions go to the owner as a question; the turn ends
    // and the owner answers in any client (or types /go to build).
    if (toolName === 'ExitPlanMode') {
      const plan = typeof toolInput.plan === 'string' ? toolInput.plan : '';
      this.state.handled.add(options.toolUseID);
      if (plan) this.emit({ type: 'text', text: plan });
      this.emit({
        type: 'question',
        text: 'The plan is ready. Reply to change it, or switch to build mode (/go) to start.',
      });
      return {
        behavior: 'deny',
        message:
          'Your plan was shown to the owner. Stop here and wait: the owner will reply or switch you to build mode.',
      };
    }
    if (toolName === 'AskUserQuestion') {
      this.state.handled.add(options.toolUseID);
      this.emit({ type: 'question', text: formatAskUserQuestion(toolInput) });
      return {
        behavior: 'deny',
        message:
          'Your question was shown to the owner. End your turn now and wait for their reply.',
      };
    }
    const decision = await this.ctx.requestPermission({
      toolName,
      input: toolInput,
      toolUseId: options.toolUseID,
    });
    if (decision === 'allow') return { behavior: 'allow', updatedInput: toolInput };
    return {
      behavior: 'deny',
      message:
        decision === 'park'
          ? 'This needs the owner, who is away. Continue with other work if you can.'
          : 'The owner or the repo policy did not allow this. Do not retry it; find another way or ask.',
    };
  };

  private async pump(): Promise<void> {
    try {
      for await (const msg of this.q) {
        for (const e of mapSdkMessage(msg, this.state)) this.emit(e);
      }
    } catch (err) {
      if (!this.closed)
        this.emit({ type: 'error', message: `Claude stopped: ${(err as Error).message}` });
    } finally {
      this.closed = true;
      this.input.end();
      this.events.end();
    }
  }

  private emit(e: AgentEvent): void {
    if (!this.closed) this.events.push(e);
  }

  async send(text: string): Promise<void> {
    if (this.closed) throw new Error('session closed');
    this.push(text);
  }

  async interrupt(): Promise<void> {
    if (this.closed) return;
    this.state.interrupted = true;
    await this.q.interrupt();
  }

  async setMode(mode: SessionMode): Promise<void> {
    if (this.closed) return;
    await this.q.setPermissionMode(mode === 'plan' ? 'plan' : 'default');
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.input.end();
    try {
      this.q.close();
    } catch {
      this.abort.abort();
    }
    this.events.end();
  }
}

/** The repo's CLAUDE.md files, which project settings would normally load. */
export function repoInstructions(cwd: string): string {
  const parts: string[] = [];
  for (const f of INSTRUCTION_FILES) {
    try {
      const text = fs.readFileSync(path.join(cwd, f), 'utf8').trim();
      if (text) parts.push(`# Repository instructions (${f})\n\n${text.slice(0, 40_000)}`);
    } catch {
      // not present
    }
  }
  return parts.join('\n\n');
}

/** Start Claude Code inside a session's container. Paths are the host's real paths, mounted as is. */
export function spawnInSandbox(sandbox: Sandbox, o: SpawnOptions): SpawnedProcess {
  const real = (p: string) => (path.isAbsolute(p) && fs.existsSync(p) ? fs.realpathSync(p) : p);
  // A JavaScript build of Claude Code runs on the container's own Node.
  const command = o.command === process.execPath ? 'node' : real(o.command);
  const w = sandbox.wrap(command, o.args.map(real), { cwd: o.cwd, env: o.env });
  return spawn(w.command, w.args, {
    env: w.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(o.signal ? { signal: o.signal } : {}),
  });
}

/**
 * The directory holding this machine's Claude Code binary (the SDK's platform package), so the
 * host can mount it into session containers. Undefined when it cannot be found.
 */
export function claudeCodeRuntimeDirs(): string[] {
  try {
    const sdk = createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk');
    const req = createRequire(sdk);
    const dirs = [path.dirname(fs.realpathSync(sdk))];
    for (const name of [
      `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`,
      `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}-musl`,
    ]) {
      try {
        dirs.push(path.dirname(fs.realpathSync(req.resolve(`${name}/package.json`))));
      } catch {
        // Not installed for this platform.
      }
    }
    return dirs;
  } catch {
    return [];
  }
}
