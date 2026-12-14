import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec } from '@everlit/core';

export const SERVICE_LABEL = 'dev.everlit.hands';

export interface ServicePlan {
  platform: NodeJS.Platform;
  /** Files to write: path → content. */
  files: Record<string, string>;
  /** Commands that register and start the service. */
  commands: string[][];
  description: string;
}

function xml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * How to run `<node> <entry> hands run` at login and keep it running: a launchd agent on macOS,
 * a systemd user unit on Linux, a logon scheduled task on Windows (user-level, no admin).
 */
export function servicePlan(opts: {
  node: string;
  entry: string;
  home?: string;
  platform?: NodeJS.Platform;
  /**
   * PATH for the daemon and the commands it runs. Services start with a bare PATH, which would
   * hide npm, docker and friends, so the installing shell's PATH is captured (node's folder first).
   */
  path?: string;
  uid?: number;
  /** Windows: the account whose logon starts the daemon (default: the current one). */
  user?: string;
}): ServicePlan {
  const home = opts.home ?? os.homedir();
  const platform = opts.platform ?? process.platform;
  // Paths in the plan are for the target platform, wherever the plan is computed.
  const p = platform === 'win32' ? path.win32 : path.posix;
  const logDir = p.join(home, '.everlit');
  const args = [opts.node, opts.entry, 'hands', 'run'];
  const sep = platform === 'win32' ? ';' : ':';
  const pathParts = [
    p.dirname(opts.node),
    ...(opts.path ?? process.env.PATH ?? '').split(sep),
  ].filter(Boolean);
  const envPath = [...new Set(pathParts)].join(sep);
  if (platform === 'darwin') {
    const plist = p.join(home, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`);
    const uid = opts.uid ?? process.getuid?.() ?? 501;
    return {
      platform,
      description: `launchd agent ${SERVICE_LABEL}`,
      files: {
        [plist]: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(envPath)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(p.join(logDir, 'hands.out.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(p.join(logDir, 'hands.out.log'))}</string>
</dict>
</plist>
`,
      },
      commands: [
        ['launchctl', 'bootout', `gui/${uid}/${SERVICE_LABEL}`],
        ['launchctl', 'bootstrap', `gui/${uid}`, plist],
      ],
    };
  }
  if (platform === 'linux') {
    const unit = p.join(home, '.config', 'systemd', 'user', 'everlit-hands.service');
    const quote = (a: string) => (/[\s"']/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
    return {
      platform,
      description: 'systemd user unit everlit-hands.service',
      files: {
        [unit]: `[Unit]
Description=Everlit hands (lets your Everlit host use allowlisted tools on this laptop)
After=network-online.target

[Service]
Environment="PATH=${envPath}"
ExecStart=${args.map(quote).join(' ')}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`,
      },
      commands: [
        ['systemctl', '--user', 'daemon-reload'],
        ['systemctl', '--user', 'enable', '--now', 'everlit-hands.service'],
      ],
    };
  }
  if (platform === 'win32') {
    // A task definition rather than `schtasks /SC ONLOGON`: tasks made that way are stopped
    // after 72 hours and never restarted. This one has no time limit, restarts after a failure,
    // keeps running on battery, and runs as the signed-in user without admin rights.
    const xml = p.join(logDir, 'everlit-hands-task.xml');
    const esc = (t: string) =>
      t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const user = opts.user ?? windowsUser();
    return {
      platform,
      description: 'logon scheduled task EverlitHands',
      files: {
        [xml]: `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Everlit laptop daemon (hands)</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>${user ? `\n      <UserId>${esc(user)}</UserId>` : ''}
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
    <StartWhenAvailable>true</StartWhenAvailable>
    <Hidden>true</Hidden>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${esc(opts.node)}</Command>
      <Arguments>${esc(
        // The supervisor restarts the daemon if it dies (Task Scheduler would not).
        [...args.slice(1), '--supervise'].map((a) => `"${a}"`).join(' '),
      )}</Arguments>
    </Exec>
  </Actions>
</Task>
`,
      },
      commands: [
        ['schtasks', '/Create', '/F', '/TN', 'EverlitHands', '/XML', xml],
        ['schtasks', '/Run', '/TN', 'EverlitHands'],
      ],
    };
  }
  throw new Error(
    `installing the hands service is not supported on ${platform}; run "everlit hands run" yourself`,
  );
}

/** Write the service files and run the commands. Errors from "stop the old one" are ignored. */
export async function installService(plan: ServicePlan): Promise<void> {
  for (const [file, content] of Object.entries(plan.files)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Windows reads task definitions as UTF-16 with a byte-order mark.
    if (file.endsWith('-task.xml'))
      fs.writeFileSync(file, Buffer.from(`\ufeff${content}`, 'utf16le'));
    else fs.writeFileSync(file, content);
  }
  for (const [i, cmd] of plan.commands.entries()) {
    const r = await exec(cmd[0]!, cmd.slice(1), { check: false, timeoutMs: 30_000 });
    const stopStep = (plan.platform === 'darwin' && i === 0) || cmd.includes('bootout');
    if (r.code !== 0 && !stopStep)
      throw new Error(`${cmd.join(' ')} failed: ${(r.stderr || r.stdout).trim()}`);
  }
}

export async function uninstallService(
  platform: NodeJS.Platform = process.platform,
  home = os.homedir(),
): Promise<void> {
  if (platform === 'darwin') {
    await exec('launchctl', ['bootout', `gui/${process.getuid?.() ?? 501}/${SERVICE_LABEL}`], {
      check: false,
    });
    fs.rmSync(path.join(home, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`), {
      force: true,
    });
  } else if (platform === 'linux') {
    await exec('systemctl', ['--user', 'disable', '--now', 'everlit-hands.service'], {
      check: false,
    });
    fs.rmSync(path.join(home, '.config', 'systemd', 'user', 'everlit-hands.service'), {
      force: true,
    });
  } else if (platform === 'win32') {
    // Stop the running daemon too, not just the task that starts it.
    await exec('schtasks', ['/End', '/TN', 'EverlitHands'], { check: false });
    await exec('schtasks', ['/Delete', '/F', '/TN', 'EverlitHands'], { check: false });
    fs.rmSync(path.join(home, '.everlit', 'everlit-hands-task.xml'), { force: true });
  }
}

/** DOMAIN\\user of the signed-in Windows account, when the environment says. */
function windowsUser(): string | undefined {
  const u = process.env.USERNAME;
  if (!u) return undefined;
  return process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${u}` : u;
}
