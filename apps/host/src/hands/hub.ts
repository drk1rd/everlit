import type { WebSocket } from 'ws';
import {
  laptopToHostSchema,
  HANDS_MISSED_PINGS,
  PING_INTERVAL_MS,
  type HandsAllowlist,
  type HostToLaptop,
} from '@everlit/protocol';
import type { HandsResult, HandsToolName } from '@everlit/agent';
import type { Store } from '@everlit/store';
import type { Principal } from '../auth/service.js';
import type { Bus } from '../bus.js';
import type { Logger } from '../logger.js';
import type { HandsBridge } from '../runner/runner.js';

interface Laptop {
  deviceId: string;
  ws: WebSocket;
  connectedAt: number;
  missed: number;
  allowlist: HandsAllowlist | null;
  inflight: Map<string, (r: HandsResult) => void>;
}

interface Waiting {
  sessionId: string;
  callId: string;
  tool: HandsToolName;
  args: Record<string, unknown>;
  hooks: { onWaiting(): void; onResumed(): void };
  resolve: (r: HandsResult) => void;
  timer: NodeJS.Timeout;
}

/** How long a laptop-only step waits for the laptop before giving up (decision D3). */
const DEFAULT_HOLD_MS = 24 * 3_600_000;

/**
 * The host side of hands: laptops connect on /v1/hands; the agent's laptop tool calls are sent
 * to an online laptop and recorded in hands_calls. With no laptop online a call waits (the
 * session shows Waiting on laptop) and goes out when a laptop says hello.
 */
export class HandsHub implements HandsBridge {
  private laptops = new Map<string, Laptop>();
  private waiting: Waiting[] = [];
  private beat: NodeJS.Timeout;

  constructor(
    private store: Store,
    private bus: Bus,
    private logger: Logger,
    private holdMs: number = DEFAULT_HOLD_MS,
  ) {
    this.beat = setInterval(() => this.heartbeat(), PING_INTERVAL_MS);
    this.beat.unref();
  }

  isOnline(deviceId: string): boolean {
    return this.laptops.has(deviceId);
  }

  online(): string[] {
    return [...this.laptops.keys()];
  }

  // -------------------------------------------------------------------------
  // Laptop connections
  // -------------------------------------------------------------------------

  /** A laptop's socket, already authenticated as a laptop device. */
  accept = (ws: WebSocket, principal: Principal): void => {
    let laptop: Laptop | undefined;
    ws.on('message', (data) => {
      let msg;
      try {
        msg = laptopToHostSchema.parse(JSON.parse(data.toString()));
      } catch {
        return;
      }
      if (laptop) laptop.missed = 0;
      switch (msg.type) {
        case 'hello': {
          if (msg.device_id !== principal.deviceId) {
            ws.close(4403, 'device id does not match the token');
            return;
          }
          const previous = this.laptops.get(principal.deviceId);
          if (previous && previous.ws !== ws)
            previous.ws.close(4000, 'replaced by a newer connection');
          laptop = laptop ?? {
            deviceId: principal.deviceId,
            ws,
            connectedAt: Date.now(),
            missed: 0,
            allowlist: null,
            inflight: new Map(),
          };
          laptop.allowlist = msg.tools;
          this.laptops.set(principal.deviceId, laptop);
          this.store.devices.setHandsInfo(principal.deviceId, msg.version, msg.tools);
          this.logger.info(
            { deviceId: principal.deviceId, commands: msg.tools.commands.length },
            'laptop online',
          );
          this.bus.emit('notify_internal_laptop', principal.deviceId, true);
          this.drain(laptop);
          return;
        }
        case 'result': {
          const done = laptop?.inflight.get(msg.call_id);
          if (!done) return;
          laptop!.inflight.delete(msg.call_id);
          const { type: _t, call_id: _c, ...rest } = msg;
          this.store.handsCalls.update(msg.call_id, {
            status: msg.ok ? 'ok' : 'failed',
            exit_code: msg.exit_code ?? null,
            stdout_tail: msg.stdout_tail?.slice(-8000) ?? null,
            stderr_tail: msg.stderr_tail?.slice(-8000) ?? null,
            output_ref: msg.output_ref ?? null,
            finished_at: new Date().toISOString(),
          });
          done({ ...rest, ok: msg.ok });
          return;
        }
        case 'refused': {
          const done = laptop?.inflight.get(msg.call_id);
          if (!done) return;
          laptop!.inflight.delete(msg.call_id);
          this.store.handsCalls.update(msg.call_id, {
            status: 'refused',
            reason: msg.reason,
            finished_at: new Date().toISOString(),
          });
          done({ ok: false, status: 'refused', reason: msg.reason });
          return;
        }
        case 'ping':
          this.send(ws, { type: 'pong' });
          return;
        case 'pong':
          return;
      }
    });
    ws.on('pong', () => {
      if (laptop) laptop.missed = 0;
    });
    ws.on('close', () => {
      if (!laptop || this.laptops.get(laptop.deviceId) !== laptop) return;
      this.laptops.delete(laptop.deviceId);
      this.logger.info({ deviceId: laptop.deviceId }, 'laptop offline');
      this.bus.emit('notify_internal_laptop', laptop.deviceId, false);
      // Calls that were running when the laptop went away: their outcome is unknown.
      for (const [callId, done] of laptop.inflight) {
        this.store.handsCalls.update(callId, {
          status: 'offline',
          reason: 'laptop went offline during the call',
          finished_at: new Date().toISOString(),
        });
        done({
          ok: false,
          status: 'offline',
          reason:
            'The laptop went offline while this was running; it may or may not have finished. Check before retrying.',
        });
      }
      laptop.inflight.clear();
    });
    ws.on('error', () => ws.terminate());
  };

