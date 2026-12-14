import type { HostConfig } from '@everlit/core';
import type { AgentRegistry } from '@everlit/agent';
import type { Store } from '@everlit/store';
import type { AuthService } from '../auth/service.js';
import type { Bus } from '../bus.js';
import type { EnvironmentManager } from '../env/manager.js';
import type { GithubService } from '../github/service.js';
import type { Logger } from '../logger.js';
import type { HandsHub } from '../hands/hub.js';
import type { ReportScheduler } from '../report/report.js';
import type { TelegramBot } from '../telegram/bot.js';
import type { PreviewProxy } from '../notify/preview.js';
import type { PushNotifier } from '../notify/push.js';

export interface MirrorStatus {
  status: string;
  conflicts: { path: string; laptop: string; host: string }[];
  device_id: string;
  updated_at: string;
}
import type { SessionRunner } from '../runner/runner.js';
import type { Scheduler } from '../runner/scheduler.js';
import type { Worktrees } from '../runner/worktrees.js';

/** Everything the API and sockets need, built once at startup. */
export interface HostContext {
  config: HostConfig;
  store: Store;
  bus: Bus;
  runner: SessionRunner;
  scheduler: Scheduler;
  agents: AgentRegistry;
  env: EnvironmentManager;
  worktrees: Worktrees;
  auth: AuthService;
  logger: Logger;
  /** Cookies get the Secure flag (false only for plain-http development). */
  secureCookies: boolean;
  push: PushNotifier;
  github: GithubService;
  /** Laptop connections (undefined when a test replaces the bridge). */
  hands: HandsHub | undefined;
  /** Set once the host is listening (it binds the host's own address). */
  preview?: PreviewProxy;
  reports: ReportScheduler;
  /** Undefined when TELEGRAM_BOT_TOKEN is not set. */
  telegram: TelegramBot | undefined;
  /** Latest mirror state reported by laptops, per session. */
  mirrors: Map<string, MirrorStatus>;
  /** Closes every open socket of a device (called on revocation). */
  dropDevice(deviceId: string): void;
}
