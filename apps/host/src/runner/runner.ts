import {
  ConflictError,
  defaultPolicy,
  EverlitError,
  evaluatePolicy,
  parseYamlText,
  policySchema,
  type Policy,
  isTerminal,
  NotFoundError,
  Redactor,
  type AgentEvent,
  type PolicyDecision,
  type Sandbox,
  type SessionEventBody,
  type SessionMode,
  type SessionState,
  type WaitReason,
} from '@everlit/core';
import {
  inferToolKind,
  noHands,
  serveHandsSocket,
  type AgentAdapter,
  type AgentCapabilities,
  type AgentSession,
  type HandsSocket,
  type StdioMcpServer,
  type HandsResult,
  type HandsToolName,
  type HandsToolset,
  type PermissionDecision,
  type ToolRequest,
} from '@everlit/agent';
import type { Repo, Session, Store } from '@everlit/store';
import type { Bus } from '../bus.js';
import type { Logger } from '../logger.js';
import type { CarryIn, Worktrees } from './worktrees.js';

/** Forwards hands calls to a laptop (P9). May hold a call open while the laptop sleeps. */
export interface HandsBridge {
  call(
    sessionId: string,
    tool: HandsToolName,
    args: Record<string, unknown>,
    hooks: { onWaiting(): void; onResumed(): void },
  ): Promise<HandsResult>;
  cancelSession(sessionId: string): void;
}

export interface PreparedSession {
  /** Environment for the agent's tool commands only. */
  toolEnv?: Record<string, string>;
  /** Values to scrub from every event of this session. */
  secrets?: Record<string, string>;
  /** Shown to the agent and on the session page (e.g. environment not ready). */
  warnings?: string[];
  /** Set when the session runs in its own container: the agent is started through it. */
  sandbox?: Sandbox;
  /** A mounted directory for the laptop-tools socket, when the session is sandboxed. */
  runDir?: string;
}

/** Extension points filled in by later phases (environment, Claude rules, GitHub). */
export interface RunnerHooks {
  /** After the worktree exists, before the agent starts: setup, ports, env. */
  prepare?(session: Session, repo: Repo, worktree: string): Promise<PreparedSession>;
  /** The first message for a new conversation. Default: the prompt plus any warnings. */
  firstMessage?(session: Session, repo: Repo, warnings: string[]): string;
  /** The agent finished a piece of work: commit, summarize, push, open or update the PR. */
  finish?(session: Session, repo: Repo, result: string): Promise<{ summary?: string } | void>;
  /** A session ended for good (cancelled, merged, closed): release anything else it held. */
  ended?(session: Session, repo: Repo): Promise<void>;
  /** Policy decision for a tool call. Default: the repo's policy (or the built-in default). */
  policy?(session: Session, repo: Repo, req: ToolRequest): PolicyDecision;
}

/** Anything that can look an adapter up by id (an AgentRegistry, or a plain record in tests). */
export type AdapterLookup =
  { get(id: string): AgentAdapter | undefined } | Record<string, AgentAdapter>;

/** How to launch the hands MCP shim for out-of-process agents (the host's own binary). */
export interface HandsMcpLauncher {
  command: string;
  args: string[];
}

export interface RunnerDeps {
  store: Store;
  bus: Bus;
  adapters: AdapterLookup;
  /** Needed to give laptop tools to agents that run out of process (capabilities.hands 'mcp'). */
  handsMcp?: HandsMcpLauncher;
  worktrees: Worktrees;
  logger: Logger;
  hands?: HandsBridge;
  hooks?: RunnerHooks;
  /** Override the approval/idle timeout (tests). Default: settings.runner.approval_timeout_minutes. */
  timeoutMs?: () => number;
}

interface PendingApproval {
  resolve(d: PermissionDecision): void;
  timer?: NodeJS.Timeout;
  waiting: boolean;
}

interface Live {
  id: string;
  agent: AgentSession;
  /** Turns the agent still owes (first message + each send, minus each turn_end). */
  outstanding: number;
  closing: boolean;
  lastWasQuestion: boolean;
  interrupted: boolean;
  idleTimer?: NodeJS.Timeout;
  approvals: Map<string, PendingApproval>;
  laptopWaits: number;
  redactor: Redactor;
  pump: Promise<void>;
  caps: AgentCapabilities;
  /** Session totals when this agent process started; its cost events count from zero. */
  costBase: number;
  turnsBase: number;
  /** Prefix for the next message (plan/build switch on agents without native modes). */
  pendingNote?: string;
  handsSocket?: HandsSocket;
  /**
   * Tool calls the pump has recorded, and permission requests waiting for theirs. An agent emits
   * its tool_call into the event stream and then asks permission directly, so without this the
   * approval could be stored before the text and tool call that led to it.
   */
  toolCallsSeen: Set<string>;
  toolCallWaiters: Map<string, () => void>;
}

