import fs from 'node:fs';
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z, ZodError } from 'zod';
import {
  AuthError,
  EverlitError,
  formatZodError,
  NotFoundError,
  parseYamlText,
  policySchema,
  settingsSchema,
  EVERLIT_VERSION,
} from '@everlit/core';
import {
  bulkApprovalsBodySchema,
  createSessionBodySchema,
  decideApprovalBodySchema,
  importRepoBodySchema,
  listSessionsQuerySchema,
  pairBodySchema,
  pairingCodeBodySchema,
  passkeySetupOptionsSchema,
  passkeyVerifySchema,
  passwordLoginSchema,
  passwordSetupBeginSchema,
  passwordSetupFinishSchema,
  patchRepoBodySchema,
  putEnvBodySchema,
  putSecretBodySchema,
  editQueuedSessionBodySchema,
  reorderQueueBodySchema,
  retryBodySchema,
  sendMessageBodySchema,
  setModeBodySchema,
  formatLoginCode,
} from '@everlit/protocol';
import type { User } from '@everlit/store';
import { RateLimiter } from '../auth/rate-limit.js';
import { SESSION_DAYS, type Principal } from '../auth/service.js';
import { createFixEnvironmentSession } from '../sessions/create.js';
import { importRepo, removeRepo } from '../services/repos.js';
import { createSessionFromBody, sessionDiff } from '../services/sessions.js';
import { bundleSession } from '../services/pull.js';
import type { HostContext } from './context.js';
import { approvalView, browserName, deviceView, repoView, sessionViewFrom } from './views.js';

export const SESSION_COOKIE = 'everlit_session';

type Env = { Variables: { principal: Principal } };

/** Paths reachable without signing in. */
const PUBLIC = [
  /^\/v1\/health$/,
  /^\/v1\/auth\/(status|setup\/.*|login|passkey\/(options|verify))$/,
  /^\/v1\/devices\/pair$/,
  /^\/v1\/github\/(manifest-callback|installed)$/,
];

async function body<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new EverlitError('bad_json', 'the request body must be JSON');
  }
  return schema.parse(raw);
}

function clientIp(c: Context): string {
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)
    ?.incoming;
  return incoming?.socket?.remoteAddress ?? 'unknown';
}

/** The REST API under /v1. The dashboard uses only this and the WebSocket. */
/**
 * What the public surface (v0.2, reached through Tailscale Funnel) refuses outright: anything for
 * laptops and devices, first-run owner setup, GitHub's redirects and dev-server previews. Those
 * stay on the tailnet. Device tokens are refused there too; only a signed-in browser gets in.
 */
const TAILNET_ONLY = [
  /^\/v1\/hands(\/|$)/,
  /^\/v1\/devices\/(pair|pairing-codes)$/,
  /^\/v1\/auth\/setup\//,
  /^\/v1\/github\/(manifest|manifest-callback|installed|token)$/,
  /^\/v1\/sessions\/[^/]+\/(preview|bundle|mirror)/,
];

export type Surface = 'tailnet' | 'public';

/** The public surface's origin: config.public.url, or public_url's host on port 8443. */
export function publicOrigin(config: HostContext['config']): string {
  if (config.public.url) return new URL(config.public.url).origin;
  const u = new URL(config.public_url);
  u.port = '8443';
  return u.origin;
}

