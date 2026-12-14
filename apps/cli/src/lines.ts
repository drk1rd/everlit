import readline from 'node:readline';
import type { Io } from './io.js';

/** One reader per stdin, shared by prompts and the plain session so no line is lost. */
export class LineReader {
  private queue: string[] = [];
  private waiters: ((l: string | null) => void)[] = [];
  private listeners: ((l: string) => void)[] = [];
  private closed = false;
  private rl: readline.Interface;

  constructor(input: NodeJS.ReadableStream) {
    this.rl = readline.createInterface({ input, terminal: false });
    this.rl.on('line', (line) => {
      if (this.listeners.length) this.listeners.forEach((l) => l(line));
      else {
        const w = this.waiters.shift();
        if (w) w(line);
        else this.queue.push(line);
      }
    });
    this.rl.on('close', () => {
      this.closed = true;
      this.waiters.splice(0).forEach((w) => w(null));
      this.closeListeners.forEach((l) => l());
    });
  }

  private closeListeners: (() => void)[] = [];

  /** The next line, or null at end of input. */
  next(): Promise<string | null> {
    const l = this.queue.shift();
    if (l !== undefined) return Promise.resolve(l);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Switch to push mode: queued lines are delivered first. */
  onLine(cb: (line: string) => void): void {
    this.listeners.push(cb);
    for (const l of this.queue.splice(0)) cb(l);
  }

  onClose(cb: () => void): void {
    if (this.closed) cb();
    else this.closeListeners.push(cb);
  }

  close(): void {
    this.rl.close();
  }
}

const readers = new WeakMap<object, LineReader>();

export function linesOf(io: Io): LineReader {
  let r = readers.get(io.stdin);
  if (!r) readers.set(io.stdin, (r = new LineReader(io.stdin)));
  return r;
}

/** Ask a question and read one line. */
export async function ask(io: Io, question: string): Promise<string | null> {
  io.stdout.write(question);
  return linesOf(io).next();
}
