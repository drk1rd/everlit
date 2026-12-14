import { exec } from '@everlit/core';
import { ApiClient } from './api.js';
import { readDevice } from './device.js';
import { CliError, type Io } from './io.js';

function isLoopback(url: string): boolean {
  const h = new URL(url).hostname;
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

/** The host is reached over Tailscale; say so plainly when it is down. */
export async function checkTailscale(io: Io, hostUrl: string): Promise<void> {
  if (isLoopback(hostUrl) || io.env.EVERLIT_SKIP_TAILSCALE === '1') return;
  const r = await exec('tailscale', ['status', '--json'], {
    check: false,
    timeoutMs: 10_000,
  }).catch(() => null);
  if (!r)
    throw new CliError(
      'Tailscale is not installed on this laptop. Install it and sign in to your tailnet.',
    );
  let state = '';
  try {
    state = (JSON.parse(r.stdout) as { BackendState?: string }).BackendState ?? '';
  } catch {
    // fall through
  }
  if (state !== 'Running')
    throw new CliError(
      `Tailscale is not connected (${state || 'not running'}). Run "tailscale up" and try again.`,
    );
}

/** The paired host and an API client for it, after checking the network. */
export async function connected(
  io: Io,
): Promise<{ api: ApiClient; token: string; hostUrl: string }> {
  const d = readDevice(io);
  await checkTailscale(io, d.host_url);
  return { api: new ApiClient(d.host_url, d.token), token: d.token, hostUrl: d.host_url };
}