const PLAN_NOTE =
  '[Everlit: you are in PLAN mode. Read the code and discuss the plan with the owner, but do not create, edit, move or delete files and do not run commands that change anything. Wait for the owner to switch to build mode.]';
const BUILD_NOTE = '[Everlit: you are now in BUILD mode. Go ahead and make the changes.]';

/** Budget or turn cap reached. */
class CapReached extends Error {}

/**
 * Owns every live agent session: start, stream, park, resume, interrupt, stop. Persists every
 * event, enforces budgets, holds approvals and laptop calls open while sessions wait
 * (decisions D3/D4), and frees runner slots for waiting sessions.
 */
export class SessionRunner {
  private live = new Map<string, Live>();
  /** Messages sent before a session's agent is running. */
  private buffered = new Map<string, string[]>();
  private starting = new Set<string>();
  /** Sessions being started right now, so shutdown can wait for them. */
  private booting = new Set<Promise<void>>();

  constructor(private deps: RunnerDeps) {}

  private get store() {
    return this.deps.store;
  }

  private get log() {
    return this.deps.logger;
  }

  private timeoutMs(): number {
    return (
      this.deps.timeoutMs?.() ?? this.store.settings.get().runner.approval_timeout_minutes * 60_000
    );
  }

  private adapterFor(agentId: string): AgentAdapter | undefined {
    const a = this.deps.adapters as { get?: unknown };
    return typeof a.get === 'function'
      ? (this.deps.adapters as { get(id: string): AgentAdapter | undefined }).get(agentId)
      : (this.deps.adapters as Record<string, AgentAdapter>)[agentId];
  }

  isLive(sessionId: string): boolean {
    return this.live.has(sessionId);
  }

  liveCount(): number {
    return this.live.size;
  }

  // -------------------------------------------------------------------------
  // Recording
  // -------------------------------------------------------------------------

  /** Persist an event (scrubbed of secrets) and publish it. */
  record(sessionId: string, body: SessionEventBody): void {
    const redactor = this.live.get(sessionId)?.redactor;
    const clean = redactor ? redactor.redact(body) : body;
    const stored = this.store.events.append(sessionId, clean);
    this.deps.bus.emit('event', stored);
  }

  private setState(
    sessionId: string,
    to: SessionState,
    extra: Parameters<Store['sessions']['transition']>[2] = {},
  ): Session {
    const before = this.store.sessions.require(sessionId);
    const s = this.store.sessions.transition(sessionId, to, extra);
    if (before.state !== s.state || before.wait_reason !== s.wait_reason) {
      this.record(sessionId, { type: 'state_changed', state: s.state, wait_reason: s.wait_reason });
      const freed =
        (before.state === 'starting' || before.state === 'running') &&
        s.state !== 'starting' &&
        s.state !== 'running';
      if (freed) this.deps.bus.emit('slot_freed');
    }
    this.deps.bus.emit('session_update', s);
    return s;
  }

  private publishSession(sessionId: string): void {
    const s = this.store.sessions.get(sessionId);
    if (s) this.deps.bus.emit('session_update', s);
  }

  // -------------------------------------------------------------------------
  // Start
  // -------------------------------------------------------------------------

  /**
   * Start a queued session: worktree, environment, agent. The move to `starting` happens
   * synchronously so the scheduler never starts the same session twice.
   */
  start(sessionId: string): Promise<void> {
    const s = this.store.sessions.require(sessionId);
    if (s.state !== 'queued')
      throw new ConflictError(`session ${s.name} is ${s.state}, not queued`);
    this.setState(sessionId, 'starting');
    this.starting.add(sessionId);
    const p = this.boot(sessionId).finally(() => {
      this.starting.delete(sessionId);
      this.booting.delete(p);
    });
    this.booting.add(p);
    return p;
  }

