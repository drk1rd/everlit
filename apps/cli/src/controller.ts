import { EventEmitter } from 'node:events';
import type { ApprovalView, SessionView } from '@everlit/protocol';
import type { ApiClient } from './api.js';
import { SessionSocket, type SessionEvent } from './socket.js';

interface ControllerEvents {
  event: [SessionEvent];
  /** Streaming text for the turn in progress (cleared when the full text arrives). */
  streaming: [string];
  session: [SessionView];
  approval: [ApprovalView | undefined];
  replayed: [];
  notice: [string];
  end: [reason: 'detached' | 'revoked' | 'tonight'];
}

/** What both terminal front ends drive: one session, its stream, and the slash commands. */
export class SessionController extends EventEmitter<ControllerEvents> {
  readonly socket: SessionSocket;
  session: SessionView;
  pending: ApprovalView | undefined;
  replayDone = false;
  private streamBuf = '';
  private ended = false;

  constructor(
    private api: ApiClient,
    token: string,
    session: SessionView,
  ) {
    super();
    this.session = session;
    this.socket = new SessionSocket(api.hostUrl, token, session.id, 0);
    this.socket.on('event', (e) => {
      if (e.live) {
        if (e.type === 'text_delta') {
          this.streamBuf += String(e.payload.text ?? '');
          this.emit('streaming', this.streamBuf);
        }
        return;
      }
      if (e.type === 'text' || e.type === 'turn_end' || e.type === 'tool_call') {
        this.streamBuf = '';
        this.emit('streaming', '');
      }
      this.emit('event', e);
    });
    this.socket.on('session', (s) => {
      this.session = s;
      this.emit('session', s);
    });
    this.socket.on('approval', (a) => {
      this.pending = a;
      this.emit('approval', a);
    });
    this.socket.on('approval_decided', (a) => {
      if (this.pending?.id === a.id) {
        this.pending = undefined;
        this.emit('approval', undefined);
      }
    });
    this.socket.on('subscribed', () => {
      if (!this.replayDone) {
        this.replayDone = true;
        this.emit('replayed');
      }
    });
    this.socket.on('error', (m) => {
      this.emit('notice', m);
      if (/revoked|refused/.test(m)) this.end('revoked');
    });
    this.socket.on('connection', (s) =>
      this.emit('notice', s === 'lost' ? 'connection lost; reconnecting…' : 'connected'),
    );
  }

  start(): void {
    this.socket.connect();
  }

  /** A line typed by the owner: a slash command or a message. */
  async input(line: string): Promise<void> {
    const text = line.trim();
    if (!text) return;
    if (this.pending && /^(y|yes|n|no|\/approve|\/deny)$/i.test(text)) {
      this.socket.approve(
        this.pending.id,
        /^(y|yes|\/approve)$/i.test(text) ? 'approved' : 'denied',
      );
      return;
    }
    if (!text.startsWith('/')) {
      this.socket.send(text);
      return;
    }
    const [cmd, ...rest] = text.split(/\s+/);
    const arg = rest.join(' ');
    switch (cmd) {
      case '/go':
        this.socket.setMode('build');
        this.socket.send(arg || 'Go ahead and build it as planned.');
        return;
      case '/plan':
        this.socket.setMode('plan');
        if (arg) this.socket.send(arg);
        return;
      case '/stop':
        this.socket.interrupt();
        return;
      case '/cost':
        this.emit(
          'notice',
          `spent $${this.session.cost_usd.toFixed(2)} of $${this.session.budget_usd.toFixed(2)} · ${this.session.turns} turns`,
        );
        return;
      case '/tonight':
        await this.api.post(`/v1/sessions/${this.session.id}/tonight`);
        this.emit('notice', 'queued for tonight; it will continue then');
        this.end('tonight');
        return;
      case '/detach':
      case '/quit':
      case '/exit':
        this.end('detached');
        return;
      case '/help':
        this.emit('notice', 'commands: /go /plan /stop /tonight /cost /detach');
        return;
      default:
        this.emit('notice', `unknown command ${cmd}; try /help`);
    }
  }

  interrupt(): void {
    this.socket.interrupt();
  }

  /** Leave: close our connection only. The session keeps running on the host. */
  end(reason: 'detached' | 'revoked' | 'tonight'): void {
    if (this.ended) return;
    this.ended = true;
    this.socket.close();
    this.emit('end', reason);
  }
}
