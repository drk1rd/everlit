import os from 'node:os';
import path from 'node:path';
import { EVERLIT_VERSION } from '@everlit/core';
import { HandsDaemon } from './daemon.js';

// Standalone entry (the CLI's `everlit hands run` is the usual way to start it).
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log(EVERLIT_VERSION);
  process.exit(0);
}
const dir = process.env.EVERLIT_HOME ?? path.join(os.homedir(), '.everlit');
const daemon = new HandsDaemon({ everlitDir: dir });
daemon.start();
process.on('SIGTERM', () => {
  daemon.stop();
  process.exit(0);
});
process.on('SIGINT', () => {
  daemon.stop();
  process.exit(0);
});
