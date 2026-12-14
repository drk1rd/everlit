import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import {
  hostToClientSchema,
  type ApprovalView,
  type HostToClient,
  type SessionView,
} from '@everlit/protocol';

export interface SessionEvent {
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  live: boolean;
}

interface Events {
  event: [SessionEvent];
  session: [SessionView];
  approval: [ApprovalView];
  approval_decided: [ApprovalView];
  subscribed: [number];
  error: [string];
  connection: ['open' | 'lost'];
}

/**
 * One session over /v1/clients. Replays history first, then streams live; reconnects with
 * backoff and resumes from the last seq it saw, so a dropped connection loses nothing.
 */
export class SessionSocket extends EventEmitter<Events> {
  private ws: WebSocket | undefined;
  private lastSeq = 0;
  private closed = false;
  private attempt = 0;

  constructor(
    private hostUrl: string,
    private token: string,
    readonly sessionId: string,
    fromSeq = 0,
  ) {
    super();
    this.lastSeq = fromSeq;
  }

  connect(): void {
    if (this.closed) return;
    const url = new URL('/v1/clients', this.hostUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${this.token}` } });
    this.ws = ws;
    ws.on('open', () => {
      this.attempt = 0;
      this.emit('connection', 'open');
      ws.send(
        JSON.stringify({ type: 'subscribe', session_id: this.sessionId, from_seq: this.lastSeq }),
      );
    });
    ws.on('message', (data) => {
      const parsed = hostToClientSchema.safeParse(JSON.parse(data.toString()));
      if (parsed.success) this.onMessage(parsed.data);
    });
    ws.on('ping', () => ws.pong());
    ws.on('close', (code) => {
      if (this.closed) return;
      if (code === 4401) {
        this.emit(
          'error',
          'This laptop was revoked on the dashboard. Pair it again with everlit login.',
        );
        this.close();
        return;
      }
      this.emit('connection', 'lost');
      const delay = Math.min(10_000, 500 * 2 ** this.attempt++);
      setTimeout(() => this.connect(), delay).unref();
    });
    ws.on('error', () => undefined);
    ws.on('unexpected-response', (_req, res) => {
      if (res.statusCode === 401) {
        this.emit(
          'error',
          'The host refused this laptop (not paired or revoked). Run everlit login again.',
        );
        this.close();
      }
    });
  }

  private onMessage(m: HostToClient): void {
    switch (m.type) {
      case 'event':
        if (m.session_id !== this.sessionId) return;
        if (!m.live) {
          if (m.seq <= this.lastSeq) return;
          this.lastSeq = m.seq;
        }
        this.emit('event', {
          seq: m.seq,
          type: m.event_type,
          payload: (m.payload ?? {}) as Record<string, unknown>,
          live: !!m.live,
        });
        return;
      case 'session_update':
        if (m.session.id === this.sessionId) this.emit('session', m.session);
        return;
      case 'approval_request':
        if (m.approval.session_id === this.sessionId) this.emit('approval', m.approval);
        return;
      case 'approval_decided':
        if (m.approval.session_id === this.sessionId) this.emit('approval_decided', m.approval);
        return;
      case 'subscribed':
        this.emit('subscribed', m.last_seq);
        return;
      case 'error':
        this.emit('error', m.message);
        return;
      case 'ping':
        this.raw({ type: 'pong' });
        return;
      default:
        return;
    }
  }

  private raw(msg: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  send(text: string): void {
    this.raw({ type: 'send', session_id: this.sessionId, text });
  }
  interrupt(): void {
    this.raw({ type: 'interrupt', session_id: this.sessionId });
  }
  setMode(mode: 'plan' | 'build'): void {
    this.raw({ type: 'set_mode', session_id: this.sessionId, mode });
  }
  approve(approvalId: string, decision: 'approved' | 'denied'): void {
    this.raw({ type: 'approve', approval_id: approvalId, decision });
  }

  get seq(): number {
    return this.lastSeq;
  }

  /** Close only this connection; the session keeps running on the host. */
  close(): void {
    this.closed = true;
    this.ws?.close();
  }
}
