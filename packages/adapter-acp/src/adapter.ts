import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EVERLIT_VERSION, type AgentEvent, type Sandbox, type SessionMode } from '@everlit/core';
import {
  AsyncQueue,
  type AdapterLogger,
  type AgentAdapter,
  type AgentCapabilities,
  type AgentSession,
  type ProbeResult,
  type SessionContext,
  type StartInput,
  type ToolKind,
} from '@everlit/agent';
import {
  ACP_PROTOCOL_VERSION,
  initializeResultSchema,
  loadSessionResultSchema,
  messageChunkSchema,
  newSessionResultSchema,
  promptResultSchema,
  requestPermissionSchema,
  sessionUpdateSchema,
  toolCallFieldsSchema,
  usageUpdateSchema,
  type InitializeResult,
  type ToolCallFields,
} from './acp-schema.js';
import { JsonRpcConnection, RpcError } from './jsonrpc.js';

export interface AcpAdapterOptions {
  id: string;
  displayName?: string;
  /** Program and arguments that start the agent in ACP mode, e.g. gemini ["--acp"]. */
  command: string;
  args?: string[];
  /** Extra environment for the agent process. `${NAME}` is replaced from the host environment. */
  env?: Record<string, string>;
  /** The agent's mode ids for plan and build. Without them plan mode is emulated by Everlit. */
  modes?: { plan: string; build: string };
  /** An authMethods id to use if the agent says authentication is required. */
  authMethod?: string;
  startupTimeoutMs?: number;
  logger?: AdapterLogger;
  /** The environment the agent inherits (default: process.env minus Everlit's own secrets). */
  baseEnv?: Record<string, string | undefined>;
}

/** Host variables never passed to an agent process. */
const HOST_ONLY_ENV = ['EVERLIT_SECRET_KEY', 'TELEGRAM_BOT_TOKEN', 'EVERLIT_HANDS_TOKEN'];

const quietLogger: AdapterLogger = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * Runs any agent that speaks the Agent Client Protocol over stdio: one agent process per
 * Everlit session, one ACP session inside it. Permission requests go to the host's approvals;
 * laptop tools are mounted as a stdio MCP server; usage_update becomes cost events.
 */
export class AcpAdapter implements AgentAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: AgentCapabilities;
  private log: AdapterLogger;

  constructor(readonly options: AcpAdapterOptions) {
    this.id = options.id;
    this.displayName = options.displayName ?? options.id;
    this.log = options.logger ?? quietLogger;
    this.capabilities = {
      modes: options.modes ? 'native' : 'emulated',
      interrupt: true,
      // Learned from the agent by probe(); assume not until we know.
      resume: false,
      permissions: 'per_tool',
      cost: true,
      hands: 'mcp',
      toolEnv: 'process',
      streaming: true,
    };
  }

  /** Start the agent once, read its capabilities, and stop it. */
  async probe(): Promise<ProbeResult> {
    const proc = new AcpProcess(this.options, process.cwd(), {}, this.log);
    try {
      const init = await proc.initialize();
      this.capabilities.resume = supportsResume(init);
      const v = init.agentInfo?.version;
      return {
        ok: true,
        ...(v ? { version: v } : {}),
        message: `${init.agentInfo?.name ?? this.options.command} speaks ACP v${init.protocolVersion}`,
      };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    } finally {
      proc.kill();
    }
  }

  start(input: StartInput, ctx: SessionContext): AgentSession {
    return new AcpSession(this, input, ctx, this.log);
  }
}

function supportsResume(init: InitializeResult): boolean {
  const caps = init.agentCapabilities;
  return !!(caps?.loadSession || caps?.sessionCapabilities?.resume != null);
}

