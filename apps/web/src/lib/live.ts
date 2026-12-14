import type { QueryClient } from '@tanstack/react-query';
import type { HostToClient, SessionView } from '@everlit/protocol';

export interface LiveEvent {
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  created_at: string;
  live: boolean;
}

type Listener = (e: LiveEvent) => void;

/**
 * The dashboard's one WebSocket to the host. Keeps the query cache current (sessions,
 * approvals) and streams events for the sessions a page subscribes to, resuming from the last
 * seq after a reconnect.
 */
export class LiveClient {
  private ws: WebSocket | undefined;
  private subs = new Map<string, { last: number; listeners: Set<Listener> }>();
  private attempt = 0;
  private stopped = false;
  status: 'connecting' | 'open' | 'closed' = 'connecting';
  private statusListeners = new Set<(s: LiveClient['status']) => void>();

  constructor(private qc: QueryClient) {}

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.ws?.close();
  }

  onStatus(fn: (s: LiveClient['status']) => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  private setStatus(s: LiveClient['status']): void {
    this.status = s;
    this.statusListeners.forEach((f) => f(s));
  }

  private connect(): void {
    const url = new URL('/v1/clients', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url);
    this.ws = ws;
    this.setStatus('connecting');
    ws.onopen = () => {
      this.attempt = 0;
      this.setStatus('open');
      for (const [id, s] of this.subs)
        ws.send(JSON.stringify({ type: 'subscribe', session_id: id, from_seq: s.last }));
      // Anything may have changed while we were away.
      void this.qc.invalidateQueries();
    };
    ws.onmessage = (m) => this.onMessage(JSON.parse(String(m.data)) as HostToClient);
    ws.onclose = (e) => {
      this.setStatus('closed');
      if (this.stopped) return;
      if (e.code === 4401) {
        location.href = '/signin';
        return;
      }
      setTimeout(() => this.connect(), Math.min(10_000, 500 * 2 ** this.attempt++));
    };
  }

  private send(msg: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private onMessage(m: HostToClient): void {
    switch (m.type) {
      case 'event': {
        const s = this.subs.get(m.session_id);
        if (!s) return;
        if (!m.live) {
          if (m.seq <= s.last) return;
          s.last = m.seq;
        }
        const e: LiveEvent = {
          seq: m.seq,
          type: m.event_type,
          payload: (m.payload ?? {}) as Record<string, unknown>,
          created_at: m.created_at,
          live: !!m.live,
        };
        s.listeners.forEach((l) => l(e));
        return;
      }
      case 'session_update':
        this.updateSession(m.session);
        return;
      case 'approval_request':
      case 'approval_decided':
        void this.qc.invalidateQueries({ queryKey: ['approvals'] });
        void this.qc.invalidateQueries({ queryKey: ['session', m.approval.session_id] });
        return;
      case 'ping':
        this.send({ type: 'pong' });
        return;
      default:
        return;
    }
  }

  private updateSession(s: SessionView): void {
    this.qc.setQueryData(['session', s.id], (old: { session: SessionView } | undefined) =>
      old ? { ...old, session: s } : old,
    );
    this.qc.setQueriesData(
      { queryKey: ['sessions'] },
      (old: { sessions: SessionView[] } | undefined) => {
        if (!old) return old;
        const i = old.sessions.findIndex((x) => x.id === s.id);
        if (i < 0) return old;
        const next = old.sessions.slice();
        next[i] = s;
        return { sessions: next };
      },
    );
    // New sessions and queue changes are picked up by a refetch.
    void this.qc.invalidateQueries({ queryKey: ['sessions'], refetchType: 'active' });
    void this.qc.invalidateQueries({ queryKey: ['queue'] });
  }

  /** Follow a session's events from `fromSeq`; returns an unsubscribe function. */
  subscribe(sessionId: string, fromSeq: number, listener: Listener): () => void {
    let s = this.subs.get(sessionId);
    if (!s) {
      s = { last: fromSeq, listeners: new Set() };
      this.subs.set(sessionId, s);
      this.send({ type: 'subscribe', session_id: sessionId, from_seq: fromSeq });
    }
    s.listeners.add(listener);
    return () => {
      s!.listeners.delete(listener);
      if (!s!.listeners.size) {
        this.subs.delete(sessionId);
        this.send({ type: 'unsubscribe', session_id: sessionId });
      }
    };
  }

  sendMessage(sessionId: string, text: string): void {
    this.send({ type: 'send', session_id: sessionId, text });
  }
}