export function createApp(ctx: HostContext, surface: Surface = 'tailnet'): Hono<Env> {
  const app = new Hono<Env>();
  const { store, runner, auth } = ctx;
  const signInLimit = new RateLimiter(10, 15 * 60_000);
  const pairLimit = new RateLimiter(10, 15 * 60_000);
  const allowedOrigin =
    surface === 'public' ? publicOrigin(ctx.config) : new URL(ctx.config.public_url).origin;

  app.onError((err, c) => {
    if (err instanceof ZodError) {
      return c.json(
        { error: { code: 'invalid_request', message: formatZodError('request', err) } },
        400,
      );
    }
    if (err instanceof EverlitError) {
      return c.json({ error: { code: err.code, message: err.message } }, err.status as 400);
    }
    ctx.logger.error({ err, path: c.req.path }, 'request failed');
    return c.json(
      { error: { code: 'internal', message: 'something went wrong on the host' } },
      500,
    );
  });

  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'no such route' } }, 404));

  // Authentication, and an origin check for cookie-authenticated writes (CSRF defence in depth
  // on top of SameSite=Strict).
  app.use('/v1/*', async (c, next) => {
    if (surface === 'public' && TAILNET_ONLY.some((re) => re.test(c.req.path)))
      throw new EverlitError('tailnet_only', 'this is only available on your tailnet', 403);
    const authz = c.req.header('authorization');
    const bearer = authz?.startsWith('Bearer ') ? authz.slice(7).trim() : undefined;
    // On the public surface only a browser's sign-in counts, never a device token.
    const principal = auth.resolve(
      surface === 'public' ? undefined : bearer,
      getCookie(c, SESSION_COOKIE),
    );
    if (principal) c.set('principal', principal);
    const isPublic = PUBLIC.some((re) => re.test(c.req.path));
    if (!principal && !isPublic) throw new AuthError();
    if (principal?.via === 'cookie' && !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      const origin = c.req.header('origin');
      if (origin && origin !== allowedOrigin)
        throw new EverlitError('bad_origin', 'cross-origin request refused', 403);
    }
    await next();
  });

  const principal = (c: Context<Env>) => c.get('principal');

  const signIn = (c: Context, user: User, deviceName?: string) => {
    const { token, expiresAt } = auth.createBrowserSession(
      user,
      deviceName ?? browserName(c.req.header('user-agent')),
    );
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      secure: ctx.secureCookies,
      sameSite: 'Strict',
      path: '/',
      maxAge: SESSION_DAYS * 86_400,
      expires: new Date(expiresAt),
    });
    return c.json({ user: { id: user.id, name: user.name } });
  };

  const limited = (limiter: RateLimiter, c: Context) => {
    if (!limiter.hit(clientIp(c)))
      throw new EverlitError('rate_limited', 'too many attempts; wait a few minutes', 429);
  };

  // ---------------------------------------------------------------------------
  // Health, auth
  // ---------------------------------------------------------------------------

  app.get('/v1/health', (c) => c.json({ ok: true, version: EVERLIT_VERSION }));

  app.get('/v1/auth/status', (c) =>
    c.json({
      setup_required: auth.needsSetup(),
      signed_in: !!c.get('principal'),
      passkeys: store.credentials.all('passkey').length > 0,
    }),
  );

  app.post('/v1/auth/setup/password/begin', async (c) => {
    limited(signInLimit, c);
    const b = await body(c, passwordSetupBeginSchema);
    return c.json(await auth.beginPasswordSetup(b.name, b.password));
  });
  app.post('/v1/auth/setup/password/finish', async (c) => {
    limited(signInLimit, c);
    const b = await body(c, passwordSetupFinishSchema);
    return signIn(c, auth.finishPasswordSetup(b.state, b.code));
  });
  app.post('/v1/auth/setup/passkey/options', async (c) => {
    limited(signInLimit, c);
    const b = await body(c, passkeySetupOptionsSchema);
    return c.json(await auth.passkeyRegistrationOptions({ name: b.name }));
  });
  app.post('/v1/auth/setup/passkey/verify', async (c) => {
    limited(signInLimit, c);
    const b = await body(c, passkeyVerifySchema);
    return signIn(c, await auth.passkeyRegistrationVerify(b.state, b.response), b.device_name);
  });
  app.post('/v1/auth/login', async (c) => {
    limited(signInLimit, c);
    const b = await body(c, passwordLoginSchema);
    const user = await auth.loginPassword(b.password, b.code);
    signInLimit.reset(clientIp(c));
    return signIn(c, user, b.device_name);
  });
  app.post('/v1/auth/passkey/options', async (c) => {
    limited(signInLimit, c);
    return c.json(await auth.passkeyLoginOptions());
  });
  app.post('/v1/auth/passkey/verify', async (c) => {
    limited(signInLimit, c);
    const b = await body(c, passkeyVerifySchema);
    return signIn(c, await auth.passkeyLoginVerify(b.state, b.response), b.device_name);
  });
  app.post('/v1/auth/passkeys/options', async (c) => {
    const user = store.users.get(principal(c).userId)!;
    return c.json(await auth.passkeyRegistrationOptions(user));
  });
  app.post('/v1/auth/passkeys/verify', async (c) => {
    const b = await body(c, passkeyVerifySchema);
    await auth.passkeyRegistrationVerify(b.state, b.response);
    return c.json({ ok: true });
  });
  app.post('/v1/auth/logout', (c) => {
    const p = principal(c);
    auth.logout(p);
    ctx.dropDevice(p.deviceId);
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });
  app.get('/v1/me', (c) => {
    const p = principal(c);
    const user = store.users.get(p.userId);
    return c.json({
      user: user && { id: user.id, name: user.name },
      device_id: p.deviceId,
      kind: p.kind,
    });
  });

  // ---------------------------------------------------------------------------
  // Devices
  // ---------------------------------------------------------------------------

  app.post('/v1/devices/pairing-codes', async (c) => {
    const b = await body(c, pairingCodeBodySchema);
    const created = auth.createPairingCode(principal(c).userId, b.kind);
    return c.json({ ...created, login_code: formatLoginCode(created.code, ctx.config.public_url) });
  });
  app.post('/v1/devices/pair', async (c) => {
    limited(pairLimit, c);
    const b = await body(c, pairBodySchema);
    const { device, token } = auth.pair(b.code, b.name);
    return c.json({ device: deviceView(device), token, host_url: ctx.config.public_url });
  });
  app.get('/v1/devices', (c) =>
    c.json({
      devices: store.devices
        .list()
        .map((d) => deviceView(d, d.kind === 'laptop' ? !!ctx.hands?.isOnline(d.id) : undefined)),
    }),
  );
  app.delete('/v1/devices/:id', (c) => {
    const id = c.req.param('id');
    if (!store.devices.get(id)) throw new NotFoundError('device');
    auth.revokeDevice(id);
    ctx.dropDevice(id);
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Agents, settings
  // ---------------------------------------------------------------------------

  app.get('/v1/agents', async (c) => {
    const agents = await Promise.all(
      ctx.agents.list().map(async (a) => {
        const probe = await ctx.agents
          .require(a.id)
          .probe?.()
          .catch((e: Error) => ({ ok: false, message: e.message }));
        return { ...a, status: probe ?? null };
      }),
    );
    return c.json({ agents });
  });

  app.get('/v1/settings', async (c) => {
    // The host clears ANTHROPIC_API_KEY from its own environment at start, so ask the Claude
    // adapter, which holds the key it was given, whether it has one.
    const claude = ctx.agents.get('claude');
    const probe = claude?.probe ? await claude.probe().catch(() => ({ ok: false })) : undefined;
    return c.json({
      settings: store.settings.get(),
      anthropic_key: claude ? probe?.ok === true : null,
      public_url: ctx.config.public_url,
    });
  });
  app.patch('/v1/settings', async (c) => {
    const patch = await body(c, settingsSchema.partial().loose());
    const settings = store.settings.patch(patch as never);
    // A new report time or time zone takes effect for the next report.
    if ('report' in patch) ctx.reports.schedule();
    return c.json({ settings });
  });

  // ---------------------------------------------------------------------------
  // Repos and environments
  // ---------------------------------------------------------------------------

  app.get('/v1/repos', (c) => c.json({ repos: store.repos.list().map((r) => repoView(r, store)) }));
  app.post('/v1/repos', async (c) => {
    const b = await body(c, importRepoBodySchema);
    const repo = await importRepo(ctx, b);
    return c.json({ repo: repoView(repo, store) }, 201);
  });
  app.get('/v1/repos/:id', (c) => {
    const repo = store.repos.require(c.req.param('id'));
    return c.json({ repo: repoView(repo, store) });
  });
  app.patch('/v1/repos/:id', async (c) => {
    const repo = store.repos.require(c.req.param('id'));
    const b = await body(c, patchRepoBodySchema);
    if (b.policy_yaml) parseYamlText(policySchema, b.policy_yaml, 'policy');
    const updated = store.repos.update(repo.id, {
      ...(b.policy_yaml !== undefined ? { policy_yaml: b.policy_yaml } : {}),
      ...(b.memory_md !== undefined ? { memory_md: b.memory_md } : {}),
    });
    return c.json({ repo: repoView(updated, store) });
  });
  app.delete('/v1/repos/:id', async (c) => {
    await removeRepo(ctx, c.req.param('id'));
    return c.json({ ok: true });
  });
  app.get('/v1/repos/:id/env', (c) => {
    const repo = store.repos.require(c.req.param('id'));
    const row = store.environments.get(repo.id);
    let log: string | null = null;
    if (row?.log_ref && c.req.query('log') === '1') {
      try {
        log = fs.readFileSync(row.log_ref, 'utf8').slice(-200_000);
      } catch {
        log = null;
      }
    }
    return c.json({
      environment: row
        ? {
            env_yaml: row.env_yaml,
            source: row.source,
            status: row.status,
            last_check_at: row.last_check_at,
          }
        : null,
      secrets: store.secrets.names(repo.id),
      ...(log !== null ? { log } : {}),
    });
  });
  app.put('/v1/repos/:id/env', async (c) => {
    const repo = store.repos.require(c.req.param('id'));
    const b = await body(c, putEnvBodySchema);
    const row = ctx.env.setFromDashboard(repo.id, b.env_yaml);
    return c.json({
      environment: { env_yaml: row.env_yaml, source: row.source, status: row.status },
    });
  });
  app.post('/v1/repos/:id/env/check', (c) => {
    const repo = store.repos.require(c.req.param('id'));
    void ctx.env
      .prepareRepo(repo)
      .catch((err) =>
        ctx.logger.error({ err, repoId: repo.id }, 'environment check failed to run'),
      );
    return c.json({ ok: true, status: 'preparing' }, 202);
  });
  app.post('/v1/repos/:id/env/fix', (c) => {
    const s = createFixEnvironmentSession(
      store,
      c.req.param('id'),
      ctx.agents.defaultAgentId ?? 'claude',
    );
    ctx.scheduler.kick();
    return c.json({ session: sessionViewFrom(store, s) }, 201);
  });
  app.put('/v1/repos/:id/secrets/:name', async (c) => {
    const repo = store.repos.require(c.req.param('id'));
    const b = await body(c, putSecretBodySchema);
    ctx.env.setSecret(repo.id, c.req.param('name'), b.value);
    return c.json({ ok: true });
  });
  app.delete('/v1/repos/:id/secrets/:name', (c) => {
    const repo = store.repos.require(c.req.param('id'));
    if (!ctx.env.removeSecret(repo.id, c.req.param('name'))) throw new NotFoundError('secret');
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Sessions
  // ---------------------------------------------------------------------------

  app.post('/v1/sessions', async (c) => {
    const b = await body(c, createSessionBodySchema);
    const s = createSessionFromBody(ctx, b);
    return c.json({ session: sessionViewFrom(store, s) }, 201);
  });
  app.get('/v1/sessions', (c) => {
    const q = listSessionsQuerySchema.parse(c.req.query());
    const sessions = store.sessions.list({
      ...(q.repo_id ? { repo_id: q.repo_id } : {}),
      ...(q.state ? { states: q.state } : {}),
      ...(q.limit ? { limit: q.limit } : {}),
    });
    return c.json({ sessions: sessions.map((s) => sessionViewFrom(store, s)) });
  });
  const findSession = (c: Context) => {
    const s = store.sessions.find(c.req.param('id') ?? '');
    if (!s) throw new NotFoundError('session');
    return s;
  };
  app.get('/v1/sessions/:id', (c) => {
    const s = findSession(c);
    return c.json({
      session: sessionViewFrom(store, s),
      approvals: store.approvals.pending(s.id).map(approvalView),
      last_seq: store.events.lastSeq(s.id),
      ports: store.ports.get('session', s.id) ?? null,
      mirror: ctx.mirrors.get(s.id) ?? null,
    });
  });
  app.get('/v1/sessions/:id/events', (c) => {
    const s = findSession(c);
    const from = z.coerce.number().int().min(0).default(0).parse(c.req.query('from_seq'));
    return c.json({ events: store.events.since(s.id, from) });
  });
  app.get('/v1/sessions/:id/diff', async (c) => c.json(await sessionDiff(ctx, findSession(c))));
  /** Where a laptop mirrors this session's files from (Mutagen over Tailscale SSH). */
  app.get('/v1/sessions/:id/mirror', (c) => {
    const s = findSession(c);
    const repo = store.repos.require(s.repo_id);
    if (!s.worktree_path || !fs.existsSync(s.worktree_path)) {
      throw new EverlitError(
        'no_worktree',
        `${s.name} has no working tree on the host (it has not started, or it has ended)`,
        409,
      );
    }
    const local = ctx.config.listen === 'localhost';
    return c.json({
      session_id: s.id,
      name: `everlit-${s.name}`,
      repo: repo.full_name,
      state: s.state,
      path: s.worktree_path,
      // On a development host (loopback) the laptop and host are the same machine.
      ssh: local
        ? null
        : `${ctx.config.mirror.ssh_user}@${ctx.config.mirror.ssh_host ?? new URL(ctx.config.public_url).hostname}`,
      ignores: ['.git', 'node_modules', '.venv', 'target', '.next', 'dist', '.turbo', '.cache'],
    });
  });
  /** A cheap check for laptops whose mirror has not changed: is the session still going? */
  app.get('/v1/sessions/:id/mirror/status', (c) => c.json({ state: findSession(c).state }));
  /** The laptop reports its mirror's state; new conflicts are noted on the session. */
  app.post('/v1/sessions/:id/mirror/status', async (c) => {
    const s = findSession(c);
    const b = await body(
      c,
      z.object({
        status: z.string().max(100),
        conflicts: z
          .array(
            z.object({
              path: z.string().max(4096),
              laptop: z.string().max(50),
              host: z.string().max(50),
            }),
          )
          .max(500),
      }),
    );
    const before = new Set((ctx.mirrors.get(s.id)?.conflicts ?? []).map((x) => x.path));
    ctx.mirrors.set(s.id, {
      ...b,
      device_id: principal(c).deviceId,
      updated_at: new Date().toISOString(),
    });
    const fresh = b.conflicts.filter((x) => !before.has(x.path));
    if (fresh.length) {
      runner.record(s.id, {
        type: 'notice',
        level: 'warning',
        text: `Mirror conflict: ${fresh.map((x) => x.path).join(', ')} changed on both the laptop and the host. Keep one version in the mirror folder to resolve it.`,
      });
    }
    ctx.bus.emit('session_update', store.sessions.require(s.id));
    return c.json({ state: store.sessions.require(s.id).state });
  });
  /** A git bundle of the session's branch (plus uncommitted work as a snapshot) for everlit pull. */
  app.get('/v1/sessions/:id/bundle', async (c) => {
    const s = findSession(c);
    const repo = store.repos.require(s.repo_id);
    const have = c.req.query('have');
    const b = await bundleSession(
      repo,
      s,
      have && /^[0-9a-f]{7,64}$/.test(have) ? have : undefined,
    );
    try {
      const data = fs.readFileSync(b.file);
      return c.body(data, 200, {
        'content-type': 'application/x-git-bundle',
        'x-everlit-head': b.head,
        'x-everlit-branch': s.branch,
        'x-everlit-snapshot': b.snapshot ? '1' : '0',
      });
    } finally {
      b.cleanup();
    }
  });
  app.get('/v1/sessions/:id/hands', (c) =>
    c.json({ calls: store.handsCalls.forSession(findSession(c).id) }),
  );
  app.post('/v1/sessions/:id/messages', async (c) => {
    const s = findSession(c);
    const b = await body(c, sendMessageBodySchema);
    await runner.send(s.id, b.text, principal(c).kind === 'laptop' ? 'cli' : 'dashboard');
    return c.json({ ok: true });
  });
  app.post('/v1/sessions/:id/interrupt', async (c) => {
    await runner.interrupt(findSession(c).id, principal(c).kind === 'laptop' ? 'cli' : 'dashboard');
    return c.json({ ok: true });
  });
  app.post('/v1/sessions/:id/mode', async (c) => {
    const b = await body(c, setModeBodySchema);
    await runner.setMode(findSession(c).id, b.mode, 'api');
    return c.json({ ok: true });
  });
  app.post('/v1/sessions/:id/cancel', async (c) => {
    await runner.cancel(
      findSession(c).id,
      principal(c).kind === 'laptop' ? 'the CLI' : 'the dashboard',
    );
    return c.json({ ok: true });
  });
  app.post('/v1/sessions/:id/retry', async (c) => {
    const b = await body(c, retryBodySchema);
    await runner.retry(findSession(c).id, b.message, 'dashboard');
    return c.json({ ok: true });
  });
  app.post('/v1/sessions/:id/tonight', async (c) => {
    await runner.deferTo(findSession(c).id, ctx.scheduler.tonight());
    return c.json({ ok: true });
  });
  app.patch('/v1/sessions/:id', async (c) => {
    const s = findSession(c);
    if (s.state !== 'queued')
      throw new EverlitError(
        'not_queued',
        'only sessions that have not started can be edited',
        409,
      );
    const b = await body(c, editQueuedSessionBodySchema);
    store.sessions.update(s.id, {
      ...(b.prompt !== undefined ? { prompt: b.prompt } : {}),
      ...(b.mode !== undefined ? { mode: b.mode } : {}),
      ...(b.budget_usd !== undefined ? { budget_usd: b.budget_usd } : {}),
      ...(b.max_turns !== undefined ? { max_turns: b.max_turns } : {}),
      ...(b.start === undefined
        ? {}
        : {
            start_after:
              b.start === 'now' ? null : b.start === 'tonight' ? ctx.scheduler.tonight() : b.start,
          }),
    });
    ctx.scheduler.kick();
    return c.json({ session: sessionViewFrom(store, store.sessions.find(s.id)!) });
  });
  app.post('/v1/sessions/:id/run-now', (c) => {
    const s = findSession(c);
    if (s.state !== 'queued')
      throw new EverlitError('not_queued', 'only queued sessions can be started now', 409);
    store.sessions.update(s.id, {
      start_after: null,
      queue_position: store.sessions.frontOfQueue(),
    });
    ctx.scheduler.kick();
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Queue, approvals, reports
  // ---------------------------------------------------------------------------

  app.get('/v1/queue', (c) =>
    c.json({ sessions: store.sessions.queue().map((s) => sessionViewFrom(store, s)) }),
  );
  app.patch('/v1/queue', async (c) => {
    const b = await body(c, reorderQueueBodySchema);
    store.sessions.reorder(b.order);
    ctx.scheduler.kick();
    return c.json({ sessions: store.sessions.queue().map((s) => sessionViewFrom(store, s)) });
  });

  app.get('/v1/approvals', (c) =>
    c.json({ approvals: store.approvals.pending().map(approvalView) }),
  );
  app.post('/v1/approvals/:id', async (c) => {
    const b = await body(c, decideApprovalBodySchema);
    const id = c.req.param('id');
    if (!store.approvals.get(id)) throw new NotFoundError('approval');
    const ok = runner.decideApproval(
      id,
      b.decision,
      principal(c).kind === 'laptop' ? 'cli' : 'dashboard',
    );
    if (!ok) throw new EverlitError('already_decided', 'this approval was already answered', 409);
    return c.json({ ok: true });
  });
  app.post('/v1/approvals', async (c) => {
    const b = await body(c, bulkApprovalsBodySchema);
    const via = principal(c).kind === 'laptop' ? 'cli' : 'dashboard';
    const decided = b.ids.filter((id) => runner.decideApproval(id, b.decision, via));
    return c.json({ decided });
  });

  // ---------------------------------------------------------------------------
  // GitHub
  // ---------------------------------------------------------------------------

  /**
   * GitHub sends the browser back here from github.com. A SameSite=Strict cookie is not sent on
   * that cross-site navigation, so these pages are authorized by the flow's one-time state and
   * end with a same-site navigation (which does carry the cookie) back into the dashboard.
   */
  const continuePage = (c: Context, title: string, href: string) =>
    c.html(
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>` +
        `<body style="background:#0a0a0a;color:#e5e5e5;font:16px system-ui;padding:2rem"><p>${title}</p>` +
        `<p><a style="color:#fbbf24" href="${href}">Continue</a></p><script>location.replace(${JSON.stringify(href)})</script></body>`,
    );
  const githubError = (c: Context, err: unknown) =>
    continuePage(c, `GitHub: ${(err as Error).message.replace(/[<>&]/g, '')}`, '/settings');

  const manifestCallback = async (c: Context) => {
    try {
      const url = await ctx.github.finishManifest(
        c.req.query('code') ?? '',
        c.req.query('state') ?? '',
      );
      return c.redirect(url, 302);
    } catch (err) {
      return githubError(c, err);
    }
  };
  const installedCallback = async (c: Context) => {
    try {
      const id = z.coerce.number().int().positive().parse(c.req.query('installation_id'));
      const inst = await ctx.github.installed(id, c.req.query('state'));
      return continuePage(c, `GitHub connected for ${inst.account_login}.`, '/repos?github=1');
    } catch (err) {
      return githubError(c, err);
    }
  };
  app.get('/github/manifest-callback', manifestCallback);
  app.get('/github/installed', installedCallback);
  app.get('/v1/github/manifest-callback', manifestCallback);
  app.get('/v1/github/installed', installedCallback);

  app.get('/v1/github', (c) => c.json(ctx.github.status()));
  app.post('/v1/github/manifest', async (c) => {
    const b = await body(
      c,
      z.object({
        org: z
          .string()
          .trim()
          .regex(/^[\w.-]+$/)
          .optional(),
      }),
    );
    return c.json(ctx.github.startManifest(b.org));
  });
  app.get('/v1/github/repos', async (c) => c.json({ repos: await ctx.github.listRepos() }));
  app.post('/v1/github/token', async (c) => {
    const b = await body(c, z.object({ token: z.string().trim().min(20) }));
    try {
      const inst = await ctx.github.connectToken(b.token);
      return c.json({ ok: true, account: inst.account_login });
    } catch (err) {
      throw new EverlitError(
        'github_token',
        `GitHub refused that token: ${(err as Error).message}`,
        400,
      );
    }
  });
  app.delete('/v1/github', (c) => {
    ctx.github.disconnect();
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Web push and previews
  // ---------------------------------------------------------------------------

  app.get('/v1/push/key', (c) => c.json({ public_key: ctx.push.publicKey }));
  app.post('/v1/push/subscribe', async (c) => {
    const b = await body(
      c,
      z.object({
        endpoint: z.url(),
        keys: z.object({ p256dh: z.string().min(1), auth: z.string().min(1) }),
      }),
    );
    ctx.push.subscribe(principal(c).deviceId, b);
    return c.json({ ok: true });
  });
  app.post('/v1/push/unsubscribe', async (c) => {
    const b = await body(c, z.object({ endpoint: z.url() }));
    ctx.push.unsubscribe(b.endpoint);
    return c.json({ ok: true });
  });
  app.post('/v1/push/test', async (c) => {
    const sent = await ctx.push.notify({
      kind: 'done',
      title: 'Everlit',
      body: 'Notifications work.',
      url: '/',
    });
    return c.json({ sent });
  });
  app.post('/v1/sessions/:id/preview/:port', async (c) => {
    const s = findSession(c);
    if (!ctx.preview)
      throw new EverlitError('preview_unavailable', 'previews are not available yet', 503);
    const port = z.coerce.number().int().min(1).max(65535).parse(c.req.param('port'));
    try {
      return c.json({ url: await ctx.preview.link(s.id, port) });
    } catch (err) {
      throw new EverlitError('preview_refused', (err as Error).message, 400);
    }
  });

  app.get('/v1/reports', (c) => c.json({ reports: store.reports.list() }));
  app.post('/v1/reports/send', async (c) => c.json({ report: await ctx.reports.sendNow() }));

  // Telegram (optional; needs TELEGRAM_BOT_TOKEN on the host)
  app.get('/v1/telegram', (c) =>
    c.json(ctx.telegram?.status() ?? { configured: false, linked: false, bot: null }),
  );
  app.post('/v1/telegram/link', (c) => {
    if (!ctx.telegram)
      throw new EverlitError(
        'telegram_off',
        'Set TELEGRAM_BOT_TOKEN in /etc/everlit/everlit.env and restart the host to use Telegram.',
        409,
      );
    return c.json(ctx.telegram.createLinkCode());
  });
  app.delete('/v1/telegram', (c) => {
    ctx.telegram?.unlink();
    return c.json({ ok: true });
  });
  app.get('/v1/reports/latest', (c) => c.json({ report: store.reports.latest() ?? null }));

  return app;
}