/** The agent process and its JSON-RPC connection. */
class AcpProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly rpc: JsonRpcConnection;
  private stderrTail = '';
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(
    private opts: AcpAdapterOptions,
    cwd: string,
    toolEnv: Record<string, string>,
    private log: AdapterLogger,
    sandbox?: Sandbox,
  ) {
    const base = { ...(opts.baseEnv ?? process.env) };
    for (const k of HOST_ONLY_ENV) delete base[k];
    const expanded: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.env ?? {})) {
      expanded[k] = v.replace(
        /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
        (_, name: string) => base[name] ?? '',
      );
    }
    const env = { ...base, ...expanded, ...toolEnv };
    // An isolated session runs the agent inside its container; the agent must be installed in
    // the container's image.
    const run = sandbox
      ? sandbox.wrap(opts.command, opts.args ?? [], { cwd, env })
      : { command: opts.command, args: opts.args ?? [], env };
    this.child = spawn(run.command, run.args, {
      ...(sandbox ? {} : { cwd }),
      env: run.env as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.exited = new Promise((resolve) => {
      this.child.on('exit', (code, signal) => resolve({ code, signal }));
      this.child.on('error', (err) => {
        this.stderrTail += `\n${err.message}`;
        resolve({ code: -1, signal: null });
      });
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (d: string) => {
      this.stderrTail = (this.stderrTail + d).slice(-4000);
      this.log.debug({ agent: opts.id, stderr: d.slice(0, 1000) }, 'agent stderr');
    });
    this.rpc = new JsonRpcConnection(this.child.stdout, this.child.stdin, (msg) =>
      this.log.warn({ agent: opts.id }, `ACP protocol error: ${msg}`),
    );
    void this.exited.then(() => this.rpc.close(new Error(this.exitMessage())));
  }

  exitMessage(): string {
    const tail = this.stderrTail.trim().split('\n').slice(-5).join('\n');
    return `the agent process exited${tail ? `: ${tail}` : ''}`;
  }

  async initialize(): Promise<InitializeResult> {
    const raw = await this.rpc.request(
      'initialize',
      {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: 'everlit', title: 'Everlit', version: EVERLIT_VERSION },
      },
      this.opts.startupTimeoutMs ?? 60_000,
    );
    const init = initializeResultSchema.parse(raw);
    if (init.protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new Error(
        `the agent speaks ACP v${init.protocolVersion}; Everlit supports v${ACP_PROTOCOL_VERSION}`,
      );
    }
    return init;
  }

  kill(): void {
    this.rpc.close();
    if (this.child.exitCode !== null || this.child.killed) return;
    this.child.kill('SIGTERM');
    const t = setTimeout(() => {
      if (this.child.exitCode === null) this.child.kill('SIGKILL');
    }, 2000);
    t.unref();
  }
}

const ACP_KINDS: readonly ToolKind[] = [
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other',
];

class AcpSession implements AgentSession {
  readonly events = new AsyncQueue<AgentEvent>();
  private proc: AcpProcess;
  private sessionId: string | undefined;
  private inbox: string[] = [];
  private busy = false;
  private closed = false;
  private replaying = false;
  private ready: Promise<void>;
  private text = '';
  private tools = new Map<string, ToolCallFields & { reported?: boolean; ended?: boolean }>();
  private permissionWaiters = new Set<(v: { outcome: string; optionId?: string }) => void>();
  private costUsd = 0;
  private turns = 0;
  private modeIds: Set<string> | undefined;

  constructor(
    private adapter: AcpAdapter,
    private input: StartInput,
    private ctx: SessionContext,
    private log: AdapterLogger,
  ) {
    this.proc = new AcpProcess(adapter.options, input.cwd, input.toolEnv ?? {}, log, input.sandbox);
    this.wire();
    this.inbox.push(input.firstMessage);
    this.ready = this.open();
    void this.ready.then(
      () => this.pump(),
      (err: Error) => this.fail(`could not start ${adapter.displayName}: ${err.message}`),
    );
    void this.proc.exited.then(() => {
      if (!this.closed) this.fail(this.proc.exitMessage());
    });
  }

  // -- setup ----------------------------------------------------------------

