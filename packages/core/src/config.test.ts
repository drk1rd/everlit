import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  defaultSettings,
  envYamlSchema,
  expandHome,
  handsConfigSchema,
  hostConfigSchema,
  hostSecretsSchema,
  loadEnvFile,
  loadYamlFile,
  parseEnvFile,
  parseYamlText,
  settingsSchema,
} from './index.js';

function tmpFile(name: string, content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-core-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

describe('host config', () => {
  it('loads a valid file and fills defaults', () => {
    const file = tmpFile('config.yaml', 'public_url: https://everlit.example.ts.net\n');
    const cfg = loadYamlFile(hostConfigSchema, file);
    expect(cfg).toEqual({
      data_dir: '/var/lib/everlit',
      listen: 'tailscale',
      port: 7420,
      public_url: 'https://everlit.example.ts.net',
      agents: { default: 'claude', available: [] },
      claude: { model: 'claude-opus-5-5', effort: 'high' },
      mirror: { ssh_user: 'everlit' },
      preview: { bind: 'auto' },
      public: { enabled: false, port: 7421 },
    });
  });

  it('accepts pluggable agents and refuses bad definitions', () => {
    const file = tmpFile(
      'config.yaml',
      [
        'public_url: https://everlit.example.ts.net',
        'agents:',
        '  default: gemini',
        '  available:',
        '    - { type: acp, id: gemini, command: gemini, args: ["--acp"], modes: { plan: plan, build: default } }',
        '    - { type: module, id: mine, module: ./agents/mine.js, options: { model: fast } }',
      ].join('\n'),
    );
    const cfg = loadYamlFile(hostConfigSchema, file);
    expect(cfg.agents.available.map((a) => a.id)).toEqual(['gemini', 'mine']);
    expect(cfg.agents.available[0]).toMatchObject({
      args: ['--acp'],
      env: {},
      startup_timeout_seconds: 60,
    });

    const bad = tmpFile(
      'config.yaml',
      'public_url: https://x.ts.net\nagents:\n  available:\n    - { type: rpc, id: Bad }\n',
    );
    expect(() => loadYamlFile(hostConfigSchema, bad)).toThrow(/agents\.available\.0/);
  });

  it('fails with a readable error naming the file and the field', () => {
    const file = tmpFile('config.yaml', 'port: "abc"\npublic_url: nope\nextra: 1\n');
    let err: unknown;
    try {
      loadYamlFile(hostConfigSchema, file);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    const msg = (err as Error).message;
    expect(msg).toContain(file);
    expect(msg).toMatch(/port: .*number/i);
    expect(msg).toMatch(/public_url:/);
    expect(msg).toMatch(/extra/);
  });

  it('reports unreadable files and bad YAML clearly', () => {
    expect(() => loadYamlFile(hostConfigSchema, '/nonexistent/everlit.yaml')).toThrow(
      /cannot read/,
    );
    const bad = tmpFile('config.yaml', 'a: [unclosed\n');
    expect(() => loadYamlFile(hostConfigSchema, bad)).toThrow(/not valid YAML/);
  });
});

describe('env file', () => {
  it('parses KEY=value lines with comments and quotes', () => {
    expect(
      parseEnvFile('# c\nA=1\nB="two words"\nC=three # note\n\nD=\'x=y\'\nnot a line\n'),
    ).toEqual({ A: '1', B: 'two words', C: 'three', D: 'x=y' });
  });

  it('treats empty optional values as unset', () => {
    const file = tmpFile(
      'everlit.env',
      `EVERLIT_SECRET_KEY=${'k'.repeat(40)}\nANTHROPIC_API_KEY=\nTELEGRAM_BOT_TOKEN=\n`,
    );
    const env = loadEnvFile(hostSecretsSchema, file);
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined();
  });

  it('requires a long enough secret key', () => {
    const file = tmpFile('everlit.env', 'EVERLIT_SECRET_KEY=short\n');
    expect(() => loadEnvFile(hostSecretsSchema, file)).toThrow(
      /EVERLIT_SECRET_KEY: must be at least 32/,
    );
  });
});

describe('settings', () => {
  it('has the spec defaults', () => {
    expect(defaultSettings.runner).toMatchObject({
      max_parallel_sessions: 2,
      default_budget_usd: 3,
      default_max_turns: 120,
      approval_timeout_minutes: 30,
    });
    expect(defaultSettings.queue.tonight_starts_at).toBe('01:00');
    expect(defaultSettings.report).toEqual({ send_at: '07:30', timezone: 'Europe/London' });
  });

  it('rejects a bad time and time zone', () => {
    const r = settingsSchema.safeParse({
      queue: { tonight_starts_at: '25:00' },
      report: { timezone: 'Mars/Base' },
    });
    expect(r.success).toBe(false);
  });
});

describe('repo and laptop files', () => {
  it('parses the spec env.yaml example', () => {
    const env = parseYamlText(
      envYamlSchema,
      `runtimes:\n  node: "22"\n  pnpm: "9"\nsetup: pnpm install --frozen-lockfile\nservices: .everlit/services.yml\nenv:\n  DATABASE_URL: postgres://x\nsecrets: [STRIPE_TEST_KEY]\ncheck: pnpm test --run\nports: 3\n`,
      'env.yaml',
    );
    expect(env.runtimes).toEqual({ node: '22', pnpm: '9' });
    expect(env.secrets).toEqual(['STRIPE_TEST_KEY']);
  });

  it('parses the spec hands.yaml example and refuses unknown keys', () => {
    const hands = parseYamlText(
      handsConfigSchema,
      'folders:\n  - ~/code/shop\ncommands:\n  - match: "npm test"\nread_files: true\ntimeout_seconds: 600\n',
      'hands.yaml',
    );
    expect(hands.commands).toEqual([{ match: 'npm test' }]);
    expect(() => parseYamlText(handsConfigSchema, 'shell: true\n', 'hands.yaml')).toThrow(
      ConfigError,
    );
  });

  it('expands ~', () => {
    // The platform's own separator: /home/a/code here, \\home\\a\\code on Windows.
    expect(expandHome('~/code', '/home/a')).toBe(path.join('/home/a', 'code'));
    expect(expandHome('/abs', '/home/a')).toBe('/abs');
  });
});

describe('agent presets (v0.2)', () => {
  const base = { data_dir: '/tmp/x', public_url: 'https://e.example.ts.net' };
  it('expands presets into full Agent Client Protocol definitions', () => {
    const c = hostConfigSchema.parse({
      ...base,
      agents: {
        default: 'claude',
        available: [
          { preset: 'codex' },
          { preset: 'gemini', id: 'gem', env: { GEMINI_MODEL: 'x' } },
          { preset: 'opencode' },
          { preset: 'copilot' },
          { type: 'acp', id: 'mine', command: 'my-agent' },
        ],
      },
    });
    expect(c.agents.available[0]).toEqual({
      type: 'acp',
      id: 'codex',
      display_name: 'Codex',
      command: 'npx',
      args: ['-y', '@agentclientprotocol/codex-acp'],
      env: { NO_BROWSER: '1' },
      startup_timeout_seconds: 180,
    });
    expect(c.agents.available[1]).toMatchObject({
      id: 'gem',
      command: 'gemini',
      args: ['--acp'],
      env: { GEMINI_MODEL: 'x' },
    });
    expect(c.agents.available[2]).toMatchObject({ command: 'opencode', args: ['acp'] });
    expect(c.agents.available[3]).toMatchObject({ command: 'copilot', args: ['--acp', '--stdio'] });
    expect(c.agents.available[4]).toMatchObject({ id: 'mine', args: [] });
  });

  it('names the presets it knows when one is misspelled', () => {
    const r = hostConfigSchema.safeParse({
      ...base,
      agents: { available: [{ preset: 'codexx' }] },
    });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toMatch(/codex/);
  });
});
