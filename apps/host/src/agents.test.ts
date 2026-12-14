import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { hostConfigSchema } from '@everlit/core';
import { buildAgentRegistry, claudeBuiltin } from './agents.js';
import { silentLogger } from './logger.js';

describe('buildAgentRegistry', () => {
  it('registers ACP agents and plugin modules from config, skipping broken ones', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-agents-'));
    fs.writeFileSync(
      path.join(dir, 'mine.mjs'),
      `export default { create: (ctx, o) => ({ id: 'x', displayName: 'Mine ' + o.model,
        capabilities: { modes: 'emulated', interrupt: false, resume: false, permissions: 'none', cost: false,
          hands: 'none', toolEnv: 'none', streaming: false }, start() { throw new Error('no'); } }) };`,
    );
    const config = hostConfigSchema.parse({
      public_url: 'https://x.ts.net',
      data_dir: dir,
      agents: {
        default: 'mine',
        available: [
          { type: 'acp', id: 'gemini', command: '/nonexistent/gemini', args: ['--acp'] },
          { type: 'module', id: 'mine', module: './mine.mjs', options: { model: 'fast' } },
          { type: 'module', id: 'broken', module: './missing.mjs' },
        ],
      },
    });
    const reg = await buildAgentRegistry({
      config,
      configDir: dir,
      logger: silentLogger(),
      includeFake: true,
    });
    expect(
      reg
        .list()
        .map((a) => a.id)
        .sort(),
    ).toEqual(['fake', 'gemini', 'mine']);
    expect(reg.defaultAgentId).toBe('mine');
    expect(reg.require('mine').displayName).toBe('Mine fast');
    expect(reg.require('gemini').capabilities.modes).toBe('emulated');
  });
});

describe('the Claude agent reports whether it has an API key', () => {
  const config = hostConfigSchema.parse({
    data_dir: os.tmpdir(),
    listen: 'localhost',
    public_url: 'http://127.0.0.1:7420',
  });
  it('is ready with a key and not ready, with the fix, without one', async () => {
    expect(await claudeBuiltin(config, 'sk-ant-test', silentLogger()).probe!()).toMatchObject({
      ok: true,
    });
    const none = await claudeBuiltin(config, undefined, silentLogger()).probe!();
    expect(none).toMatchObject({ ok: false });
    expect(none.message).toContain('ANTHROPIC_API_KEY');
  });
});