  private async open(): Promise<void> {
    const init = await this.proc.initialize();
    this.adapter.capabilities.resume = supportsResume(init);
    const mcpServers = this.ctx.handsMcp
      ? [
          {
            name: this.ctx.handsMcp.name,
            // Inside a container the bridge runs on the container's Node; its script is mounted
            // at the same path.
            command:
              this.input.sandbox && this.ctx.handsMcp.command === process.execPath
                ? 'node'
                : this.ctx.handsMcp.command,
            args: this.ctx.handsMcp.args,
            env: Object.entries(this.ctx.handsMcp.env).map(([name, value]) => ({ name, value })),
          },
        ]
      : [];
    const base = { cwd: this.input.cwd, mcpServers };
    const resumeId = this.input.resumeAgentSessionId;
    const caps = init.agentCapabilities;

    const withAuth = async <T>(fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (err) {
        if (err instanceof RpcError && err.code === -32000 && this.adapter.options.authMethod) {
          await this.proc.rpc.request(
            'authenticate',
            { methodId: this.adapter.options.authMethod },
            120_000,
          );
          return fn();
        }
        if (err instanceof RpcError && err.code === -32000) {
          throw new Error(
            `${this.adapter.displayName} needs you to sign in on the host first (${err.message})`,
            { cause: err },
          );
        }
        throw err;
      }
    };

    let modes: { currentModeId: string; availableModes: { id: string }[] } | null | undefined;
    if (resumeId && caps?.sessionCapabilities?.resume != null) {
      const r = await withAuth(() =>
        this.proc.rpc.request('session/resume', { ...base, sessionId: resumeId }),
      );
      modes = loadSessionResultSchema.parse(r)?.modes;
      this.sessionId = resumeId;
    } else if (resumeId && caps?.loadSession) {
      // session/load replays history as session/update before answering; we already have it.
      this.replaying = true;
      try {
        const r = await withAuth(() =>
          this.proc.rpc.request('session/load', { ...base, sessionId: resumeId }),
        );
        modes = loadSessionResultSchema.parse(r)?.modes;
      } finally {
        this.replaying = false;
      }
      this.sessionId = resumeId;
    } else {
      const r = newSessionResultSchema.parse(
        await withAuth(() => this.proc.rpc.request('session/new', base)),
      );
      this.sessionId = r.sessionId;
      modes = r.modes;
    }
    this.modeIds = modes ? new Set(modes.availableModes.map((m) => m.id)) : undefined;
    this.emit({ type: 'agent_session', id: this.sessionId });
    await this.applyMode(this.input.mode, modes?.currentModeId);
  }

  private async applyMode(mode: SessionMode, current?: string): Promise<void> {
    const map = this.adapter.options.modes;
    if (!map || !this.sessionId) return;
    const target = map[mode];
    if (target === current) return;
    if (this.modeIds && !this.modeIds.has(target)) {
      this.log.warn({ agent: this.adapter.id, mode: target }, 'agent does not offer this mode');
      return;
    }
    await this.proc.rpc.request('session/set_mode', { sessionId: this.sessionId, modeId: target });
  }

  private wire(): void {
    const rpc = this.proc.rpc;
    rpc.onNotification('session/update', (params) => this.onUpdate(params));
    rpc.onRequest('session/request_permission', (params) => this.onPermission(params));
  }

  // -- turns ----------------------------------------------------------------

  async send(text: string): Promise<void> {
    if (this.closed) throw new Error('session closed');
    this.inbox.push(text);
    void this.ready.then(
      () => this.pump(),
      () => undefined,
    );
  }

  private async pump(): Promise<void> {
    if (this.busy || this.closed) return;
    this.busy = true;
    try {
      while (this.inbox.length && !this.closed) {
        const text = this.inbox.shift()!;
        let stopReason = 'end_turn';
        try {
          const r = await this.proc.rpc.request('session/prompt', {
            sessionId: this.sessionId,
            prompt: [{ type: 'text', text }],
          });
          stopReason = promptResultSchema.parse(r).stopReason;
        } catch (err) {
          if (this.closed) return;
          this.fail(`${this.adapter.displayName}: ${(err as Error).message}`);
          return;
        }
        this.flushText();
        this.endOpenTools(stopReason === 'cancelled');
        if (stopReason === 'refusal')
          this.emit({ type: 'text', text: '(The agent refused to continue.)' });
        if (stopReason === 'max_tokens')
          this.emit({ type: 'text', text: '(The agent hit its output limit.)' });
        this.turns++;
        this.emit({ type: 'cost', usd: this.costUsd, turns: this.turns });
        this.emit({ type: 'turn_end' });
      }
    } finally {
      this.busy = false;
    }
  }

  async interrupt(): Promise<void> {
    if (!this.sessionId || this.closed) return;
    for (const w of this.permissionWaiters) w({ outcome: 'cancelled' });
    this.permissionWaiters.clear();
    this.proc.rpc.notify('session/cancel', { sessionId: this.sessionId });
  }