  private async boot(sessionId: string, resumeWith?: string): Promise<void> {
    let session = this.store.sessions.require(sessionId);
    const repo = this.store.repos.require(session.repo_id);
    try {
      let worktree = session.worktree_path;
      if (!worktree) {
        const carry = session.carry_in_json
          ? (JSON.parse(session.carry_in_json) as CarryIn)
          : undefined;
        const created = await this.deps.worktrees.create(repo, session, carry);
        worktree = created.path;
        session = this.store.sessions.update(sessionId, {
          worktree_path: created.path,
          base_sha: created.baseSha,
        });
      }
      const prepared = (await this.deps.hooks?.prepare?.(session, repo, worktree)) ?? {};
      for (const w of prepared.warnings ?? [])
        this.record(sessionId, { type: 'notice', level: 'warning', text: w });

      session = this.store.sessions.require(sessionId);
      if (session.state === 'cancelled') return;

      const adapter = this.adapterFor(session.agent);
      if (!adapter)
        throw new EverlitError('agent_unknown', `no adapter for agent "${session.agent}"`);
      const caps = adapter.capabilities;

      const hadConversation = !!session.agent_session_id;
      const canResume = hadConversation && caps.resume;
      let firstMessage: string;
      if (!hadConversation) {
        firstMessage =
          resumeWith ??
          this.deps.hooks?.firstMessage?.(session, repo, prepared.warnings ?? []) ??
          defaultFirstMessage(session, prepared.warnings ?? []);
        this.announceGaps(sessionId, adapter, prepared);
      } else {
        const note =
          resumeWith ??
          'The Everlit host restarted while you were working. Continue where you left off.';
        // Agents that cannot resume start a new conversation with a recap of the old one.
        firstMessage = canResume ? note : `${this.recap(session, resumeWith)}\n\n${note}`;
      }
      if (caps.modes === 'emulated' && session.mode === 'plan')
        firstMessage = `${PLAN_NOTE}\n\n${firstMessage}`;

      const redactor = new Redactor();
      for (const [k, v] of Object.entries(prepared.secrets ?? {})) redactor.add(k, v);

      if (session.state !== 'running') this.setState(sessionId, 'running');

      const live: Live = {
        id: sessionId,
        agent: undefined as unknown as AgentSession,
        outstanding: 1,
        closing: false,
        lastWasQuestion: false,
        interrupted: false,
        approvals: new Map(),
        toolCallsSeen: new Set(),
        toolCallWaiters: new Map(),
        laptopWaits: 0,
        redactor,
        pump: Promise.resolve(),
        caps,
        costBase: session.cost_usd,
        turnsBase: session.turns,
      };
      this.live.set(sessionId, live);

      const hands = this.handsFor(sessionId);
      let handsMcp: StdioMcpServer | undefined;
      if (this.deps.hands && this.deps.handsMcp && caps.hands === 'mcp') {
        live.handsSocket = await serveHandsSocket(hands, prepared.runDir);
        handsMcp = {
          name: 'hands',
          command: this.deps.handsMcp.command,
          args: this.deps.handsMcp.args,
          env: {
            EVERLIT_HANDS_SOCKET: live.handsSocket.socketPath,
            EVERLIT_HANDS_TOKEN: live.handsSocket.token,
          },
        };
      }

      live.agent = adapter.start(
        {
          sessionId,
          cwd: worktree,
          firstMessage,
          resumeAgentSessionId: canResume ? (session.agent_session_id ?? undefined) : undefined,
          mode: session.mode,
          // What is left of the session's caps (a resumed conversation has already spent some).
          maxTurns: Math.max(1, session.max_turns - session.turns),
          budgetUsd: Math.max(0, session.budget_usd - session.cost_usd),
          toolEnv: prepared.toolEnv,
          ...(prepared.sandbox ? { sandbox: prepared.sandbox } : {}),
        },
        {
          requestPermission: (req) => this.requestPermission(sessionId, req),
          hands,
          handsMcp,
        },
      );
      live.pump = this.pump(live);

      const pending = this.buffered.get(sessionId) ?? [];
      this.buffered.delete(sessionId);
      for (const text of pending) await this.deliver(live, text);
    } catch (err) {
      this.log.error({ err, sessionId }, 'session failed to start');
      this.live.delete(sessionId);
      const now = this.store.sessions.require(sessionId);
      if (!isTerminal(now.state) && now.state !== 'failed') {
        this.record(sessionId, { type: 'error', message: (err as Error).message });
        this.setState(sessionId, 'failed', { error: (err as Error).message });
        this.notifyFailed(sessionId, (err as Error).message);
      }
    }
  }

  // -------------------------------------------------------------------------
  // The event pump
  // -------------------------------------------------------------------------

  private async pump(live: Live): Promise<void> {
    try {
      for await (const raw of live.agent.events) {
        await this.onAgentEvent(live, raw);
      }
      if (!live.closing) {
        this.live.delete(live.id);
        const s = this.store.sessions.get(live.id);
        if (s && (s.state === 'running' || s.state === 'waiting')) {
          this.record(live.id, { type: 'error', message: 'the agent stopped unexpectedly' });
          this.setState(live.id, 'failed', { error: 'the agent stopped unexpectedly' });
          this.notifyFailed(live.id, 'the agent stopped unexpectedly');
        }
      }
    } catch (err) {
      if (err instanceof CapReached) return;
      // Shutting down (or already closed): the store may be gone; leave the state for recover().
      if (live.closing) return;
      this.log.error({ err, sessionId: live.id }, 'agent stream failed');
      await this.closeLive(live);
      const s = this.store.sessions.get(live.id);
      if (s && !isTerminal(s.state) && s.state !== 'failed') {
        this.record(live.id, { type: 'error', message: (err as Error).message });
        this.setState(live.id, 'failed', { error: (err as Error).message });
        this.notifyFailed(live.id, (err as Error).message);
      }
    }
  }

