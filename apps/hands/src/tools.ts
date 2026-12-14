import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EVERLIT_VERSION } from '@everlit/core';
import { checkCommand, checkCwd, checkReadPath, Refusal, type Allowlist } from './allowlist.js';

const TAIL = 8_000;
const MAX_READ = 1_000_000;

export type ToolOutcome =
  | {
      kind: 'result';
      ok: boolean;
      exit_code?: number | null;
      stdout_tail?: string;
      stderr_tail?: string;
      output_ref?: string | null;
      content?: string;
      data?: unknown;
    }
  | { kind: 'refused'; reason: string };

/** Environment for laptop commands: the daemon's own, minus anything that looks like a secret. */
function commandEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY/i.test(k)) delete env[k];
  }
  return env;
}

function runCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  outputFile: string,
): Promise<ToolOutcome> {
  return new Promise((resolve) => {
    fs.mkdirSync(path.dirname(outputFile), { recursive: true, mode: 0o700 });
    const out = fs.createWriteStream(outputFile, { mode: 0o600 });
    let stdout = '';
    let stderr = '';
    const [shell, shellArgs] =
      process.platform === 'win32'
        ? ['cmd.exe', ['/d', '/s', '/c', command]]
        : ['/bin/sh', ['-c', command]];
    const child = spawn(shell, shellArgs, {
      cwd,
      env: commandEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      shell: false,
    });
    child.stdout.on('data', (d: Buffer) => {
      out.write(d);
      stdout = (stdout + d.toString()).slice(-TAIL);
    });
    child.stderr.on('data', (d: Buffer) => {
      out.write(d);
      stderr = (stderr + d.toString()).slice(-TAIL);
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, timeoutMs);
    const finish = (code: number | null) => {
      clearTimeout(timer);
      out.end();
      resolve({
        kind: 'result',
        ok: code === 0 && !timedOut,
        exit_code: code,
        stdout_tail: stdout,
        stderr_tail: timedOut
          ? `${stderr}\n(killed after ${Math.round(timeoutMs / 1000)} s)`
          : stderr,
        output_ref: outputFile,
      });
    };
    child.on('error', (e) => {
      stderr += e.message;
      finish(127);
    });
    child.on('close', (code) => finish(code));
  });
}

/** Run one tool call under the allowlist. Never throws: refusals are outcomes too. */
export async function runTool(
  list: Allowlist,
  tool: string,
  args: Record<string, unknown>,
  opts: { outputDir: string; callId: string; home?: string },
): Promise<ToolOutcome> {
  try {
    switch (tool) {
      case 'laptop_status':
        return {
          kind: 'result',
          ok: true,
          data: {
            hostname: os.hostname(),
            platform: `${os.platform()} ${os.release()}`,
            everlit: EVERLIT_VERSION,
            folders: list.folders,
            commands: list.commands,
            read_files: list.readFiles,
            timeout_seconds: list.timeoutSeconds,
          },
        };
      case 'laptop_run': {
        const command = checkCommand(list, String(args.command ?? ''));
        const cwd = checkCwd(list, typeof args.cwd === 'string' ? args.cwd : undefined, opts.home);
        const asked =
          typeof args.timeout_seconds === 'number' && args.timeout_seconds > 0
            ? args.timeout_seconds
            : list.timeoutSeconds;
        const timeout = Math.min(asked, list.timeoutSeconds) * 1000;
        return await runCommand(
          command,
          cwd,
          timeout,
          path.join(opts.outputDir, `${opts.callId}.log`),
        );
      }
      case 'laptop_read_file': {
        const file = checkReadPath(list, String(args.path ?? ''), opts.home);
        const size = fs.statSync(file).size;
        if (size > MAX_READ)
          return {
            kind: 'refused',
            reason: `${args.path} is ${Math.round(size / 1024)} KB; the limit is 1 MB`,
          };
        return { kind: 'result', ok: true, content: fs.readFileSync(file, 'utf8') };
      }
      default:
        return { kind: 'refused', reason: `unknown tool ${tool}` };
    }
  } catch (e) {
    if (e instanceof Refusal) return { kind: 'refused', reason: e.message };
    return { kind: 'result', ok: false, stderr_tail: (e as Error).message };
  }
}
