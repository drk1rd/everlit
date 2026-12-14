import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { hostConfigSchema, loadYamlFile, parseEnvFile } from '@everlit/core';
import { serverInstall, serverPlan } from './commands/server.js';
import type { Io } from './io.js';

// Any existing file stands in for the host bundle in tests.
const __filename_host = new URL(import.meta.url).pathname;

function io(env: Record<string, string>): { io: Io; output: () => string } {
  const stdout = new PassThrough();
  let text = '';
  stdout.on('data', (d: Buffer) => (text += d.toString()));
  return {
    io: {
      stdin: new PassThrough(),
      stdout,
      stderr: stdout,
      env: { NO_COLOR: '1', EVERLIT_HOST_ENTRY: __filename_host, ...env },
      cwd: os.tmpdir(),
      home: os.tmpdir(),
    },
    output: () => text,
  };
}

describe('everlit server install', () => {
  it('plans the user, config, secrets, systemd unit and Tailscale Serve', () => {
    const plan = serverPlan({
      root: '/',
      publicUrl: 'https://everlit.tail1234.ts.net',
      port: 7420,
      user: 'everlit',
      node: '/usr/bin/node',
      hostEntry: '/usr/lib/node_modules/everlit/dist/host.js',
      secrets: { ANTHROPIC_API_KEY: 'sk-ant-x' },
    });
    const unit = plan.files.find((f) => f.path === '/etc/systemd/system/everlit.service')!.content;
    expect(unit).toContain('User=everlit');
    expect(unit).toContain(
      'ExecStart=/usr/bin/node /usr/lib/node_modules/everlit/dist/host.js --config /etc/everlit/config.yaml --env /etc/everlit/everlit.env',
    );
    expect(unit).toContain('NoNewPrivileges=true');
    const env = plan.files.find((f) => f.path === '/etc/everlit/everlit.env')!;
    expect(env.mode).toBe(0o600);
    expect(parseEnvFile(env.content).EVERLIT_SECRET_KEY!.length).toBeGreaterThanOrEqual(40);
    expect(plan.commands.map((c) => c.cmd.join(' '))).toContain(
      'tailscale serve --bg --https=443 http://127.0.0.1:7420',
    );
  });

  it('writes valid files, keeps the owner’s config and secret key on re-install', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-root-'));
    const first = io({ EVERLIT_ROOT: root, ANTHROPIC_API_KEY: 'sk-ant-first' });
    await serverInstall(first.io, { service: false, publicUrl: 'https://everlit.tail1234.ts.net' });
    expect(first.output()).toContain('Everlit is configured');
    const cfgPath = path.join(root, 'etc/everlit/config.yaml');
    const envPath = path.join(root, 'etc/everlit/everlit.env');
    const cfg = loadYamlFile(hostConfigSchema, cfgPath);
    expect(cfg).toMatchObject({
      listen: 'localhost',
      port: 7420,
      public_url: 'https://everlit.tail1234.ts.net',
      preview: { bind: 'tailscale' },
    });
    expect(fs.statSync(envPath).mode & 0o777).toBe(0o600);
    const env1 = parseEnvFile(fs.readFileSync(envPath, 'utf8'));
    expect(env1.ANTHROPIC_API_KEY).toBe('sk-ant-first');

    // The owner edits the config; a re-install (e.g. after upgrading) keeps it and the key.
    fs.appendFileSync(cfgPath, 'agents:\n  default: claude\n');
    const again = io({ EVERLIT_ROOT: root });
    await serverInstall(again.io, { service: false, publicUrl: 'https://everlit.tail1234.ts.net' });
    expect(fs.readFileSync(cfgPath, 'utf8')).toContain('default: claude');
    const env2 = parseEnvFile(fs.readFileSync(envPath, 'utf8'));
    expect(env2.EVERLIT_SECRET_KEY).toBe(env1.EVERLIT_SECRET_KEY);
    expect(env2.ANTHROPIC_API_KEY).toBe('sk-ant-first');
  });

  it('shows the plan with --dry-run and changes nothing', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-root-'));
    const t = io({ EVERLIT_ROOT: root });
    await serverInstall(t.io, { dryRun: true, publicUrl: 'https://x.ts.net' });
    expect(t.output()).toContain('systemctl enable --now everlit.service');
    expect(fs.readdirSync(root)).toEqual([]);
  });
});