  private async onAgentEvent(live: Live, e: AgentEvent): Promise<void> {
    const id = live.id;
    switch (e.type) {
      case 'agent_session':
        this.store.sessions.update(id, { agent_session_id: e.id });
        this.record(id, e);
        return;
      case 'text':
        live.lastWasQuestion = false;
        this.record(id, e);
        return;
      case 'text_delta':
        this.deps.bus.emit('event', {
          session_id: id,
          seq: this.store.events.lastSeq(id),
          type: 'text_delta',
          payload: { text: live.redactor.redactString(e.text) },
          created_at: new Date().toISOString(),
        });
        return;
      case 'question':
        live.lastWasQuestion = true;
        this.record(id, e);
        return;
      case 'tool_call':
        this.record(id, e);
        live.toolCallsSeen.add(e.id);
        live.toolCallWaiters.get(e.id)?.();
        return;
      case 'tool_result':
      case 'parked':
        this.record(id, e);
        return;
      case 'cost': {
        this.record(id, e);
        const s = this.store.sessions.setUsage(
          id,
          live.costBase + e.usd,
          e.turns === undefined ? undefined : live.turnsBase + e.turns,
        );
        this.publishSession(id);
        if (s.cost_usd >= s.budget_usd || s.turns >= s.max_turns) {
          const why =
            s.cost_usd >= s.budget_usd
              ? `budget reached: $${s.cost_usd.toFixed(2)} of $${s.budget_usd.toFixed(2)}`
              : `turn limit reached: ${s.turns} of ${s.max_turns}`;
          await this.stopForCap(live, why);
          throw new CapReached(why);
        }
        return;
      }
      case 'turn_end':
        this.record(id, e);
        if (!live.caps.cost) {
          // No cost reporting: count turns here so the turn cap still holds.
          const s = this.store.sessions.require(id);
          const after = this.store.sessions.setUsage(id, s.cost_usd, s.turns + 1);
          this.publishSession(id);
          if (after.turns >= after.max_turns) {
            const why = `turn limit reached: ${after.turns} of ${after.max_turns}`;
            await this.stopForCap(live, why);
            throw new CapReached(why);
          }
        }
        live.outstanding = Math.max(0, live.outstanding - 1);
        if (live.outstanding > 0) return;
        await this.onIdle(live);
        return;
      case 'done':
        this.record(id, e);
        live.outstanding = 0;
        await this.finishWork(live, e.result);
        return;
      case 'error':
        this.record(id, e);
        await this.closeLive(live);
        this.setState(id, 'failed', { error: e.message });
        this.notifyFailed(id, e.message);
        return;
    }
  }

  /** The agent has nothing left to do: either it waits for the owner, or the work is done. */
  private async onIdle(live: Live): Promise<void> {
    const s = this.store.sessions.require(live.id);
    const awaitingOwner = s.mode === 'plan' || live.lastWasQuestion || live.interrupted;
    live.interrupted = false;
    if (awaitingOwner) {
      this.store.sessions.markAwaitingOwner(live.id, 'question');
      this.publishSession(live.id);
      this.notify(live.id, 'question', 'needs your reply');
      this.armIdle(live, () => {
        // Waited long enough with the slot held: park and free the slot. Agents that can resume
        // close their process (a reply resumes it); others stay alive so nothing is lost.
        const now = this.store.sessions.get(live.id);
        if (now?.state === 'running') {
          this.setState(live.id, 'waiting', { wait_reason: 'question' });
          if (live.caps.resume) void this.closeLive(live);
        }
      });
      return;
    }
    await this.finishWork(live, '');
  }

  /** Run the finish hook and move to ready_for_review; the process lingers briefly for replies. */
  private async finishWork(live: Live, result: string): Promise<void> {
    const id = live.id;
    let session = this.store.sessions.require(id);
    const repo = this.store.repos.require(session.repo_id);
    try {
      const out = await this.deps.hooks?.finish?.(session, repo, result);
      if (out?.summary) session = this.store.sessions.update(id, { summary: out.summary });
    } catch (err) {
      this.log.error({ err, sessionId: id }, 'finish hook failed');
      this.record(id, {
        type: 'notice',
        level: 'warning',
        text: `Finishing failed: ${(err as Error).message}`,
      });
    }
    session = this.store.sessions.require(id);
    if (session.state === 'running' || session.state === 'waiting') {
      this.setState(id, 'ready_for_review', { summary: session.summary });
      this.notify(id, 'done', 'is ready for review');
    }
    if (this.live.has(id) && live.caps.resume) this.armIdle(live, () => void this.closeLive(live));
  }

  private armIdle(live: Live, fn: () => void): void {
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = setTimeout(fn, this.timeoutMs());
    live.idleTimer.unref?.();
  }

  private async stopForCap(live: Live, why: string): Promise<void> {
    this.record(live.id, { type: 'notice', level: 'warning', text: `Stopped: ${why}.` });
    await this.closeLive(live);
    this.setState(live.id, 'failed', { error: why });
    this.notifyFailed(live.id, why);
  }

