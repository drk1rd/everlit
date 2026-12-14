import type { AgentEvent, Sandbox, SessionMode } from '@everlit/core';

export type { AgentEvent } from '@everlit/core';

/**
 * The agent adapter contract. Everlit talks to every agent through this one interface, so any
 * agent can be plugged in: built-in adapters (Claude Agent SDK), any agent that speaks the
 * Agent Client Protocol (Gemini CLI, Codex, OpenCode, Copilot CLI, ...) through the generic ACP
 * adapter, or a custom adapter loaded as a plugin module. See ADR 0003.
 */
export interface AgentAdapter {
  /** Stable id stored on sessions, e.g. "claude", "gemini". */
  id: string;
  /** Shown on the dashboard. */
  displayName: string;
  /** What this agent can do; the runner fills the gaps it leaves (see AgentCapabilities). */
  capabilities: AgentCapabilities;
  start(input: StartInput, ctx: SessionContext): AgentSession;
  /** Is the agent installed and signed in? Shown on the dashboard and by `everlit doctor`. */
  probe?(): Promise<ProbeResult>;
  /** Release anything the adapter holds (host shutdown). */
  dispose?(): Promise<void>;
}

/**
 * Declared by each adapter. Where a capability is missing the runner compensates:
 * - modes 'emulated': plan mode is enforced by denying edit/delete/move tools and telling the
 *   agent it is planning.
 * - interrupt false: Stop closes the agent and the next message resumes (or recaps).
 * - resume false: the runner keeps the process alive instead of parking it, and after a
 *   restart starts a new conversation with a recap of the old one.
 * - permissions 'none': the agent runs tools without asking; Everlit's policy cannot gate
 *   individual calls (the session shows a notice).
 * - cost false: the budget is enforced by turns only.
 * - hands 'none': laptop tools are not available to this agent.
 * - toolEnv 'process': repo env and secrets go to the whole agent process, not only its tools.
 */
export interface AgentCapabilities {
  modes: 'native' | 'emulated';
  interrupt: boolean;
  resume: boolean;
  permissions: 'per_tool' | 'none';
  cost: boolean;
  hands: 'mcp' | 'none';
  toolEnv: 'tools_only' | 'process' | 'none';
  /** Emits text_delta events while writing. */
  streaming: boolean;
}

export interface ProbeResult {
  ok: boolean;
  version?: string;
  message?: string;
}

export interface AgentSession {
  /**
   * Ends when the session ends (done, error, or close()). `cost` events carry cumulative cost
   * and turns since this start() call; the runner adds them to the session's earlier totals.
   */
  events: AsyncIterable<AgentEvent>;
  /** A user message; queued if the agent is busy. */
  send(text: string): Promise<void>;
  /** Stop the current step, keep the session. Only called when capabilities.interrupt. */
  interrupt(): Promise<void>;
  /** Only meaningful when capabilities.modes is 'native'; otherwise a no-op is fine. */
  setMode(mode: SessionMode): Promise<void>;
  close(): Promise<void>;
}

export interface StartInput {
  sessionId: string;
  cwd: string;
  /** prompt + repo memory + Everlit rules (or a resume note or recap). */
  firstMessage: string;
  /** Only passed when capabilities.resume. */
  resumeAgentSessionId?: string;
  mode: SessionMode;
  /** Turns left for this session (the runner also enforces it). */
  maxTurns: number;
  /** Budget left for this session in USD (the runner also enforces it). */
  budgetUsd: number;
  /**
   * Extra environment for the agent's tool commands (repo env values, secrets, ports).
   * Never placed in prompts or events.
   */
  toolEnv?: Record<string, string>;
  /**
   * Set when the session is isolated: start the agent process through it, so the agent and
   * every command it runs live inside the session's container. Adapters that cannot use it run
   * on the host, and the runner says so.
   */
  sandbox?: Sandbox;
}

/** Coarse tool categories (the Agent Client Protocol's ToolKind), used for plan-mode emulation. */
export type ToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'switch_mode'
  | 'other';

export interface ToolRequest {
  toolName: string;
  input: unknown;
  toolUseId?: string;
  /** Set by adapters that know it; the runner infers it from well-known names otherwise. */
  kind?: ToolKind;
}

export type PermissionDecision = 'allow' | 'deny' | 'park';

export interface SessionContext {
  /**
   * Resolves when a decision exists. The runner may hold this promise open for a long time
   * (an approval waiting for the owner); adapters must not time it out themselves.
   */
  requestPermission(req: ToolRequest): Promise<PermissionDecision>;
  /** Laptop tools. In-process adapters call it directly; others mount `handsMcp`. */
  hands: HandsToolset;
  /**
   * A stdio MCP server exposing the hands tools, for adapters whose agent runs out of process.
   * Undefined when no laptop bridge is configured.
   */
  handsMcp?: StdioMcpServer;
}

/** How to launch a stdio MCP server (the shape ACP and most agents accept). */
export interface StdioMcpServer {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Hands (laptop tools exposed to the agent)
// ---------------------------------------------------------------------------

export type HandsToolName = 'laptop_status' | 'laptop_run' | 'laptop_read_file';

export interface HandsResult {
  ok: boolean;
  /** Set when the call never ran on the laptop. */
  status?: 'refused' | 'offline' | 'timeout';
  reason?: string;
  exit_code?: number | null;
  stdout_tail?: string;
  stderr_tail?: string;
  output_ref?: string | null;
  /** laptop_read_file content; laptop_status details. */
  content?: string;
  data?: unknown;
}

export interface HandsToolset {
  /** Calls a laptop tool. May wait a long time if the laptop is asleep (decision D3). */
  call(tool: HandsToolName, args: Record<string, unknown>): Promise<HandsResult>;
}

/** A toolset for sessions with no laptop: every call says so immediately. */
export const noHands: HandsToolset = {
  async call() {
    return { ok: false, status: 'offline', reason: 'no laptop is paired with this host' };
  },
};

/** Infer a tool's kind from well-known tool names (Claude Code, Codex, Gemini CLI, ...). */
export function inferToolKind(toolName: string): ToolKind {
  const n = toolName.replace(/^mcp__.+?__/, '').toLowerCase();
  if (
    [
      'read',
      'view',
      'cat',
      'read_file',
      'laptop_read_file',
      'notebookread',
      'ls',
      'list_directory',
    ].includes(n)
  )
    return 'read';
  if (['glob', 'grep', 'search', 'find', 'search_file_content', 'websearch'].includes(n))
    return 'search';
  if (
    [
      'edit',
      'multiedit',
      'write',
      'notebookedit',
      'write_file',
      'replace',
      'apply_patch',
      'create_file',
      'str_replace',
    ].includes(n)
  )
    return 'edit';
  if (['delete', 'rm', 'delete_file'].includes(n)) return 'delete';
  if (['move', 'mv', 'rename'].includes(n)) return 'move';
  if (['bash', 'shell', 'run_shell_command', 'exec', 'execute', 'laptop_run'].includes(n))
    return 'execute';
  if (['webfetch', 'fetch', 'web_fetch'].includes(n)) return 'fetch';
  if (['think', 'todowrite', 'todoread', 'task'].includes(n)) return 'think';
  if (['exitplanmode', 'enterplanmode'].includes(n)) return 'switch_mode';
  return 'other';
}
