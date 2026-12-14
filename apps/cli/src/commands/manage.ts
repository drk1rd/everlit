import os from 'node:os';
import { parseLoginCode, type SessionView } from '@everlit/protocol';
import { ApiClient } from '../api.js';
import { SessionController } from '../controller.js';
import { readDevice, writeDevice, deviceFilePath } from '../device.js';
import { findProject } from '../git.js';
import { CliError, colors, out, type Io } from '../io.js';
import { checkTailscale, connected } from '../net.js';
import { renderEvent, stateLabel } from '../render.js';
import { repoForCwd } from './session.js';
import { exec, EVERLIT_VERSION } from '@everlit/core';

/** `everlit login <CODE@host>` (or a bare code with --host): pair this laptop. */
export async function loginCommand(
  io: Io,
  rawCode: string,
  opts: { host?: string; name?: string; daemon?: boolean },
): Promise<void> {
  let parsed: { code: string; host?: string };
  try {
    parsed = parseLoginCode(rawCode);
  } catch (e) {
    throw new CliError((e as Error).message);
  }
  const code = parsed.code;
  const host = opts.host ?? parsed.host ?? io.env.EVERLIT_HOST;
  if (!host)
    throw new CliError(
      'Copy the whole command from Devices → Pair a device on the dashboard (everlit login CODE@your-host).',
    );
  const url = new URL(host).origin;
  await checkTailscale(io, url);
  const api = new ApiClient(url);
  const r = await api.post<{
    device: { id: string; name: string };
    token: string;
    host_url: string;
  }>('/v1/devices/pair', {
    code,
    name: opts.name ?? os.hostname(),
  });
  writeDevice(io, { host_url: r.host_url || url, device_id: r.device.id, token: r.token });
  const c = colors(io);
  out(io, c.green(`Paired "${r.device.name}" with ${r.host_url || url}.`));
  out(io, `Saved to ${deviceFilePath(io)}. Run everlit in a project folder to start a session.`);
  if (opts.daemon === false || io.env.EVERLIT_SKIP_DAEMON === '1') return;
  try {
    const { handsInstall } = await import('./hands.js');
    await handsInstall(io);
  } catch (e) {
    out(
      io,
      c.yellow(
        `Could not install the hands daemon: ${(e as Error).message}. Run "everlit hands install" later.`,
      ),
    );
  }
}

function table(io: Io, sessions: SessionView[]): void {
  const c = colors(io);
  if (!sessions.length) return out(io, c.dim('No sessions.'));
  for (const s of sessions) {
    out(
      io,
      `${s.name.padEnd(22)} ${stateLabel(s).padEnd(22)} ${`$${s.cost_usd.toFixed(2)}`.padStart(7)}  ${(s.repo_full_name ?? '').padEnd(20)} ${c.dim(s.prompt.replace(/\s+/g, ' ').slice(0, 50))}`,
    );
  }
}

/** `everlit new "<prompt>"`: start or queue a session without attaching. */
export async function newCommand(
  io: Io,
  prompt: string,
  opts: { tonight?: boolean; budget?: number; build?: boolean; clean?: boolean; agent?: string },
) {
  const { api } = await connected(io);
  const { repo, root } = await repoForCwd(io, api);
  const { packCarryIn } = await import('../git.js');
  const carry = opts.clean ? undefined : await packCarryIn(root);
  const r = await api.post<{ session: SessionView }>('/v1/sessions', {
    repo_id: repo.id,
    prompt,
    origin: 'cli',
    mode: opts.build === false ? 'plan' : 'build',
    ...(opts.tonight ? { tonight: true } : {}),
    ...(opts.agent ? { agent: opts.agent } : {}),
    ...(opts.budget ? { budget_usd: opts.budget } : {}),
    ...(carry ? { carry_in: carry.body } : {}),
  });
  const s = r.session;
  out(
    io,
    `${s.name} ${s.start_after ? `queued for ${new Date(s.start_after).toLocaleString()}` : 'queued'} (${repo.full_name}).`,
  );
}

export async function lsCommand(io: Io, opts: { all?: boolean }) {
  const { api } = await connected(io);
  let query = '';
  if (!opts.all) {
    try {
      const { repo } = await repoForCwd(io, api, false);
      query = `?repo_id=${repo.id}`;
    } catch {
      query = '';
    }
  }
  table(io, await api.sessions(query));
}

