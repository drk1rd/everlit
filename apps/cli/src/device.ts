import fs from 'node:fs';
import path from 'node:path';
import { deviceFileSchema, parseConfig, type DeviceFile } from '@everlit/core';
import { CliError, type Io } from './io.js';

export function everlitDir(io: Io): string {
  return io.env.EVERLIT_HOME ?? path.join(io.home, '.everlit');
}

export function deviceFilePath(io: Io): string {
  return path.join(everlitDir(io), 'device.json');
}

/** ~/.everlit/device.json: the host URL and this laptop's device token. */
export function readDevice(io: Io): DeviceFile {
  const file = deviceFilePath(io);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    throw new CliError(
      'This laptop is not paired yet. On the dashboard choose Devices → Pair a device, then run the command it shows (everlit login <code> --host <url>).',
    );
  }
  return parseConfig(deviceFileSchema, JSON.parse(raw), file);
}

export function writeDevice(io: Io, d: DeviceFile): void {
  const dir = everlitDir(io);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = deviceFilePath(io);
  fs.writeFileSync(file, `${JSON.stringify(d, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}