  /** Stop the agent process and forget the live session. Pending approvals resolve as deny. */
  private async closeLive(live: Live): Promise<void> {
    if (live.closing) return;
    live.closing = true;
    if (live.idleTimer) clearTimeout(live.idleTimer);
    for (const [, p] of live.approvals) {
      if (p.timer) clearTimeout(p.timer);
      p.resolve('deny');
    }
    live.approvals.clear();
    this.live.delete(live.id);
    if (live.handsSocket) await live.handsSocket.close().catch(() => undefined);
    try {
      await live.agent?.close();
    } catch (err) {
      this.log.warn({ err, sessionId: live.id }, 'agent close failed');
    }
  }

  // -------------------------------------------------------------------------
  // Messages, interrupt, mode
  // -------------------------------------------------------------------------

  /**
   * A message from the owner. Delivered now if the agent is live; buffered while the session is
   * starting or queued; resumes the conversation if it was parked, finished or failed.
   */
  async send(sessionId: string, text: string, via: string): Promise<void> {
    const s = this.store.sessions.require(sessionId);
    if (isTerminal(s.state)) throw new ConflictError(`session ${s.name} has ended`);
    this.record(sessionId, { type: 'user_message', text, via });

    const live = this.live.get(sessionId);
    if (live && !live.closing) {
      if (s.state === 'waiting' && s.wait_reason === 'question')
        this.setState(sessionId, 'running');
      if (s.state === 'running' && s.wait_reason === 'question') {
        this.store.sessions.markAwaitingOwner(sessionId, null);
        this.publishSession(sessionId);
      }
      if (s.state === 'ready_for_review' || s.state === 'failed')
        this.setState(sessionId, 'running');
      await this.deliver(live, text);
      return;
    }
    if (s.state === 'queued' || s.state === 'starting' || this.starting.has(sessionId)) {
      const list = this.buffered.get(sessionId) ?? [];
      list.push(text);
      this.buffered.set(sessionId, list);
      return;
    }
    // Parked (waiting for a reply), ready for review, or failed: resume the same conversation.
    await this.resume(sessionId, text);
  }

  private async deliver(live: Live, text: string): Promise<void> {
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.outstanding++;
    live.lastWasQuestion = false;
    const note = live.pendingNote;
    live.pendingNote = undefined;
    await live.agent.send(note ? `${note}\n\n${text}` : text);
  }

  private async resume(sessionId: string, text: string): Promise<void> {
    const s = this.store.sessions.require(sessionId);
    if (!['waiting', 'ready_for_review', 'failed'].includes(s.state)) {
      throw new ConflictError(`session ${s.name} is ${s.state}`);
    }
    if (s.state !== 'waiting') this.setState(sessionId, 'running');
    this.starting.add(sessionId);
    try {
      await this.boot(sessionId, text);
    } finally {
      this.starting.delete(sessionId);
    }
  }

  /** Retry a finished or failed session in the same conversation. */
  async retry(sessionId: string, message = 'Please continue.', via = 'dashboard'): Promise<void> {
    const s = this.store.sessions.require(sessionId);
    if (s.state !== 'ready_for_review' && s.state !== 'failed') {
      throw new ConflictError(
        `only finished or failed sessions can be retried (this one is ${s.state})`,
      );
    }
    await this.send(sessionId, message, via);
  }

  /** Stop the current step without ending the session. */
  async interrupt(sessionId: string, via: string): Promise<void> {
    const live = this.live.get(sessionId);
    if (!live) throw new ConflictError('session is not running');
    this.record(sessionId, { type: 'interrupted', via });
    if (live.caps.interrupt) {
      live.interrupted = true;
      await live.agent.interrupt();
      return;
    }
    // The agent cannot stop mid-step: end its process and wait for the owner. The next message
    // resumes the conversation (or starts a new one with a recap).
    await this.closeLive(live);
    const s = this.store.sessions.require(sessionId);
    if (s.state === 'running' || s.state === 'waiting') {
      this.setState(sessionId, 'waiting', { wait_reason: 'question' });
    }
  }

  async setMode(sessionId: string, mode: SessionMode, _via: string): Promise<void> {
    const s = this.store.sessions.require(sessionId);
    if (s.mode === mode) return;
    this.store.sessions.update(sessionId, { mode });
    const live = this.live.get(sessionId);
    if (live) {
      if (live.caps.modes === 'native') await live.agent.setMode(mode);
      else live.pendingNote = mode === 'plan' ? PLAN_NOTE : BUILD_NOTE;
    }
    this.record(sessionId, { type: 'mode_changed', mode });
    this.publishSession(sessionId);
  }

  // -------------------------------------------------------------------------
  // Approvals (decision D4)
  // -------------------------------------------------------------------------