export async function statusCommand(io: Io) {
  const { api } = await connected(io);
  const sessions = await api.sessions();
  const count = (pred: (s: SessionView) => boolean) => sessions.filter(pred).length;
  const c = colors(io);
  out(
    io,
    // The same split as the dashboard's Home: a running session blocked on you counts as needs you.
    `running ${count((s) => (s.state === 'running' && !s.wait_reason) || s.state === 'starting')} · needs you ${count((s) => s.state === 'waiting' || (s.state === 'running' && !!s.wait_reason))} · queued ${count((s) => s.state === 'queued')} · ready for review ${count((s) => s.state === 'ready_for_review')}`,
  );
  const devices = (
    await api.get<{
      devices: {
        id: string;
        name: string;
        kind: string;
        last_seen_at: string | null;
        online?: boolean;
      }[];
    }>('/v1/devices')
  ).devices;
  const me = readDevice(io).device_id;
  for (const d of devices.filter((x) => x.kind === 'laptop')) {
    const where = `laptop ${d.name}${d.id === me ? ' (this one)' : ''}`;
    out(
      io,
      d.online
        ? `${where}: ${c.green('online')}`
        : c.dim(
            `${where}: offline, last seen ${d.last_seen_at ? new Date(d.last_seen_at).toLocaleString() : 'never'}`,
          ),
    );
  }
  const waiting = sessions.filter((s) => s.state === 'waiting');
  if (waiting.length) {
    out(io, c.yellow('Needs you:'));
    table(io, waiting);
  }
}

/** `everlit logs <session> [-f]`: print a session's events; follow live with -f. */
export async function logsCommand(io: Io, idOrName: string, opts: { follow?: boolean }) {
  const { api, token } = await connected(io);
  const s = await api.session(idOrName);
  const c = colors(io);
  if (!opts.follow) {
    const { events } = await api.get<{
      events: { seq: number; type: string; payload: Record<string, unknown> }[];
    }>(`/v1/sessions/${s.id}/events?from_seq=0`);
    for (const e of events) for (const l of renderEvent({ ...e, live: false }, c)) out(io, l);
    return;
  }
  const ctl = new SessionController(api, token, s);
  await new Promise<void>((resolve) => {
    ctl.on('event', (e) => renderEvent(e, c).forEach((l) => out(io, l)));
    ctl.on('end', () => resolve());
    io.signal?.addEventListener('abort', () => ctl.end('detached'));
    process.once('SIGINT', () => ctl.end('detached'));
    ctl.start();
  });
}

export async function stopCommand(io: Io, idOrName: string) {
  const { api } = await connected(io);
  const s = await api.session(idOrName);
  await api.post(`/v1/sessions/${s.id}/interrupt`);
  out(io, `Stopped the current step of ${s.name}. It is still open; send a message to continue.`);
}

export async function cancelCommand(io: Io, idOrName: string) {
  const { api } = await connected(io);
  const s = await api.session(idOrName);
  await api.post(`/v1/sessions/${s.id}/cancel`);
  out(io, `Cancelled ${s.name}.`);
}

export async function importCommand(io: Io, source?: string) {
  const { api } = await connected(io);
  const src = source ?? (await findProject(io.cwd)).remote;
  if (!src)
    throw new CliError(
      'Give a git URL or owner/name, or run this inside a clone with an origin remote.',
    );
  const r = await api.post<{ repo: { full_name: string } }>('/v1/repos', { source: src });
  out(
    io,
    `Imported ${r.repo.full_name}. The host is preparing its environment; see the Repos page.`,
  );
}

/** `everlit doctor`: check everything this laptop needs. */
export async function doctorCommand(io: Io) {
  const c = colors(io);
  const ok = (m: string) => out(io, `${c.green('✓')} ${m}`);
  const bad = (m: string) => out(io, `${c.red('✗')} ${m}`);
  out(io, `everlit ${EVERLIT_VERSION}, Node ${process.version}`);
  let device: ReturnType<typeof readDevice> | undefined;
  try {
    device = readDevice(io);
    ok(`paired with ${device.host_url}`);
  } catch (e) {
    bad((e as Error).message);
  }
  if (device) {
    try {
      await checkTailscale(io, device.host_url);
      ok('Tailscale is connected');
    } catch (e) {
      bad((e as Error).message);
    }
    try {
      const api = new ApiClient(device.host_url, device.token);
      const h = await api.get<{ version: string }>('/v1/health');
      ok(`host reachable (version ${h.version})`);
      await api.get('/v1/me');
      ok('this laptop is authorized');
    } catch (e) {
      bad((e as Error).message);
    }
  }
  const git = await exec('git', ['--version'], { check: false }).catch(() => null);
  if (git?.code === 0) ok(git.stdout.trim());
  else bad('git is not installed');
  if (device) {
    try {
      const api = new ApiClient(device.host_url, device.token);
      const devices = (
        await api.get<{ devices: { id: string; online?: boolean }[] }>('/v1/devices')
      ).devices;
      if (devices.find((d) => d.id === device!.device_id)?.online) ok('hands daemon connected');
      else bad('hands daemon not connected (everlit hands install)');
    } catch {
      // reported above
    }
  }
  const { Mutagen } = await import('@everlit/hands');
  const mv = await new Mutagen(io.env.EVERLIT_MUTAGEN ?? 'mutagen').version();
  if (mv) ok(`Mutagen ${mv} (for everlit open)`);
  else bad('Mutagen is not installed (needed only for everlit open)');
}

/** `everlit report`: make and send the report now, and print it. */
export async function reportCommand(io: Io) {
  const { api } = await connected(io);
  const r = await api.post<{ report: { body_md: string } }>('/v1/reports/send');
  out(io, r.report.body_md.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1'));
  out(io, colors(io).dim('Sent to the dashboard and, if linked, Telegram.'));
}