  async setMode(mode: SessionMode): Promise<void> {
    await this.ready.catch(() => undefined);
    if (!this.closed) await this.applyMode(mode);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const w of this.permissionWaiters) w({ outcome: 'cancelled' });
    this.permissionWaiters.clear();
    this.flushText();
    this.proc.kill();
    this.events.end();
  }

  private fail(message: string): void {
    if (this.closed) return;
    this.flushText();
    this.emit({ type: 'error', message });
    void this.close();
  }

  // -- agent → client ---------------------------------------------------------

  private onUpdate(params: unknown): void {
    if (this.replaying || this.closed) return;
    const parsed = sessionUpdateSchema.safeParse(params);
    if (!parsed.success || parsed.data.sessionId !== this.sessionId) return;
    const u = parsed.data.update;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        const c = messageChunkSchema.safeParse(u);
        if (c.success && c.data.content.type === 'text' && c.data.content.text) {
          this.text += c.data.content.text;
          this.emit({ type: 'text_delta', text: c.data.content.text });
        }
        return;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const t = toolCallFieldsSchema.safeParse(u);
        if (!t.success) return;
        this.flushText();
        const prev = this.tools.get(t.data.toolCallId);
        const merged = { ...prev, ...stripNullish(t.data) } as ToolCallFields & {
          reported?: boolean;
          ended?: boolean;
        };
        this.tools.set(t.data.toolCallId, merged);
        this.reportTool(merged);
        return;
      }
      case 'usage_update': {
        const usage = usageUpdateSchema.safeParse(u);
        if (usage.success && usage.data.cost && usage.data.cost.currency.toUpperCase() === 'USD') {
          this.costUsd = usage.data.cost.amount;
          this.emit({ type: 'cost', usd: this.costUsd, turns: this.turns });
        }
        return;
      }
      default:
        // plan, mode and command updates, thoughts, notices: not part of the Everlit stream.
        return;
    }
  }

  private reportTool(t: ToolCallFields & { reported?: boolean; ended?: boolean }): void {
    if (!t.reported) {
      t.reported = true;
      this.emit({
        type: 'tool_call',
        id: t.toolCallId,
        name: t.name ?? t.title ?? 'tool',
        input: t.rawInput ?? (t.title ? { title: t.title } : {}),
      });
    }
    if (!t.ended && (t.status === 'completed' || t.status === 'failed')) {
      t.ended = true;
      this.emit({
        type: 'tool_result',
        id: t.toolCallId,
        ok: t.status === 'completed',
        summary: summarize(t),
      });
    }
  }

  /** Tool calls still open when a turn ends are closed out (failed if the turn was cancelled). */
  private endOpenTools(cancelled: boolean): void {
    for (const t of this.tools.values()) {
      if (t.reported && !t.ended) {
        t.ended = true;
        this.emit({
          type: 'tool_result',
          id: t.toolCallId,
          ok: !cancelled,
          summary: cancelled ? 'cancelled' : summarize(t),
        });
      }
    }
    this.tools.clear();
  }

  private async onPermission(params: unknown): Promise<unknown> {
    const req = requestPermissionSchema.parse(params);
    this.flushText();
    const known = this.tools.get(req.toolCall.toolCallId);
    const call = { ...known, ...stripNullish(req.toolCall) } as ToolCallFields & {
      reported?: boolean;
    };
    this.tools.set(call.toolCallId, call);
    this.reportTool(call);
    const kind = ACP_KINDS.includes(call.kind as ToolKind) ? (call.kind as ToolKind) : undefined;

    let waiter: ((v: { outcome: string; optionId?: string }) => void) | undefined;
    const cancelled = new Promise<{ outcome: string; optionId?: string }>((resolve) => {
      waiter = resolve;
      this.permissionWaiters.add(resolve);
    });
    const decided = this.ctx
      .requestPermission({
        toolName: call.name ?? call.title ?? 'tool',
        input: call.rawInput ?? { title: call.title },
        toolUseId: call.toolCallId,
        ...(kind ? { kind } : {}),
      })
      .then((d) => {
        const prefer =
          d === 'allow' ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
        const opt = prefer.map((k) => req.options.find((o) => o.kind === k)).find(Boolean);
        return opt ? { outcome: 'selected', optionId: opt.optionId } : { outcome: 'cancelled' };
      });
    const outcome = await Promise.race([decided, cancelled]);
    if (waiter) this.permissionWaiters.delete(waiter);
    return { outcome };
  }

  private flushText(): void {
    if (!this.text) return;
    const text = this.text;
    this.text = '';
    this.emit({ type: 'text', text });
  }

  private emit(e: AgentEvent): void {
    if (!this.closed || e.type === 'text' || e.type === 'error') this.events.push(e);
  }
}

function stripNullish<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(o).filter(([, v]) => v !== null && v !== undefined),
  ) as Partial<T>;
}

function summarize(t: ToolCallFields): string {
  for (const c of t.content ?? []) {
    if (c.type === 'content' && c.content?.text) return c.content.text.slice(0, 300);
    if (c.type === 'diff' && c.path) return `edited ${c.path}`;
  }
  if (typeof t.rawOutput === 'string') return t.rawOutput.slice(0, 300);
  return t.title ?? t.status ?? 'done';
}
