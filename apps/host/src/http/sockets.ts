import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { EverlitError, liveOnlyEventTypes, type StoredEvent } from '@everlit/core';
import { clientToHostSchema, PING_INTERVAL_MS, type HostToClient } from '@everlit/protocol';
import type { Principal } from '../auth/service.js';
import { publicOrigin, SESSION_COOKIE } from './app.js';
import type { HostContext } from './context.js';
import { approvalView, sessionViewFrom } from './views.js';

interface ClientConn {
  ws: WebSocket;
  principal: Principal;
  /** session id → last seq this connection has been sent. */
  subs: Map<string, number>;
  alive: boolean;
  missed: number;
}

/** Handles a hands connection (the laptop daemon); provided by P9's hands hub. */
export type HandsHandler = (ws: WebSocket, principal: Principal) => void;

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/**
 * The WebSocket side of the host: /v1/clients (CLI and dashboard) and /v1/hands (laptop
 * daemons). Clients subscribe to sessions from a sequence number; the history replays, then
 * the stream continues live with no gap and no duplicates.
 */
export class SocketHub {
  private wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  private clients = new Set<ClientConn>();
  private byDevice = new Map<string, Set<WebSocket>>();
  private heartbeat: NodeJS.Timeout;
  private handsHandler: HandsHandler | undefined;

  constructor(private ctx: HostContext) {
    const { bus, store } = ctx;
    bus.on('event', (e) => this.onEvent(e));
    bus.on('session_update', (s) =>
      this.broadcast({ type: 'session_update', session: sessionViewFrom(store, s) }),
    );
    bus.on('approval_request', (a) =>
      this.broadcast({ type: 'approval_request', approval: approvalView(a) }),
    );
    bus.on('approval_decided', (a) =>
      this.broadcast({ type: 'approval_decided', approval: approvalView(a) }),
    );
    this.heartbeat = setInterval(() => this.beat(), PING_INTERVAL_MS);
    this.heartbeat.unref();
  }

  setHandsHandler(h: HandsHandler): void {
    this.handsHandler = h;
  }

