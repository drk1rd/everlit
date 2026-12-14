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
  /*
   * Monochrome, like the dashboard: no hues, only weight and contrast, so it reads the same on
   * dark and light terminals. The names say what each call site means, not the colour drawn:
   * errors and warnings are bold, approvals are inverse (the terminal's "solid white"),
   * success is plain, and secondary details are dim.
   */
  const plain = (s: string) => s;
  return {
    dim: wrap('2'),
    bold: wrap('1'),
    red: wrap('1'),
    green: plain,
    yellow: wrap('1'),
    blue: wrap('4'),
    magenta: wrap('7'),
    cyan: wrap('2'),
  };
}
export type Colors = ReturnType<typeof colors>;
