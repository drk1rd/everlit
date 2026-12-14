import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { deriveKey, exec, type HostConfig, type HostSecrets } from '@everlit/core';
import type { AgentAdapter, AgentRegistry } from '@everlit/agent';
import { defaultRuntimeProvider, type RuntimeProvider } from '@everlit/env';
import { Store } from '@everlit/store';
import { buildAgentRegistry, claudeBuiltin, handsMcpLauncher } from './agents.js';
import { SessionContainers } from './env/containers.js';
import { claudeCodeRuntimeDirs } from '@everlit/adapter-claude';
import { GITHUB, GithubService, type GithubEndpoints } from './github/service.js';
import { publishSession } from './github/publish.js';
import { GithubPoller } from './github/poller.js';
import { AuthService } from './auth/service.js';
import { Bus } from './bus.js';
import { DockerCompose, type ServiceRunner } from './env/docker.js';
import { EnvironmentManager } from './env/manager.js';
import { createApp, publicOrigin } from './http/app.js';
import { HandsHub } from './hands/hub.js';
import { ReportScheduler } from './report/report.js';
import { TelegramBot } from './telegram/bot.js';
import { PreviewProxy } from './notify/preview.js';
import { PushNotifier } from './notify/push.js';
import type { HostContext } from './http/context.js';
import { SocketHub } from './http/sockets.js';
import type { Logger } from './logger.js';
import { SessionRunner, type HandsBridge } from './runner/runner.js';
import { Scheduler } from './runner/scheduler.js';
import { Worktrees } from './runner/worktrees.js';
import { sessionHooks } from './sessions/hooks.js';

export interface BuildHostOptions {
  config: HostConfig;
  secrets: HostSecrets;
  logger: Logger;
  /** Directory of config.yaml (agent plugin paths are relative to it). */
  configDir: string;
  /** Register the scripted fake agent (development and tests). */
  includeFake?: boolean;
  /** Replace the built-in agents (tests). */
  builtins?: AgentAdapter[];
  runtimes?: RuntimeProvider;
  services?: ServiceRunner;
  /** v0.2 session containers; false turns isolation off (tests). Default: Docker. */
  containers?: SessionContainers | false;
  hands?: HandsBridge;
  /** The built dashboard to serve at /. */
  webDir?: string;
  /** Telegram Bot API base (tests point it at a fake). */
  telegramApiRoot?: string;
  /** Clock for the report schedule (tests). */
  now?: () => Date;
  /** How long a laptop step waits for the laptop (tests). Default 24 h. */
  handsHoldMs?: number;
  /** Address preview listeners bind (default: the address the host listens on). */
  previewBind?: string;
  /** Replace the web push sender (tests). */
  pushSend?: ConstructorParameters<typeof PushNotifier>[3];
  /** Approval/idle timeout override (tests). */
  timeoutMs?: () => number;
  /** GitHub endpoints (tests point these at a fake GitHub). */
  github?: GithubEndpoints;
  /** Poll GitHub every this many ms (PRs; issues every 5th poll). 0 disables. Default 60 s. */
  githubPollMs?: number;
}

export interface Host {
  ctx: HostContext;
  poller: GithubPoller;
  agents: AgentRegistry;
  hub: SocketHub;
  app: ReturnType<typeof createApp>;
  /** Start serving; resolves to the URL it listens on. */
  start(opts?: { hostname?: string; port?: number; publicPort?: number }): Promise<string>;
  stop(): Promise<void>;
}

/** Find the address to bind: the Tailscale IP, loopback in development, or an explicit IP. */
export async function resolveListenAddress(listen: HostConfig['listen']): Promise<string> {
  if (listen === 'localhost') return '127.0.0.1';
  if (listen !== 'tailscale') return listen;
  const r = await exec('tailscale', ['ip', '-4'], { check: false, timeoutMs: 10_000 }).catch(
    () => null,
  );
  const ip = r?.code === 0 ? r.stdout.split('\n')[0]?.trim() : undefined;
  if (!ip) {
    throw new Error(
      'Tailscale is not up on this server (`tailscale ip -4` gave no address). Run `tailscale up`, or set listen: localhost for development.',
    );
  }
  return ip;
}

