import { EventEmitter } from 'node:events';
import type { StoredEvent } from '@everlit/core';
import type { Approval, Session } from '@everlit/store';

export interface BusEvents {
  /** A session event (stored, or live-only such as text_delta). */
  event: [StoredEvent];
  session_update: [Session];
  approval_request: [Approval];
  approval_decided: [Approval];
  /** A runner slot may have opened up; the scheduler should look at the queue. */
  slot_freed: [];
  /** Something a person should hear about (push, Telegram). */
  notify: [Notification];
  /** A laptop's hands connection came up or went down. */
  notify_internal_laptop: [deviceId: string, online: boolean];
}

export interface Notification {
  kind: 'approval' | 'question' | 'laptop' | 'done' | 'failed' | 'report';
  session_id?: string;
  title: string;
  body: string;
  url?: string;
}

/** In-process pub/sub between the runner and everything that fans out (sockets, push, bot). */
export class Bus extends EventEmitter<BusEvents> {
  constructor() {
    super();
    this.setMaxListeners(0);
  }
}
