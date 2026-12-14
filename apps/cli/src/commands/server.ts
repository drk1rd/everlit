import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EVERLIT_VERSION,
  exec,
  hostConfigSchema,
  hostSecretsSchema,
  loadYamlFile,
  parseEnvFile,
  parseConfig,
} from '@everlit/core';
import { parseDocument } from 'yaml';
import { CliError, colors, out, type Io } from '../io.js';
import { ask } from '../lines.js';

export interface ServerPlanInput {
  /** Filesystem root (tests use a temp dir; real installs use /). */
  root: string;
  publicUrl: string;
  port: number;
  user: string;
  node: string;
  hostEntry: string;
  /** Values for everlit.env; existing values in the file are kept unless given here. */
  secrets: { ANTHROPIC_API_KEY?: string | undefined; TELEGRAM_BOT_TOKEN?: string | undefined };
}

export interface ServerPlan {
  files: { path: string; content: string; mode: number; owner?: string; keepIfExists?: boolean }[];
  dirs: { path: string; mode: number; owner: string }[];
  commands: { cmd: string[]; why: string; optional?: boolean }[];
  paths: { config: string; env: string; data: string; unit: string };
}

const at = (root: string, p: string) => path.join(root, p);

/** Read KEY=value pairs from an existing env file (to keep secrets on re-install). */
function existingEnv(file: string): Record<string, string> {
  try {
    return parseEnvFile(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/** Everything `everlit server install` writes and runs. Pure, so it can be shown and tested. */
export function serverPlan(i: ServerPlanInput): ServerPlan {
  const data = '/var/lib/everlit';
  const paths = {
    config: at(i.root, '/etc/everlit/config.yaml'),
    env: at(i.root, '/etc/everlit/everlit.env'),
    data: at(i.root, data),
    unit: at(i.root, '/etc/systemd/system/everlit.service'),
  };
  const prev = existingEnv(paths.env);
  const env = {
    EVERLIT_SECRET_KEY: prev.EVERLIT_SECRET_KEY || crypto.randomBytes(32).toString('base64url'),
    ANTHROPIC_API_KEY: i.secrets.ANTHROPIC_API_KEY || prev.ANTHROPIC_API_KEY || '',
    TELEGRAM_BOT_TOKEN: i.secrets.TELEGRAM_BOT_TOKEN || prev.TELEGRAM_BOT_TOKEN || '',
  };
  const envFile = [
    '# Everlit host secrets. Readable only by the everlit user.',
    '# The Anthropic API key is handed only to the agent process, never to its tools.',
    `ANTHROPIC_API_KEY=${env.ANTHROPIC_API_KEY}`,
    '# Encrypts the secrets stored in the database. Do not change it once set.',
    `EVERLIT_SECRET_KEY=${env.EVERLIT_SECRET_KEY}`,
    '# Optional: a bot token from @BotFather for Telegram alerts and approvals.',
    `TELEGRAM_BOT_TOKEN=${env.TELEGRAM_BOT_TOKEN}`,
    '',
  ].join('\n');
  const config = [
    '# Everlit host configuration. Most settings live on the dashboard.',
    `data_dir: ${data}`,
    '# The host listens on loopback; Tailscale Serve publishes it on your tailnet name over HTTPS.',
    'listen: localhost',
    `port: ${i.port}`,
    `public_url: ${i.publicUrl}`,
    'preview:',
    '  bind: tailscale',
    'mirror:',
    `  ssh_user: ${i.user}`,
    '# Other agents (any Agent Client Protocol agent, or a plugin) go here, for example:',
    '# agents:',
    '#   available:',
    '#     - { type: acp, id: gemini, command: gemini, args: ["--acp"] }',
    '',
  ].join('\n');
  const unit = `[Unit]
Description=Everlit host (${EVERLIT_VERSION})
After=network-online.target tailscaled.service docker.service
Wants=network-online.target

[Service]
User=${i.user}
Group=${i.user}
WorkingDirectory=${data}
Environment=NODE_ENV=production
Environment=PATH=${data}/.local/bin:${data}/.local/share/mise/shims:/usr/local/bin:/usr/bin:/bin
ExecStart=${i.node} ${i.hostEntry} --config /etc/everlit/config.yaml --env /etc/everlit/everlit.env
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
`;
  return {
    paths,
    dirs: [
      { path: at(i.root, '/etc/everlit'), mode: 0o750, owner: `root:${i.user}` },
      { path: paths.data, mode: 0o750, owner: `${i.user}:${i.user}` },
    ],
    files: [
      {
        path: paths.config,
        content: config,
        mode: 0o640,
        owner: `root:${i.user}`,
        keepIfExists: true,
      },
      { path: paths.env, content: envFile, mode: 0o600, owner: `${i.user}:${i.user}` },
      { path: paths.unit, content: unit, mode: 0o644 },
    ],
    commands: [
      { cmd: ['systemctl', 'daemon-reload'], why: 'load the service' },
      {
        cmd: ['systemctl', 'enable', '--now', 'everlit.service'],
        why: 'start Everlit now and on boot',
      },
      { cmd: ['systemctl', 'restart', 'everlit.service'], why: 'pick up a new version or config' },
      {
        cmd: ['tailscale', 'serve', '--bg', '--https=443', `http://127.0.0.1:${i.port}`],
        why: 'publish the dashboard on your tailnet name over HTTPS (tailnet only)',
        optional: true,
      },
    ],
  };
}

/** The tailnet HTTPS name of this machine, e.g. https://everlit.tail1234.ts.net. */
async function tailnetUrl(): Promise<string | undefined> {
  const r = await exec('tailscale', ['status', '--json'], {
    check: false,
    timeoutMs: 10_000,
  }).catch(() => null);
  if (!r || r.code !== 0) return undefined;
  try {
    const dns = (JSON.parse(r.stdout) as { Self?: { DNSName?: string } }).Self?.DNSName?.replace(
      /\.$/,
      '',
    );
    return dns ? `https://${dns}` : undefined;
  } catch {
    return undefined;
  }
}

async function ensureUser(user: string, home: string): Promise<void> {
  if ((await exec('id', ['-u', user], { check: false })).code !== 0) {
    await exec('useradd', [
      '--system',
      '--create-home',
      '--home-dir',
      home,
      '--shell',
      '/bin/bash',
      user,
    ]);
  }
  if ((await exec('getent', ['group', 'docker'], { check: false })).code === 0) {
    await exec('usermod', ['-aG', 'docker', user], { check: false });
  }
}

/** `everlit server install`: set this machine up as the Everlit host (run as root). */
export async function serverInstall(
  io: Io,
  opts: { dryRun?: boolean; service?: boolean; publicUrl?: string; port?: number; user?: string },
): Promise<void> {
  const c = colors(io);
  const here = path.dirname(fileURLToPath(import.meta.url));
  // In the published package the host bundle sits next to this file (dist/host.js).
  const entry = io.env.EVERLIT_HOST_ENTRY ?? path.join(here, 'host.js');
  if (!fs.existsSync(entry))
    throw new CliError(`cannot find the Everlit host at ${entry}; reinstall the everlit package`);
  const hostEntry = fs.realpathSync(entry);
  const user = opts.user ?? 'everlit';
  const publicUrl = opts.publicUrl ?? (await tailnetUrl());
  if (!publicUrl) {
    throw new CliError(
      'Cannot tell this server\'s tailnet name. Run "tailscale up --ssh" first, or pass --public-url https://<name>.<tailnet>.ts.net.',
    );
  }
  let apiKey = io.env.ANTHROPIC_API_KEY;
  const root = io.env.EVERLIT_ROOT ?? '/';
  const plan0 = serverPlan({
    root,
    publicUrl,
    port: opts.port ?? 7420,
    user,
    node: process.execPath,
    hostEntry,
    secrets: {},
  });
  const hasKey = !!existingEnv(plan0.paths.env).ANTHROPIC_API_KEY;
  if (!apiKey && !hasKey && !opts.dryRun && io.stdin.isTTY) {
    apiKey =
      (await ask(io, 'Anthropic API key (sk-ant-…, leave empty to add later): '))?.trim() ||
      undefined;
  }
  const plan = serverPlan({
    root,
    publicUrl,
    port: opts.port ?? 7420,
    user,
    node: process.execPath,
    hostEntry,
    secrets: { ANTHROPIC_API_KEY: apiKey, TELEGRAM_BOT_TOKEN: io.env.TELEGRAM_BOT_TOKEN },
  });

  if (opts.dryRun) {
    out(io, c.bold('everlit server install would:'));
    for (const d of plan.dirs) out(io, `  create ${d.path} (${d.owner}, ${d.mode.toString(8)})`);
    for (const f of plan.files)
      out(io, `  write ${f.path}${f.keepIfExists ? ' (kept if it exists)' : ''}`);
    for (const cmd of plan.commands) out(io, `  run ${cmd.cmd.join(' ')}   # ${cmd.why}`);
    return;
  }
  if (root === '/' && process.getuid?.() !== 0)
    throw new CliError('Run this as root: sudo everlit server install');

  if (root === '/') await ensureUser(user, '/var/lib/everlit');
  for (const d of plan.dirs) {
    fs.mkdirSync(d.path, { recursive: true, mode: d.mode });
    fs.chmodSync(d.path, d.mode);
    if (root === '/') await exec('chown', [d.owner, d.path]);
  }
  for (const f of plan.files) {
    if (f.keepIfExists && fs.existsSync(f.path)) {
      // Validate what is there rather than overwrite the owner's edits.
      loadYamlFile(hostConfigSchema, f.path);
      out(io, c.dim(`kept ${f.path}`));
      continue;
    }
    fs.mkdirSync(path.dirname(f.path), { recursive: true });
    fs.writeFileSync(f.path, f.content, { mode: f.mode });
    fs.chmodSync(f.path, f.mode);
    if (root === '/' && f.owner) await exec('chown', [f.owner, f.path]);
    out(io, c.dim(`wrote ${f.path}`));
  }
  // Fail early on a bad file rather than in a crash-looping service.
  parseConfig(hostSecretsSchema, existingEnv(plan.paths.env), plan.paths.env);

  if (opts.service === false) {
    out(io, c.green('Everlit is configured (service not started: --no-service).'));
    return;
  }
  for (const step of plan.commands) {
    // A missing binary (no Tailscale yet) is a failed step, not a crash.
    const r = await exec(step.cmd[0]!, step.cmd.slice(1), {
      check: false,
      timeoutMs: 60_000,
    }).catch((e: Error) => ({ code: 127, stdout: '', stderr: e.message }));
    if (r.code !== 0) {
      if (step.optional)
        out(io, c.yellow(`could not ${step.why}: ${(r.stderr || r.stdout).trim()}`));
      else throw new CliError(`${step.cmd.join(' ')} failed: ${(r.stderr || r.stdout).trim()}`);
    }
  }
  out(io, '');
  out(io, c.green(`Everlit ${EVERLIT_VERSION} is running.`));
  out(io, `Open ${c.bold(publicUrl)} on a device in your tailnet to create the owner account.`);
  if (!apiKey && !hasKey)
    out(
      io,
      c.yellow(
        'Add ANTHROPIC_API_KEY to /etc/everlit/everlit.env, then: sudo systemctl restart everlit',
      ),
    );
}

/** `everlit doctor --server`: check this machine as an Everlit host. */
export async function serverDoctor(io: Io): Promise<number> {
  const c = colors(io);
  let failures = 0;
  const ok = (m: string) => out(io, `${c.green('✓')} ${m}`);
  const bad = (m: string) => {
    failures++;
    out(io, `${c.red('✗')} ${m}`);
  };
  const root = io.env.EVERLIT_ROOT ?? '/';
  const configFile = at(root, '/etc/everlit/config.yaml');
  const envFile = at(root, '/etc/everlit/everlit.env');
  out(io, `everlit ${EVERLIT_VERSION}, Node ${process.version}`);
  let port = 7420;
  try {
    const cfg = loadYamlFile(hostConfigSchema, configFile);
    port = cfg.port;
    ok(`config ${configFile} (public URL ${cfg.public_url})`);
  } catch (e) {
    bad((e as Error).message);
  }
  try {
    const st = fs.statSync(envFile);
    if ((st.mode & 0o077) !== 0) bad(`${envFile} is readable by others; chmod 600 it`);
    const env = parseConfig(
      hostSecretsSchema,
      parseEnvFile(fs.readFileSync(envFile, 'utf8')),
      envFile,
    );
    if (env.ANTHROPIC_API_KEY) ok('Anthropic API key is set');
    else bad(`ANTHROPIC_API_KEY is empty in ${envFile} (Claude sessions cannot start)`);
  } catch (e) {
    bad((e as Error).message);
  }
  const svc = await exec('systemctl', ['is-active', 'everlit'], { check: false }).catch(() => null);
  if (svc?.stdout.trim() === 'active') ok('the everlit service is running');
  else
    bad(
      `the everlit service is ${svc?.stdout.trim() || 'not installed'} (sudo systemctl status everlit)`,
    );
  try {
    const h = (await (await fetch(`http://127.0.0.1:${port}/v1/health`)).json()) as {
      version: string;
    };
    ok(`host answers on 127.0.0.1:${port} (version ${h.version})`);
  } catch {
    bad(`nothing answers on 127.0.0.1:${port}`);
  }
  const ts = await exec('tailscale', ['status', '--json'], {
    check: false,
    timeoutMs: 10_000,
  }).catch(() => null);
  if (ts?.code === 0 && /"BackendState":\s*"Running"/.test(ts.stdout)) ok('Tailscale is connected');
  else bad('Tailscale is not connected (tailscale up --ssh)');
  const serve = await exec('tailscale', ['serve', 'status'], {
    check: false,
    timeoutMs: 10_000,
  }).catch(() => null);
  if (serve?.code === 0 && serve.stdout.includes(String(port)))
    ok('Tailscale Serve publishes the dashboard');
  else
    bad(
      `Tailscale Serve is not set up (tailscale serve --bg --https=443 http://127.0.0.1:${port})`,
    );
  for (const [bin, args, what] of [
    ['git', ['--version'], 'git'],
    ['docker', ['info', '--format', '{{.ServerVersion}}'], 'Docker (for repo services)'],
    // mise is installed for the everlit user, which may not be on this shell's PATH.
    [
      fs.existsSync('/var/lib/everlit/.local/bin/mise')
        ? '/var/lib/everlit/.local/bin/mise'
        : 'mise',
      ['--version'],
      'mise (for repo runtimes)',
    ],
  ] as const) {
    const r = await exec(bin, [...args], { check: false, timeoutMs: 15_000 }).catch(() => null);
    if (r?.code === 0) ok(`${what}: ${r.stdout.trim().split('\n')[0]}`);
    else bad(`${what} is not available`);
  }
  return failures;
}

// ---------------------------------------------------------------------------
// v0.2: the dashboard on the public internet, through Tailscale Funnel
// ---------------------------------------------------------------------------

/** Set `public.enabled` in config.yaml, keeping the owner's comments and other settings. */
export function setPublicEnabled(configText: string, enabled: boolean): string {
  const doc = parseDocument(configText);
  doc.setIn(['public', 'enabled'], enabled);
  return doc.toString();
}

/** `everlit server public on|off|status` (as root). */
export async function serverPublic(io: Io, action: 'on' | 'off' | 'status'): Promise<void> {
  const c = colors(io);
  const root = io.env.EVERLIT_ROOT ?? '/';
  const configFile = at(root, '/etc/everlit/config.yaml');
  const cfg = loadYamlFile(hostConfigSchema, configFile);
  const funnelPort = 8443;
  const local = `http://127.0.0.1:${cfg.public.port}`;
  const address = (() => {
    if (cfg.public.url) return new URL(cfg.public.url).origin;
    const u = new URL(cfg.public_url);
    u.port = String(funnelPort);
    return u.origin;
  })();
  const tailscale = (args: string[]) =>
    exec('tailscale', args, { check: false, timeoutMs: 30_000 }).catch((e: Error) => ({
      code: 127,
      stdout: '',
      stderr: e.message,
    }));

  if (action === 'status') {
    out(io, `public dashboard: ${cfg.public.enabled ? c.bold('on') : 'off'} (${address})`);
    const st = await tailscale(['funnel', 'status']);
    if (st.code === 0) out(io, c.dim(st.stdout.trim() || 'Funnel: nothing published'));
    return;
  }
  if (root === '/' && process.getuid?.() !== 0)
    throw new CliError('Run this as root: sudo everlit server public ' + action);

  if (action === 'on') {
    // An unclaimed host on the internet could be claimed by anyone: the owner must exist first.
    const status = await fetch(`http://127.0.0.1:${cfg.port}/v1/auth/status`)
      .then((r) => r.json() as Promise<{ setup_required?: boolean }>)
      .catch(() => undefined);
    if (!status)
      throw new CliError(
        'The Everlit host is not answering; start it first (sudo systemctl start everlit).',
      );
    if (status.setup_required)
      throw new CliError(
        'Create the owner account on your tailnet first; then the dashboard can go public.',
      );
  }
  fs.writeFileSync(
    configFile,
    setPublicEnabled(fs.readFileSync(configFile, 'utf8'), action === 'on'),
  );
  out(io, c.dim(`set public.enabled: ${action === 'on'} in ${configFile}`));
  if (root !== '/') return;
  const funnel =
    action === 'on'
      ? await tailscale(['funnel', '--bg', `--https=${funnelPort}`, local])
      : await tailscale(['funnel', `--https=${funnelPort}`, 'off']);
  if (funnel.code !== 0 && action === 'on')
    throw new CliError(
      `Tailscale Funnel did not start: ${(funnel.stderr || funnel.stdout).trim()}\nFunnel must be allowed for this machine in your tailnet's access controls (https://tailscale.com/kb/1223/funnel).`,
    );
  await exec('systemctl', ['restart', 'everlit'], { check: false, timeoutMs: 60_000 });
  if (action === 'on') {
    out(io, c.green(`The dashboard is on the public internet at ${c.bold(address)}`));
    out(
      io,
      'Anyone can reach the sign-in page there; only you can sign in. Laptops, pairing, setup',
    );
    out(
      io,
      'and previews stay on your tailnet. A passkey is the strongest way to sign in (Settings).',
    );
    out(io, c.dim('Turn it off with: sudo everlit server public off'));
  } else {
    out(io, c.green('The public dashboard is off; Everlit is reachable on your tailnet only.'));
  }
}
