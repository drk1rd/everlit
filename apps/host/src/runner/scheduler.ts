import { nextTimeInZone, slotStates, startOfDayInZone } from '@everlit/core';
import type { Store } from '@everlit/store';
import type { Bus } from '../bus.js';
import type { Logger } from '../logger.js';
import type { SessionRunner } from './runner.js';

/**
 * Starts queued sessions in queue_position order while slots are free
 * (max_parallel_sessions), honours start_after ("tonight"), and stops new starts once the
 * daily spend cap is reached.
 */
export class Scheduler {
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private again = false;
  private onSlotFreed = () => this.kick();
  private stopped = true;

  constructor(
    private store: Store,
    private runner: SessionRunner,
    private bus: Bus,
    private logger: Logger,
    private now: () => Date = () => new Date(),
  ) {}

  start(intervalMs = 15_000): void {
    this.stopped = false;
    this.bus.on('slot_freed', this.onSlotFreed);
    this.timer = setInterval(() => this.kick(), intervalMs);
    this.timer.unref?.();
    this.kick();
  }

  stop(): void {
    this.stopped = true;
    this.bus.off('slot_freed', this.onSlotFreed);
    if (this.timer) clearInterval(this.timer);
  }

  /** Ask for a tick soon; ticks never overlap. */
  kick(): void {
    // Kicks that arrive after stop() (e.g. from sessions still settling) are dropped.
    setImmediate(() => {
      if (!this.stopped) void this.tick();
    });
  }

  /** When "tonight" starts, as a UTC ISO string. */
  tonight(from: Date = this.now()): string {
    const s = this.store.settings.get();
    return nextTimeInZone(s.queue.tonight_starts_at, s.report.timezone, from).toISOString();
  }

  /** Whether today's spend has reached the daily cap. */
  capReached(): boolean {
    const s = this.store.settings.get();
    const cap = s.runner.daily_spend_cap_usd;
    if (!cap) return false;
    const since = startOfDayInZone(this.now(), s.report.timezone).toISOString();
    return this.store.sessions.spendSince(since) >= cap;
  }

  /** Start as many startable sessions as there are free slots. Returns the ids started. */
  async tick(): Promise<string[]> {
    if (this.ticking) {
      this.again = true;
      return [];
    }
    this.ticking = true;
    const started: string[] = [];
    try {
      const settings = this.store.settings.get();
      if (this.capReached()) return started;
      const busy = this.store.sessions.countInStates(slotStates);
      let free = settings.runner.max_parallel_sessions - busy;
      if (free <= 0) return started;
      for (const s of this.store.sessions.startable(this.now().toISOString())) {
        if (free <= 0) break;
        try {
          // start() moves the session to `starting` synchronously; booting continues async.
          void this.runner
            .start(s.id)
            .catch((err) => this.logger.error({ err, sessionId: s.id }, 'start failed'));
          started.push(s.id);
          free--;
        } catch (err) {
          this.logger.warn({ err, sessionId: s.id }, 'could not start session');
        }
      }
      return started;
    } finally {
      this.ticking = false;
      if (this.again) {
        this.again = false;
        this.kick();
      }
    }
  }
}