  /** Wire into the HTTP server's upgrade event. */
  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    surface: 'tailnet' | 'public' = 'tailnet',
  ): void {
    const url = new URL(req.url ?? '/', 'http://x');
    const deny = (status: number, msg: string) => {
      socket.write(`HTTP/1.1 ${status} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    if (url.pathname !== '/v1/clients' && url.pathname !== '/v1/hands')
      return deny(404, 'Not Found');
    // The public surface (v0.2) carries signed-in browsers only: no laptop daemon, no tokens.
    if (surface === 'public' && url.pathname !== '/v1/clients') return deny(403, 'Forbidden');
    const authz = req.headers.authorization;
    const bearer =
      surface === 'public'
        ? undefined
        : authz?.startsWith('Bearer ')
          ? authz.slice(7).trim()
          : undefined;
    const principal = this.ctx.auth.resolve(
      bearer,
      parseCookies(req.headers.cookie)[SESSION_COOKIE],
    );
    if (!principal) return deny(401, 'Unauthorized');
    if (principal.via === 'cookie') {
      const origin = req.headers.origin;
      const allowed =
        surface === 'public'
          ? publicOrigin(this.ctx.config)
          : new URL(this.ctx.config.public_url).origin;
      if (origin && origin !== allowed) return deny(403, 'Forbidden');
    }
    if (url.pathname === '/v1/hands') {
      if (principal.kind !== 'laptop' || !this.handsHandler) return deny(403, 'Forbidden');
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.track(principal.deviceId, ws);
        this.handsHandler!(ws, principal);
      });
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onClient(ws, principal));
  }

  private track(deviceId: string, ws: WebSocket): void {
    let set = this.byDevice.get(deviceId);
    if (!set) this.byDevice.set(deviceId, (set = new Set()));
    set.add(ws);
    ws.on('close', () => {
      set!.delete(ws);
      if (!set!.size) this.byDevice.delete(deviceId);
    });
  }

  /** Close every socket of a device at once (revocation, logout). */
  dropDevice(deviceId: string): void {
    for (const ws of this.byDevice.get(deviceId) ?? []) ws.close(4401, 'device revoked');
  }

  // -------------------------------------------------------------------------

  private onClient(ws: WebSocket, principal: Principal): void {
    const conn: ClientConn = { ws, principal, subs: new Map(), alive: true, missed: 0 };
    this.clients.add(conn);
    this.track(principal.deviceId, ws);
    ws.on('pong', () => {
      conn.alive = true;
      conn.missed = 0;
    });
    ws.on('message', (data: RawData) => void this.onMessage(conn, data));
    ws.on('close', () => {
      this.clients.delete(conn);
      for (const id of conn.subs.keys()) this.updateWatchers(id);
    });
    ws.on('error', () => ws.terminate());
  }

  private send(conn: ClientConn, msg: HostToClient): void {
    if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(JSON.stringify(msg));
  }

  private broadcast(msg: HostToClient): void {
    for (const c of this.clients) this.send(c, msg);
  }

  private onEvent(e: StoredEvent): void {
    const live = liveOnlyEventTypes.has(e.type);
    for (const c of this.clients) {
      const last = c.subs.get(e.session_id);
      if (last === undefined) continue;
      if (!live && e.seq <= last) continue;
      if (!live) c.subs.set(e.session_id, e.seq);
      this.send(c, {
        type: 'event',
        session_id: e.session_id,
        seq: e.seq,
        event_type: e.type,
        payload: e.payload,
        created_at: e.created_at,
        ...(live ? { live: true } : {}),
      });
    }
  }

  private updateWatchers(sessionId: string): void {
    let n = 0;
    for (const c of this.clients) if (c.subs.has(sessionId)) n++;
    const s = this.ctx.store.sessions.get(sessionId);
    if (!s || s.watchers === n) return;
    this.ctx.bus.emit('session_update', this.ctx.store.sessions.update(sessionId, { watchers: n }));
  }

  private async onMessage(conn: ClientConn, data: RawData): Promise<void> {
    let ref: string | undefined;
    try {
      const raw = JSON.parse(data.toString()) as { ref?: unknown };
      ref = typeof raw.ref === 'string' ? raw.ref : undefined;
      const msg = clientToHostSchema.parse(raw);
      const via = conn.principal.kind === 'laptop' ? 'cli' : 'dashboard';
      const { store, runner } = this.ctx;
      switch (msg.type) {
        case 'ping':
          return this.send(conn, { type: 'pong' });
        case 'pong':
          conn.alive = true;
          return;
        case 'subscribe': {
          const s = store.sessions.find(msg.session_id);
          if (!s) throw new EverlitError('not_found', 'session not found');
          this.send(conn, { type: 'session_update', session: sessionViewFrom(store, s) });
          // Replay synchronously: no event can be appended between reading the history and
          // marking the subscription, so the live stream continues exactly after it.
          let last = msg.from_seq;
          for (const e of store.events.since(s.id, msg.from_seq)) {
            this.send(conn, {
              type: 'event',
              session_id: s.id,
              seq: e.seq,
              event_type: e.type,
              payload: e.payload,
              created_at: e.created_at,
            });
            last = e.seq;
          }
          conn.subs.set(s.id, last);
          this.send(conn, { type: 'subscribed', session_id: s.id, last_seq: last });
          for (const a of store.approvals.pending(s.id))
            this.send(conn, { type: 'approval_request', approval: approvalView(a) });
          this.updateWatchers(s.id);
          return;
        }
        case 'unsubscribe':
          conn.subs.delete(msg.session_id);
          this.updateWatchers(msg.session_id);
          return;
        case 'send':
          await runner.send(msg.session_id, msg.text, via);
          return;
        case 'interrupt':
          await runner.interrupt(msg.session_id, via);
          return;
        case 'set_mode':
          await runner.setMode(msg.session_id, msg.mode, via);
          return;
        case 'approve':
          if (!runner.decideApproval(msg.approval_id, msg.decision, via)) {
            throw new EverlitError('already_decided', 'this approval was already answered');
          }
          return;
      }
    } catch (err) {
      const message =
        err instanceof EverlitError
          ? err.message
          : err instanceof SyntaxError
            ? 'not JSON'
            : (err as Error).message;
      this.send(conn, {
        type: 'error',
        message,
        ...(err instanceof EverlitError ? { code: err.code } : {}),
        ...(ref ? { ref } : {}),
      });
    }
  }

  /** Ping every client; drop dead ones and ones whose device was revoked. */
  private beat(): void {
    for (const c of this.clients) {
      if (!this.ctx.auth.stillValid(c.principal)) {
        c.ws.close(4401, 'device revoked');
        continue;
      }
      if (!c.alive && ++c.missed >= 3) {
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      c.ws.ping();
      this.send(c, { type: 'ping' });
    }
  }

  close(): void {
    clearInterval(this.heartbeat);
    for (const c of this.clients) c.ws.terminate();
    this.wss.close();
  }
}
