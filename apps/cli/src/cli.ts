import { Command, CommanderError } from 'commander';
import { EVERLIT_VERSION } from '@everlit/core';
import {
  cancelCommand,
  doctorCommand,
  importCommand,
  reportCommand,
  loginCommand,
  logsCommand,
  lsCommand,
  newCommand,
  statusCommand,
  stopCommand,
} from './commands/manage.js';
import { sessionCommand } from './commands/session.js';
import {
  handsInstall,
  handsRun,
  handsSupervise,
  handsStatus,
  handsUninstall,
} from './commands/hands.js';
import { openCommand, pullCommand } from './commands/mirror.js';
import { serverDoctor, serverInstall, serverPublic } from './commands/server.js';
import { CliError, err, type Io } from './io.js';

function program(io: Io): Command {
  const p = new Command('everlit')
    .description('Run coding agents on your own server; start, steer and come back from anywhere.')
    .version(EVERLIT_VERSION, '-v, --version')
    .configureOutput({ writeOut: (s) => io.stdout.write(s), writeErr: (s) => io.stderr.write(s) })
    .exitOverride()
    // Options after a subcommand belong to it (`everlit new --clean`), not to `everlit` itself.
    .enablePositionalOptions();

  p.option('--new', 'start a new session even if others are open')
    .option('-s, --session <name>', 'attach to this session')
    .option('-p, --prompt <text>', 'first message for a new session')
    .option('--build', 'start in build mode instead of plan mode')
    .option('--budget <usd>', 'budget for a new session', Number)
    .option('--clean', 'do not carry in local commits and changes')
    .option('--plain', 'plain line output instead of the full-screen interface')
    .option('--agent <id>', 'which agent runs a new session (see the Settings page)')
    .action(
      async (o: {
        new?: boolean;
        session?: string;
        prompt?: string;
        build?: boolean;
        budget?: number;
        clean?: boolean;
        plain?: boolean;
        agent?: string;
      }) => {
        await sessionCommand(io, {
          ...(o.new ? { new: true } : {}),
          ...(o.session ? { session: o.session } : {}),
          ...(o.prompt ? { prompt: o.prompt } : {}),
          mode: o.build ? 'build' : 'plan',
          ...(o.budget ? { budget: o.budget } : {}),
          ...(o.clean ? { clean: true } : {}),
          ...(o.plain ? { plain: true } : {}),
          ...(o.agent ? { agent: o.agent } : {}),
        });
      },
    );

  p.command('login <code>')
    .description('pair this laptop: everlit login CODE@host (from Devices on the dashboard)')
    .option('--host <url>', 'the host address, when the code has none')
    .option('--name <name>', 'a name for this laptop')
    .option('--no-daemon', 'do not install the hands daemon')
    .action((code: string, o: { host?: string; name?: string; daemon?: boolean }) =>
      loginCommand(io, code, o),
    );
  p.command('new <prompt>')
    .description('start or queue a session without attaching')
    .option('--tonight', 'start it tonight')
    .option('--budget <usd>', 'budget in USD', Number)
    .option('--plan', 'start in plan mode')
    .option('--clean', 'do not carry in local commits and changes')
    .option('--agent <id>', 'which agent runs it')
    .action(
      (
        prompt: string,
        o: { tonight?: boolean; budget?: number; plan?: boolean; clean?: boolean; agent?: string },
      ) => newCommand(io, prompt, { ...o, build: !o.plan }),
    );
  p.command('ls')
    .description('list sessions (this repo, or all with --all)')
    .option('-a, --all')
    .action((o) => lsCommand(io, o));
  p.command('status')
    .description('running, queued and waiting sessions; laptops')
    .action(() => statusCommand(io));
  p.command('logs <session>')
    .description("print a session's events")
    .option('-f, --follow', 'keep following')
    .action((s: string, o) => logsCommand(io, s, o));
  p.command('stop <session>')
    .description('stop the current step (the session stays open)')
    .action((s: string) => stopCommand(io, s));
  p.command('cancel <session>')
    .description('end a session')
    .action((s: string) => cancelCommand(io, s));
  p.command('import [source]')
    .description('import a repo (default: this clone)')
    .action((s?: string) => importCommand(io, s));
  p.command('open [session]')
    .description("open a live mirror of the session's files in your editor")
    .option('--no-open', 'set up the mirror without opening an editor')
    .action((s: string | undefined, o: { open?: boolean }) => openCommand(io, s, o));
  p.command('pull [session]')
    .description("check out the session's branch in this clone, with every change")
    .option('--force', 'switch even if this clone has uncommitted changes')
    .action((s: string | undefined, o: { force?: boolean }) => pullCommand(io, s, o));
  const hands = p
    .command('hands')
    .description('the daemon that lets the agent use allowlisted tools on this laptop');
  hands
    .command('run')
    .description('run the daemon in the foreground')
    .option('--supervise', 'restart the daemon whenever it exits (used by the Windows logon task)')
    .action((o: { supervise?: boolean }) => (o.supervise ? handsSupervise(io) : handsRun(io)));
  hands
    .command('install')
    .description('start the daemon with this laptop')
    .action(() => handsInstall(io));
  hands
    .command('uninstall')
    .description('stop and remove the daemon')
    .action(() => handsUninstall(io));
  hands
    .command('status')
    .description('what this laptop allows, and whether the host sees it')
    .action(() => handsStatus(io));
  p.command('report')
    .description('make and send the report now')
    .action(() => reportCommand(io));
  const server = p
    .command('server')
    .description('set up and check this machine as the Everlit host');
  server
    .command('install')
    .description('install the host here (as root): user, config, service, Tailscale Serve')
    .option('--dry-run', 'show what would be done')
    .option('--no-service', 'write the configuration only')
    .option('--public-url <url>', "the dashboard address (default: this machine's tailnet name)")
    .option('--port <port>', 'local port', Number)
    .action((o: { dryRun?: boolean; service?: boolean; publicUrl?: string; port?: number }) =>
      serverInstall(io, o),
    );
  server
    .command('public <action>')
    .description('the dashboard on the public internet through Tailscale Funnel: on, off or status')
    .action((action: string) => {
      if (!['on', 'off', 'status'].includes(action))
        throw new CliError('Use: everlit server public on, off or status');
      return serverPublic(io, action as 'on' | 'off' | 'status');
    });
  p.command('doctor')
    .description('check Tailscale, the host, pairing and tools')
    .option('--server', 'check this machine as the Everlit host')
    .action(async (o: { server?: boolean }) => {
      if (o.server) {
        const failures = await serverDoctor(io);
        if (failures) throw new CliError(`${failures} problem${failures > 1 ? 's' : ''} found`);
      } else await doctorCommand(io);
    });
  return p;
}

/** Run the CLI; resolves to an exit code. */
export async function runCli(argv: string[], io: Io): Promise<number> {
  try {
    await program(io).parseAsync(argv, { from: 'user' });
    return 0;
  } catch (e) {
    if (e instanceof CommanderError) return e.exitCode;
    if (e instanceof CliError) {
      err(io, e.message);
      return e.exitCode;
    }
    err(io, (e as Error).stack ?? String(e));
    return 1;
  }
}