  private send(ws: WebSocket, msg: HostToLaptop | { type: 'pong' } | { type: 'ping' }): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  /** Three missed heartbeats mark a laptop offline. */
  private heartbeat(): void {
    for (const l of this.laptops.values()) {
      if (++l.missed > HANDS_MISSED_PINGS) {
        l.ws.terminate();
        continue;
      }
      this.send(l.ws, { type: 'ping' });
      l.ws.ping();
    }
  }

  // -------------------------------------------------------------------------
  // Calls from sessions
  // -------------------------------------------------------------------------

  private pick(): Laptop | undefined {
    return [...this.laptops.values()]
      .filter((l) => l.allowlist)
      .sort((a, b) => b.connectedAt - a.connectedAt)[0];
  }

  private dispatch(
    laptop: Laptop,
    w: Pick<Waiting, 'sessionId' | 'callId' | 'tool' | 'args' | 'resolve'>,
  ): void {
    this.store.handsCalls.update(w.callId, { device_id: laptop.deviceId, status: 'running' });
    laptop.inflight.set(w.callId, w.resolve);
    this.send(laptop.ws, {
      type: 'call',
      call_id: w.callId,
      session_id: w.sessionId,
      tool: w.tool,
      args: w.args,
    });
  }

  /** Send every waiting call to a laptop that just said hello. */
  private drain(laptop: Laptop): void {
    const queued = this.waiting.splice(0);
    for (const w of queued) {
      clearTimeout(w.timer);
      w.hooks.onResumed();
      this.dispatch(laptop, w);
    }
  }

  call(
    sessionId: string,
    tool: HandsToolName,
    args: Record<string, unknown>,
    hooks: { onWaiting(): void; onResumed(): void },
  ): Promise<HandsResult> {
    const row = this.store.handsCalls.create({
      session_id: sessionId,
      device_id: null,
      tool,
      args,
    });
    return new Promise<HandsResult>((resolve) => {
      const laptop = this.pick();
      if (laptop) {
        this.dispatch(laptop, { sessionId, callId: row.id, tool, args, resolve });
        return;
      }
      // No laptop: the step waits for one (the session frees its slot meanwhile).
      this.store.handsCalls.update(row.id, { status: 'offline' });
      hooks.onWaiting();
      const w: Waiting = {
        sessionId,
        callId: row.id,
        tool,
        args,
        hooks,
        resolve,
        timer: setTimeout(() => {
          this.waiting = this.waiting.filter((x) => x !== w);
          hooks.onResumed();
          this.store.handsCalls.update(row.id, {
            reason: 'the laptop stayed offline',
            finished_at: new Date().toISOString(),
          });
          resolve({
            ok: false,
            status: 'offline',
            reason: `The laptop stayed offline for ${Math.round(this.holdMs / 3_600_000)} h.`,
          });
        }, this.holdMs),
      };
      w.timer.unref?.();
      this.waiting.push(w);
    });
  }

  cancelSession(sessionId: string): void {
    for (const w of this.waiting.filter((x) => x.sessionId === sessionId)) {
      clearTimeout(w.timer);
      this.store.handsCalls.update(w.callId, {
        status: 'failed',
        reason: 'session ended',
        finished_at: new Date().toISOString(),
      });
      w.resolve({ ok: false, status: 'refused', reason: 'the session ended' });
    }
    this.waiting = this.waiting.filter((x) => x.sessionId !== sessionId);
  }

  close(): void {
    clearInterval(this.beat);
    for (const l of this.laptops.values()) l.ws.close();
  }
}
