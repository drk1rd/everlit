import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Redactor, Sandbox } from '@everlit/core';

export interface ShellResult {
  code: number;
  durationMs: number;
  /** Last lines of combined output (redacted). */
  tail: string;
  timedOut: boolean;
}

export interface ShellOptions {
  cwd: string;
  env: Record<string, string>;
  /** Combined output is appended here, redacted. */
  logFile?: string;
  redactor?: Redactor;
  timeoutMs?: number;
  label?: string;
  /** Run inside the session's container instead of on the host. */
  sandbox?: Sandbox;
}

/**
 * Run a command line from env.yaml (`setup`, `check`) with /bin/sh. Its output goes to a log
 * file with secret values scrubbed; the caller gets the exit code and a short tail.
 */
export function runShell(command: string, opts: ShellOptions): Promise<ShellResult> {
  const started = Date.now();
  if (opts.logFile) fs.mkdirSync(path.dirname(opts.logFile), { recursive: true });
  const log = opts.logFile ? fs.createWriteStream(opts.logFile, { flags: 'a' }) : null;
  const scrub = (s: string) => (opts.redactor ? opts.redactor.redactString(s) : s);
  log?.write(`\n$ ${scrub(command)}${opts.label ? `   # ${opts.label}` : ''}\n`);
  let tail = '';

  return new Promise((resolve) => {
    const run = opts.sandbox
      ? opts.sandbox.wrap('/bin/sh', ['-c', command], { cwd: opts.cwd, env: opts.env })
      : { command: '/bin/sh', args: ['-c', command], env: opts.env };
    const child = spawn(run.command, run.args, {
      ...(opts.sandbox ? {} : { cwd: opts.cwd }),
      env: run.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    const onData = (d: Buffer) => {
      const text = scrub(d.toString('utf8'));
      log?.write(text);
      tail = (tail + text).slice(-4000);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          try {
            // Kill the whole process group (setup scripts spawn children).
            if (child.pid) process.kill(-child.pid, 'SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
        }, opts.timeoutMs)
      : undefined;
    const finish = (code: number) => {
      if (timer) clearTimeout(timer);
      const durationMs = Date.now() - started;
      log?.write(
        `\n# exit ${code} after ${(durationMs / 1000).toFixed(1)} s${timedOut ? ' (timed out)' : ''}\n`,
      );
      const result = { code, durationMs, tail: tail.split('\n').slice(-40).join('\n'), timedOut };
      // Resolve only once the log is flushed, so callers can read it straight away.
      if (log) log.end(() => resolve(result));
      else resolve(result);
    };
    child.on('error', (err) => {
      onData(Buffer.from(`${err.message}\n`));
      finish(127);
    });
    child.on('close', (code, signal) => finish(code ?? (signal ? 137 : 1)));
  });
}
