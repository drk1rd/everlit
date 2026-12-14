import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { handsSupervise } from './commands/hands.js';
import type { Io } from './io.js';

describe('everlit hands run --supervise', () => {
  it('starts the daemon again when it exits, and stops when asked', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-sup-'));
    const starts = path.join(dir, 'starts.txt');
    // Stands in for the daemon: records that it started, then dies at once.
    const entry = path.join(dir, 'fake-daemon.mjs');
    fs.writeFileSync(
      entry,
      `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(starts)}, process.argv.slice(2).join(' ') + '\\n');\nprocess.exit(1);\n`,
    );
    const abort = new AbortController();
    const stdout = new PassThrough();
    let text = '';
    stdout.on('data', (d: Buffer) => (text += d.toString()));
    const io = {
      stdin: new PassThrough(),
      stdout,
      stderr: stdout,
      env: { NO_COLOR: '1' },
      cwd: dir,
      home: dir,
      signal: abort.signal,
    } as unknown as Io;
    const running = handsSupervise(io, entry);
    const until = Date.now() + 10_000;
    while (Date.now() < until) {
      const n = fs.existsSync(starts)
        ? fs.readFileSync(starts, 'utf8').trim().split('\n').length
        : 0;
      if (n >= 2) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    abort.abort();
    await running;
    const lines = fs.readFileSync(starts, 'utf8').trim().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines[0]).toBe('hands run');
    expect(text).toMatch(/the daemon exited \(1\); starting it again/);
  }, 20_000);
});
