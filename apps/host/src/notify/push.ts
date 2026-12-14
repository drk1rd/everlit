import { generateVAPIDKeys, sendNotification, WebPushError } from 'web-push';
import type { Store } from '@everlit/store';
import type { Bus, Notification } from '../bus.js';
import type { Logger } from '../logger.js';

interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

export interface BrowserSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/**
 * Web push to every subscribed browser (and home-screen app) when a session needs approval,
 * asks a question, waits on the laptop, finishes or fails, and when the report is ready.
 * Push goes outbound from the host to the browser vendor's push service; nothing is exposed.
 */
export class PushNotifier {
  private vapid: VapidKeys;

  constructor(
    private store: Store,
    private logger: Logger,
    /** VAPID subject: the dashboard URL. */
    private subject: string,
    /** Send function (tests replace it). */
    private send: typeof sendNotification = sendNotification,
  ) {
    let keys = store.settings.getRaw<VapidKeys>('vapid_keys');
    if (!keys) {
      keys = generateVAPIDKeys();
      store.settings.setRaw('vapid_keys', keys);
    }
    this.vapid = keys;
  }

  get publicKey(): string {
    return this.vapid.publicKey;
  }

  attach(bus: Bus): void {
    bus.on('notify', (n) => void this.notify(n));
  }

  subscribe(deviceId: string, sub: BrowserSubscription): void {
    this.store.push.upsert(deviceId, sub.endpoint, sub.keys);
  }

  unsubscribe(endpoint: string): void {
    this.store.push.removeEndpoint(endpoint);
  }

  async notify(n: Notification): Promise<number> {
    const subs = this.store.push.active();
    const payload = JSON.stringify({
      title: n.title,
      body: n.body,
      url: n.url ?? '/',
      kind: n.kind,
      tag: n.session_id ?? n.kind,
    });
    let sent = 0;
    await Promise.all(
      subs.map(async (s) => {
        try {
          await this.send(
            { endpoint: s.endpoint, keys: JSON.parse(s.keys_json) as BrowserSubscription['keys'] },
            payload,
            {
              vapidDetails: {
                subject: this.subject,
                publicKey: this.vapid.publicKey,
                privateKey: this.vapid.privateKey,
              },
              TTL: 6 * 3600,
              urgency: n.kind === 'approval' || n.kind === 'question' ? 'high' : 'normal',
            },
          );
          sent++;
        } catch (err) {
          const code = err instanceof WebPushError ? err.statusCode : 0;
          if (code === 404 || code === 410) this.store.push.removeEndpoint(s.endpoint);
          else this.logger.warn({ err: (err as Error).message, code }, 'web push failed');
        }
      }),
    );
    return sent;
  }
}