/** Build every part of the host and wire them together. */
export async function buildHost(o: BuildHostOptions): Promise<Host> {
  const { config, logger } = o;
  fs.mkdirSync(config.data_dir, { recursive: true });
  const store = Store.open(path.join(config.data_dir, 'everlit.db'));
  const secretKey = deriveKey(o.secrets.EVERLIT_SECRET_KEY);
  const bus = new Bus();
  const worktrees = new Worktrees(config.data_dir);
  const github = new GithubService(
    store,
    secretKey,
    config.public_url,
    logger.child({ part: 'github' }),
    o.github ?? GITHUB,
  );
  worktrees.setAuth((repo) => github.gitAuth(repo));
  const env = new EnvironmentManager({
    store,
    worktrees,
    logger: logger.child({ part: 'env' }),
    dataDir: config.data_dir,
    secretKey,
    runtimes: o.runtimes ?? (await defaultRuntimeProvider()),
    services: o.services ?? new DockerCompose(),
    // v0.2: isolated sessions run in containers, with the host's Claude Code binary and the
    // laptop-tools bridge mounted read-only and the agent's state read-write.
    ...(o.containers === false
      ? {}
      : {
          containers:
            o.containers ??
            new SessionContainers((line) => logger.info({ part: 'containers' }, line)),
          containerMounts: {
            readOnly: [...claudeCodeRuntimeDirs(), path.dirname(handsMcpLauncher().args[0]!)],
            readWrite: [path.join(config.data_dir, 'claude')],
          },
        }),
  });
  const agents = await buildAgentRegistry({
    config,
    configDir: o.configDir,
    logger: logger.child({ part: 'agents' }),
    builtins: o.builtins ?? [claudeBuiltin(config, o.secrets.ANTHROPIC_API_KEY, logger)],
    includeFake: o.includeFake ?? false,
  });
  const hands = o.hands ?? new HandsHub(store, bus, logger.child({ part: 'hands' }), o.handsHoldMs);
  const runnerRef: { runner?: SessionRunner } = {};
  const runner = new SessionRunner({
    store,
    bus,
    adapters: agents,
    worktrees,
    logger: logger.child({ part: 'runner' }),
    hands,
    handsMcp: handsMcpLauncher(),
    hooks: sessionHooks({
      store,
      worktrees,
      logger,
      prepare: (s, r, wt) => env.prepareSession(s, r, wt),
      ended: (s) => env.endSession(s.id),
      publish: (s, r) =>
        publishSession(
          { store, worktrees, github, logger, record: (id, b) => runnerRef.runner?.record(id, b) },
          s,
          r,
        ),
    }),
    ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
  });
  runnerRef.runner = runner;
  const scheduler = new Scheduler(store, runner, bus, logger.child({ part: 'scheduler' }));
  const origin = new URL(config.public_url);
  const auth = new AuthService(store, {
    origin: origin.origin,
    rpID: origin.hostname,
    secretKey,
    ...(config.public.enabled ? { extraOrigins: [publicOrigin(config)] } : {}),
  });

  // The hub needs the context, and the context closes the hub's sockets on revocation.
  const holder: { hub?: SocketHub } = {};
  const push = new PushNotifier(
    store,
    logger.child({ part: 'push' }),
    config.public_url,
    o.pushSend,
  );
  push.attach(bus);
  const ctx: HostContext = {
    config,
    store,
    bus,
    runner,
    scheduler,
    agents,
    env,
    worktrees,
    auth,
    logger,
    secureCookies: origin.protocol === 'https:',
    push,
    github,
    hands: hands instanceof HandsHub ? hands : undefined,
    mirrors: new Map(),
    reports: new ReportScheduler(
      store,
      bus,
      config.public_url,
      logger.child({ part: 'report' }),
      o.now,
    ),
    telegram: undefined,
    dropDevice: (id) => holder.hub?.dropDevice(id),
  };
  if (o.secrets.TELEGRAM_BOT_TOKEN) {
    ctx.telegram = new TelegramBot(
      o.secrets.TELEGRAM_BOT_TOKEN,
      ctx,
      () => ctx.reports.sendNow(),
      o.telegramApiRoot,
    );
    const bot = ctx.telegram;
    ctx.reports.addSender((r) => bot.sendReport(r));
  }
  const hub = new SocketHub(ctx);
  holder.hub = hub;
  if (hands instanceof HandsHub) hub.setHandsHandler(hands.accept);
  const app = createApp(ctx);
  // v0.2: the restricted copy for the public internet, when it is turned on.
  const publicApp = config.public.enabled ? createApp(ctx, 'public') : undefined;
  let publicServer: Server | undefined;
  const poller = new GithubPoller(ctx);

  if (o.webDir && fs.existsSync(path.join(o.webDir, 'index.html'))) {
    const root = path.relative(process.cwd(), o.webDir) || '.';
    const index = fs.readFileSync(path.join(o.webDir, 'index.html'), 'utf8');
    // Both surfaces serve the dashboard. Client-side routes (/sessions/abc) get the app shell.
    for (const a of publicApp ? [app, publicApp] : [app]) {
      a.use('/*', serveStatic({ root }));
      a.get('*', (c) => (c.req.path.startsWith('/v1/') ? c.notFound() : c.html(index)));
    }
  }

  let server: Server | undefined;
  return {
    ctx,
    poller,
    agents,
    hub,
    app,
    async start(opts = {}) {
      const hostname = opts.hostname ?? (await resolveListenAddress(config.listen));
      const port = opts.port ?? config.port;
      // Dev servers listen on 127.0.0.1, so previews take another address on the same port: the
      // Tailscale IP in production (reachable from your phone), ::1 on a development machine.
      const bind = config.preview.bind;
      let previewBind = o.previewBind;
      if (!previewBind) {
        if (bind === 'loopback') previewBind = '::1';
        else if (bind === 'tailscale') {
          previewBind = await resolveListenAddress('tailscale').catch((err: Error) => {
            logger.warn({ err: err.message }, 'previews fall back to loopback');
            return '::1';
          });
        } else if (bind === 'auto') previewBind = config.listen === 'tailscale' ? hostname : '::1';
        else previewBind = bind;
      }
      const preview = new PreviewProxy(
        store,
        logger.child({ part: 'preview' }),
        previewBind,
        previewBind === '::1' ? '[::1]' : origin.hostname,
      );
      ctx.preview = preview;
      // Close preview listeners when their sessions end.
      bus.on('session_update', (s) => {
        if (['merged', 'closed', 'cancelled'].includes(s.state)) preview.sweep();
      });
      const requeued = runner.recover();
      if (requeued.length)
        logger.info({ sessions: requeued.length }, 'resuming sessions after restart');
      scheduler.start();
      ctx.reports.start();
      if (ctx.telegram) {
        await ctx.telegram
          .start()
          .catch((err: Error) =>
            logger.warn(
              { err: err.message },
              'Telegram bot could not start; check TELEGRAM_BOT_TOKEN',
            ),
          );
      }
      if ((o.githubPollMs ?? 60_000) > 0) poller.start(o.githubPollMs ?? 60_000);
      return new Promise<string>((resolve) => {
        server = serve({ fetch: app.fetch, hostname, port }, (info) => {
          resolve(
            `http://${info.address.includes(':') ? `[${info.address}]` : info.address}:${info.port}`,
          );
        }) as Server;
        server.on('upgrade', (req, socket, head) => hub.handleUpgrade(req, socket, head));
        if (publicApp) {
          // Loopback only: Tailscale Funnel is what publishes it.
          publicServer = serve({
            fetch: publicApp.fetch,
            hostname: '127.0.0.1',
            port: opts.publicPort ?? config.public.port,
          }) as Server;
          publicServer.on('upgrade', (req, socket, head) =>
            hub.handleUpgrade(req, socket, head, 'public'),
          );
          logger.info(
            { url: publicOrigin(config), port: opts.publicPort ?? config.public.port },
            'public dashboard on (through Tailscale Funnel)',
          );
        }
      });
    },
    async stop() {
      scheduler.stop();
      poller.stop();
      ctx.reports.stop();
      await ctx.telegram?.stop();
      if (hands instanceof HandsHub) hands.close();
      ctx.preview?.close();
      hub.close();
      await new Promise<void>((r) => (publicServer ? publicServer.close(() => r()) : r()));
      publicServer?.closeAllConnections?.();
      await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
      server?.closeAllConnections?.();
      await runner.shutdown();
      await agents.disposeAll();
      store.close();
    },
  };
}
export { createLogger, silentLogger } from './logger.js';
