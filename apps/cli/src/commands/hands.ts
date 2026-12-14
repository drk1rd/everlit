import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  HandsDaemon,
  handsFile,
  installService,
  loadAllowlist,
  resolveAllowlist,
  servicePlan,
  uninstallService,
} from '@everlit/hands';
import { ApiClient } from '../api.js';
import { everlitDir, readDevice } from '../device.js';
import { CliError, colors, out, type Io } from '../io.js';

/** The command that starts the daemon: this same CLI, `hands run`. */
function entry(): { node: string; entry: string } {
  const script = process.argv[1];
  if (!script) throw new CliError('cannot tell where the everlit command is installed');
  return { node: process.execPath, entry: fs.realpathSync(script) };
}

export async function handsInstall(io: Io): Promise<void> {
  const plan = servicePlan({ ...entry(), home: io.home });
  await installService(plan);
  // Make sure hands.yaml exists so the owner has something to edit.
  loadAllowlist(everlitDir(io));
  out(io, `Installed the hands daemon (${plan.description}); it starts with this laptop.`);
  out(
    io,
    `Nothing is allowed yet: edit ${handsFile(everlitDir(io))} to choose folders and commands.`,
  );
}

export async function handsUninstall(io: Io): Promise<void> {
  await uninstallService(process.platform, io.home);
  out(io, 'Removed the hands daemon. The agent can no longer reach this laptop.');
}

/** `everlit hands run`: the daemon in the foreground (what the service runs). */
export async function handsRun(io: Io): Promise<void> {
  readDevice(io);
  const daemon = new HandsDaemon({
    everlitDir: everlitDir(io),
    home: io.home,
    log: (l) => out(io, `${new Date().toISOString()} ${l}`),
  });
  daemon.start();
  await new Promise<void>((resolve) => {
    const stop = () => {
      daemon.stop();
      resolve();
    };
    io.signal?.addEventListener('abort', stop);
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  });
}

/**
 * `everlit hands run --supervise`: run the daemon as a child process and start it again whenever
 * it exits, with growing back-off. Windows' Task Scheduler restarts a task that fails to start,
 * not a process that dies later, so the Windows logon task runs this; launchd and systemd
 * restart the daemon themselves.
 */
export async function handsSupervise(io: Io, entry = process.argv[1]!): Promise<void> {
  let stopping = false;
  let child: ChildProcess | undefined;
  let delay = 1000;
  const stop = () => {
    stopping = true;
    child?.kill();
  };
  io.signal?.addEventListener('abort', stop);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  while (!stopping) {
    const started = Date.now();
    child = spawn(process.execPath, [entry, 'hands', 'run'], {
      stdio: 'inherit',
      env: process.env,
    });
    const code = await new Promise<number | null>((resolve) => {
      child!.once('exit', (c) => resolve(c));
      child!.once('error', () => resolve(-1));
    });
    if (stopping) break;
    // A daemon that ran for a while gets restarted at once; one that keeps dying backs off.
    delay = Date.now() - started > 60_000 ? 1000 : Math.min(delay * 2, 30_000);
    out(
      io,
      `${new Date().toISOString()} the daemon exited (${code}); starting it again in ${delay / 1000}s`,
    );
    await new Promise((r) => setTimeout(r, delay));
  }
}

/** `everlit hands status`: what this laptop allows, whether the host sees it, recent calls. */
export async function handsStatus(io: Io): Promise<void> {
  const c = colors(io);
  const dir = everlitDir(io);
  const list = resolveAllowlist(loadAllowlist(dir), io.home);
  out(io, c.bold('This laptop allows:'));
  out(io, `  folders:  ${list.folders.length ? list.folders.join(', ') : c.dim('none')}`);
  out(io, `  commands: ${list.commands.length ? list.commands.join(', ') : c.dim('none')}`);
  out(io, `  read files: ${list.readFiles ? 'yes' : 'no'} · timeout ${list.timeoutSeconds} s`);
  out(io, c.dim(`  (edit ${handsFile(dir)})`));
  try {
    const d = readDevice(io);
    const devices = (
      await new ApiClient(d.host_url, d.token).get<{ devices: { id: string; online?: boolean }[] }>(
        '/v1/devices',
      )
    ).devices;
    const me = devices.find((x) => x.id === d.device_id);
    out(
      io,
      me?.online
        ? c.green('The host sees this laptop online.')
        : c.yellow(
            'The host does not see this laptop: is the daemon running? (everlit hands install)',
          ),
    );
  } catch (e) {
    out(io, c.yellow((e as Error).message));
  }
  const log = path.join(dir, 'hands.log');
  if (fs.existsSync(log)) {
    const lines = fs.readFileSync(log, 'utf8').trim().split('\n').slice(-5);
    out(io, c.bold('Recent calls:'));
    for (const l of lines) {
      try {
        const e = JSON.parse(l) as {
          at: string;
          tool: string;
          outcome: string;
          args?: { command?: string };
          reason?: string;
        };
        out(
          io,
          `  ${e.at}  ${e.tool} ${e.args?.command ?? ''}  ${e.outcome}${e.reason ? ` (${e.reason})` : ''}`,
        );
      } catch {
        // skip
      }
    }
  }
}