  private async requestPermission(
    sessionId: string,
    req: ToolRequest,
  ): Promise<PermissionDecision> {
    await this.toolCallRecorded(sessionId, req.toolUseId);
    return this.decidePermission(sessionId, req);
  }

  /** Wait (briefly) until the agent's tool_call for this request is in the history. */
  private toolCallRecorded(sessionId: string, toolUseId: string | undefined): Promise<void> {
    const live = this.live.get(sessionId);
    if (!live || !toolUseId) return Promise.resolve();
    if (live.toolCallsSeen.delete(toolUseId)) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        live.toolCallWaiters.delete(toolUseId);
        live.toolCallsSeen.delete(toolUseId);
        resolve();
      };
      // An agent that never emits a matching tool_call must not be held up for long.
      const timer = setTimeout(done, 2000);
      timer.unref?.();
      live.toolCallWaiters.set(toolUseId, done);
    });
  }

  private decidePermission(sessionId: string, req: ToolRequest): Promise<PermissionDecision> {
    const session = this.store.sessions.require(sessionId);
    const repo = this.store.repos.require(session.repo_id);
    const caps = this.live.get(sessionId)?.caps;
    if (session.mode === 'plan' && caps?.modes === 'emulated') {
      const kind = req.kind ?? inferToolKind(req.toolName);
      if (kind === 'edit' || kind === 'delete' || kind === 'move') {
        this.record(sessionId, {
          type: 'notice',
          level: 'info',
          text: `Plan mode: ${req.toolName} was blocked. Switch to build mode to make changes.`,
        });
        return Promise.resolve('deny');
      }
    }
    const decision = this.deps.hooks?.policy
      ? this.deps.hooks.policy(session, repo, req)
      : evaluatePolicy(policyFor(repo), req.toolName, req.input);
    if (decision === 'allow') return Promise.resolve('allow');
    if (decision === 'deny') {
      this.record(sessionId, {
        type: 'notice',
        level: 'info',
        text: `Denied by policy: ${req.toolName}`,
      });
      return Promise.resolve('deny');
    }
    const live = this.live.get(sessionId);
    if (!live) return Promise.resolve('deny');

    const approval = this.store.approvals.create(
      sessionId,
      req.toolName,
      live.redactor.redact(req.input),
    );
    this.record(sessionId, {
      type: 'approval_requested',
      approval_id: approval.id,
      tool_name: approval.tool_name,
      input: JSON.parse(approval.input_json),
    });
    this.deps.bus.emit('approval_request', approval);
    this.store.sessions.markAwaitingOwner(sessionId, 'approval');
    this.publishSession(sessionId);
    this.notify(sessionId, 'approval', `wants to run ${req.toolName}`);

    return new Promise<PermissionDecision>((resolve) => {
      const pending: PendingApproval = { resolve, waiting: false };
      pending.timer = setTimeout(() => {
        // Nobody answered in time: keep the request open but free the slot.
        pending.waiting = true;
        this.updateWaitState(live);
      }, this.timeoutMs());
      pending.timer.unref?.();
      live.approvals.set(approval.id, pending);
    });
  }

  /** Answer an approval from any client. Returns false if it was already decided. */
  decideApproval(approvalId: string, decision: 'approved' | 'denied', via: string): boolean {
    const decided = this.store.approvals.decide(approvalId, decision, via);
    if (!decided) return false;
    this.record(decided.session_id, {
      type: 'approval_decided',
      approval_id: approvalId,
      decision,
      via,
    });
    this.deps.bus.emit('approval_decided', decided);
    const live = this.live.get(decided.session_id);
    const pending = live?.approvals.get(approvalId);
    if (live && pending) {
      if (pending.timer) clearTimeout(pending.timer);
      live.approvals.delete(approvalId);
      pending.resolve(decision === 'approved' ? 'allow' : 'deny');
      if (live.approvals.size === 0) {
        const s = this.store.sessions.get(live.id);
        if (s?.state === 'running' && s.wait_reason === 'approval') {
          this.store.sessions.markAwaitingOwner(live.id, null);
          this.publishSession(live.id);
        }
      }
      this.updateWaitState(live);
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // Hands (decision D3)
  // -------------------------------------------------------------------------

  private handsFor(sessionId: string): HandsToolset {
    const bridge = this.deps.hands;
    if (!bridge) return noHands;
    return {
      call: (tool, args) => {
        const live = this.live.get(sessionId);
        let waiting = false;
        return bridge.call(sessionId, tool, args, {
          onWaiting: () => {
            if (!live || waiting) return;
            waiting = true;
            live.laptopWaits++;
            this.updateWaitState(live);
            this.notify(sessionId, 'laptop', 'is waiting on your laptop');
          },
          onResumed: () => {
            if (!live || !waiting) return;
            waiting = false;
            live.laptopWaits = Math.max(0, live.laptopWaits - 1);
            this.updateWaitState(live);
          },
        });
      },
    };
  }

  /** Recompute running vs waiting from what the live session is blocked on. */
  private updateWaitState(live: Live): void {
    if (live.closing) return;
    const s = this.store.sessions.get(live.id);
    if (!s || (s.state !== 'running' && s.state !== 'waiting')) return;
    let reason: WaitReason | null = null;
    if (live.laptopWaits > 0) reason = 'laptop';
    else if ([...live.approvals.values()].some((p) => p.waiting)) reason = 'approval';
    if (reason) {
      if (s.state !== 'waiting' || s.wait_reason !== reason)
        this.setState(live.id, 'waiting', { wait_reason: reason });
    } else if (s.state === 'waiting' && s.wait_reason !== 'question') {
      this.setState(live.id, 'running');
    }
  }

  // -------------------------------------------------------------------------
  // Cancel, defer, end
  // -------------------------------------------------------------------------

  /** End a session from any state: stop the agent, expire approvals, remove its worktree. */
  async cancel(sessionId: string, via: string): Promise<void> {
    const s = this.store.sessions.require(sessionId);
    if (isTerminal(s.state)) return;
    const live = this.live.get(sessionId);
    if (live) await this.closeLive(live);
    this.deps.hands?.cancelSession(sessionId);
    this.buffered.delete(sessionId);
    this.store.approvals.expireForSession(sessionId);
    this.setState(sessionId, 'cancelled');
    this.record(sessionId, { type: 'notice', level: 'info', text: `Cancelled from ${via}.` });
    await this.release(sessionId);
  }

  /** The session's PR was merged or closed: end it and clean up. */
  async end(sessionId: string, to: 'merged' | 'closed'): Promise<void> {
    const s = this.store.sessions.require(sessionId);
    if (isTerminal(s.state)) return;
    const live = this.live.get(sessionId);
    if (live) await this.closeLive(live);
    this.deps.hands?.cancelSession(sessionId);
    this.store.approvals.expireForSession(sessionId);
    // Any live state can be closed out by the PR; route through ready_for_review if needed.
    let now = this.store.sessions.require(sessionId);
    if (now.state !== 'ready_for_review') {
      if (now.state === 'queued') {
        this.setState(sessionId, 'cancelled');
        await this.release(sessionId);
        return;
      }
      if (now.state === 'failed' || now.state === 'starting') this.setState(sessionId, 'running');
      now = this.store.sessions.require(sessionId);
      if (now.state === 'waiting') this.setState(sessionId, 'running');
      this.setState(sessionId, 'ready_for_review');
    }
    this.setState(sessionId, to);
    await this.release(sessionId);
  }

  /** Send a live or waiting session to tonight's queue (`/tonight`). */
  async deferTo(sessionId: string, startAfter: string): Promise<void> {
    const live = this.live.get(sessionId);
    if (live) await this.closeLive(live);
    this.store.approvals.expireForSession(sessionId);
    const s = this.store.sessions.require(sessionId);
    if (s.state === 'queued') {
      this.store.sessions.update(sessionId, { start_after: startAfter });
      this.publishSession(sessionId);
      return;
    }
    this.setState(sessionId, 'queued', { start_after: startAfter });
  }

  private async release(sessionId: string): Promise<void> {
    const s = this.store.sessions.require(sessionId);
    const repo = this.store.repos.get(s.repo_id);
    this.store.ports.release('session', sessionId);
    if (!repo) return;
    try {
      await this.deps.hooks?.ended?.(s, repo);
    } catch (err) {
      this.log.warn({ err, sessionId }, 'ended hook failed');
    }
    try {
      await this.deps.worktrees.remove(repo, sessionId);
      this.store.sessions.update(sessionId, { worktree_path: null });
    } catch (err) {
      this.log.warn({ err, sessionId }, 'worktree removal failed');
    }
  }

  // -------------------------------------------------------------------------
  // Restart recovery (decision D6) and shutdown
  // -------------------------------------------------------------------------

  /**
   * After a host restart nothing is live. Sessions that were working go back to the front of
   * the queue and resume their conversation; parked sessions stay parked until a reply.
   */
  recover(): string[] {
    const requeued: string[] = [];
    const stuck = this.store.sessions.list({ states: ['starting', 'running', 'waiting'] });
    for (const s of stuck) {
      if (s.state === 'waiting' && s.wait_reason === 'question') continue;
      this.store.approvals.expireForSession(s.id);
      for (const call of this.store.handsCalls.forSession(s.id)) {
        if (['pending', 'running', 'offline'].includes(call.status)) {
          this.store.handsCalls.update(call.id, {
            status: 'failed',
            reason: 'host restarted',
            finished_at: new Date().toISOString(),
          });
        }
      }
      this.setState(s.id, 'queued', {
        queue_position: this.store.sessions.frontOfQueue(),
        start_after: null,
      });
      requeued.push(s.id);
    }
    return requeued;
  }

  /** Close every live agent (host shutdown). Sessions stay in their state for recover(). */
  async shutdown(): Promise<void> {
    // Let sessions that are starting finish starting, so nothing touches a closed store later.
    await Promise.allSettled([...this.booting]);
    const all = [...this.live.values()];
    for (const live of all) {
      live.closing = true;
      if (live.idleTimer) clearTimeout(live.idleTimer);
      for (const [, p] of live.approvals) if (p.timer) clearTimeout(p.timer);
    }
    await Promise.allSettled(all.map((l) => l.agent.close()));
    // Let each pump finish the event it was handling (e.g. a commit), capped so shutdown ends.
    await Promise.race([
      Promise.allSettled(all.map((l) => l.pump)),
      new Promise((r) => setTimeout(r, 10_000).unref()),
    ]);
    this.live.clear();
  }

  // -------------------------------------------------------------------------

  private notify(
    sessionId: string,
    kind: 'approval' | 'question' | 'laptop' | 'done',
    what: string,
  ): void {
    const s = this.store.sessions.get(sessionId);
    if (!s) return;
    this.deps.bus.emit('notify', {
      kind,
      session_id: sessionId,
      title: `${s.name} ${what}`,
      body: s.prompt.slice(0, 140),
      url: `/sessions/${sessionId}`,
    });
  }

  private notifyFailed(sessionId: string, why: string): void {
    const s = this.store.sessions.get(sessionId);
    if (!s) return;
    this.deps.bus.emit('notify', {
      kind: 'failed',
      session_id: sessionId,
      title: `${s.name} failed`,
      body: why.slice(0, 200),
      url: `/sessions/${sessionId}`,
    });
  }

  /** For tests: wait until a session's pump has drained. */
  async settled(sessionId: string): Promise<void> {
    await this.live.get(sessionId)?.pump;
  }

  /** Tell the owner, once per session, what this agent cannot do. */
  private announceGaps(sessionId: string, adapter: AgentAdapter, prepared: PreparedSession): void {
    const c = adapter.capabilities;
    const gaps: string[] = [];
    if (c.permissions === 'none')
      gaps.push(
        "doesn't ask before running tools, so the repo policy can't gate its individual tool calls",
      );
    if (!c.cost) gaps.push("doesn't report cost, so the budget is enforced by turns only");
    if (this.deps.hands && c.hands === 'none') gaps.push("can't use laptop tools");
    if (prepared.toolEnv && Object.keys(prepared.toolEnv).length && c.toolEnv === 'process')
      gaps.push('receives repo env values and secrets in its whole process, not only its tools');
    if (prepared.toolEnv && Object.keys(prepared.toolEnv).length && c.toolEnv === 'none')
      gaps.push("doesn't receive repo env values or secrets");
    if (gaps.length) {
      this.record(sessionId, {
        type: 'notice',
        level: 'info',
        text: `${adapter.displayName} ${gaps.join('; ')}.`,
      });
    }
  }

  /** A recap of a conversation, for agents that cannot resume one. */
  private recap(session: Session, latestMessage?: string): string {
    const lines: string[] = [];
    const events = this.store.events.since(session.id);
    const last = events.at(-1);
    if (
      latestMessage !== undefined &&
      last?.type === 'user_message' &&
      (last.payload as { text?: string }).text === latestMessage
    ) {
      events.pop(); // the message that triggered this resume is sent after the recap
    }
    for (const e of events) {
      const p = e.payload as { text?: string; name?: string };
      if (e.type === 'user_message' && p.text) lines.push(`Owner: ${p.text}`);
      else if (e.type === 'text' && p.text) lines.push(`You: ${p.text}`);
      else if (e.type === 'tool_call' && p.name) lines.push(`(you used ${p.name})`);
    }
    let body = lines.join('\n');
    if (body.length > 12_000) body = `…\n${body.slice(-12_000)}`;
    return [
      'You are continuing an Everlit session that was interrupted. The working tree already has your earlier changes.',
      `The original task:\n${session.prompt}`,
      body ? `The conversation so far:\n${body}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  requireSession(sessionId: string): Session {
    const s = this.store.sessions.get(sessionId);
    if (!s) throw new NotFoundError('session');
    return s;
  }
}

function defaultFirstMessage(session: Session, warnings: string[]): string {
  const w = warnings.length ? `\n\nNote:\n${warnings.map((x) => `- ${x}`).join('\n')}` : '';
  return `${session.prompt}${w}`;
}

/** The repo's policy from the Repo page, or the built-in default. */
export function policyFor(repo: Repo): Policy {
  if (!repo.policy_yaml?.trim()) return defaultPolicy;
  try {
    return parseYamlText(policySchema, repo.policy_yaml, `${repo.full_name} policy`);
  } catch {
    return defaultPolicy;
  }
}
