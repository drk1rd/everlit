import os from 'node:os';

/** Everything a command touches outside itself, so tests can run commands in-process. */
export interface Io {
  stdout: NodeJS.WritableStream & { isTTY?: boolean; columns?: number };
  stderr: NodeJS.WritableStream;
  stdin: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (on: boolean) => void };
  env: NodeJS.ProcessEnv;
  cwd: string;
  home: string;
  /** Ends the current interactive command (tests use it to "kill the terminal"). */
  signal?: AbortSignal;
}

export function processIo(): Io {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
    env: process.env,
    cwd: process.cwd(),
    home: os.homedir(),
  };
}

export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
    this.name = 'CliError';
  }
}

export function out(io: Io, text = ''): void {
  io.stdout.write(`${text}\n`);
}

export function err(io: Io, text: string): void {
  io.stderr.write(`${text}\n`);
}

/** ANSI colour helpers, off when not a terminal or NO_COLOR is set. */
export function colors(io: Io) {
  const on = !!io.stdout.isTTY && !io.env.NO_COLOR;
  const wrap = (code: string) => (s: string) => (on ? `\u001b[${code}m${s}\u001b[0m` : s);
  return {
    dim: wrap('2'),
    bold: wrap('1'),
    red: wrap('31'),
    green: wrap('32'),
    yellow: wrap('33'),
    blue: wrap('34'),
    magenta: wrap('35'),
    cyan: wrap('36'),
  };
}
export type Colors = ReturnType<typeof colors>;
