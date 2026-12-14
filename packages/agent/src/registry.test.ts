import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  AgentRegistry,
  FakeAdapter,
  loadAgentPlugin,
  runHandsMcpShim,
  serveHandsSocket,
  validateAdapter,
  type AgentPluginContext,
  type HandsToolset,
} from './index.js';

const ctx = (id: string): AgentPluginContext => ({
  id,
  logger: { debug() {}, info() {}, warn() {}, error() {} },
  dataDir: os.tmpdir(),
  env: {},
  everlitVersion: '0.0.0',
});

describe('AgentRegistry', () => {
  it('registers, lists and picks a default', () => {
    const r = new AgentRegistry();
    r.register(new FakeAdapter());
    expect(r.defaultAgentId).toBe('fake');
    expect(() => r.register(new FakeAdapter())).toThrow(/already registered/);
    expect(r.list()[0]).toMatchObject({ id: 'fake', default: true });
    expect(() => r.require('nope')).toThrow(/not found/);
  });

  it('rejects objects that are not adapters', () => {
    expect(() => validateAdapter({ id: 'X Bad', start: 1 }, 'thing')).toThrow(
      /not a valid agent adapter/,
    );
  });
});

describe('loadAgentPlugin', () => {
  it('loads a plugin module from a path, validates options and applies the config id', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-plugin-'));
    fs.writeFileSync(
      path.join(dir, 'my-agent.mjs'),
      `export default {
        create(ctx, options) {
          return {
            id: 'my-agent',
            displayName: 'My agent ' + options.flavor,
            capabilities: { modes: 'emulated', interrupt: false, resume: false, permissions: 'none',
              cost: false, hands: 'none', toolEnv: 'process', streaming: false },
            start() { throw new Error('not in this test'); },
          };
        },
      };`,
    );
    const a = await loadAgentPlugin('./my-agent.mjs', dir, ctx('custom'), { flavor: 'mint' });
    expect(a.id).toBe('custom');
    expect(a.displayName).toBe('My agent mint');
    await expect(loadAgentPlugin('./missing.mjs', dir, ctx('x'), {})).rejects.toThrow(
      /cannot load/,
    );
    fs.writeFileSync(path.join(dir, 'bad.mjs'), 'export const nothing = 1;');
    await expect(loadAgentPlugin('./bad.mjs', dir, ctx('x'), {})).rejects.toThrow(
      /must export an agent plugin/,
    );
  });
});

describe('hands over MCP', () => {
  it('serves tools/list and forwards tools/call to the session toolset', async () => {
    const calls: unknown[] = [];
    const toolset: HandsToolset = {
      async call(tool, args) {
        calls.push([tool, args]);
        return { ok: true, exit_code: 0, stdout_tail: 'tests passed' };
      },
    };
    const sock = await serveHandsSocket(toolset);
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: Record<string, unknown>[] = [];
    let buf = '';
    output.on('data', (d: Buffer) => {
      buf += d.toString();
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        lines.push(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
        buf = buf.slice(nl + 1);
      }
    });
    const done = runHandsMcpShim(
      { EVERLIT_HANDS_SOCKET: sock.socketPath, EVERLIT_HANDS_TOKEN: sock.token },
      input,
      output,
    );
    const rpc = (id: number, method: string, params: object = {}) =>
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const until = async (n: number) => {
      for (let i = 0; i < 200 && lines.length < n; i++) await new Promise((r) => setTimeout(r, 10));
    };

    rpc(1, 'initialize', { protocolVersion: '2025-06-18' });
    rpc(2, 'tools/list');
    rpc(3, 'tools/call', { name: 'laptop_run', arguments: { command: 'npm test' } });
    await until(3);
    expect(
      (lines[1] as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name),
    ).toEqual(['laptop_status', 'laptop_run', 'laptop_read_file']);
    expect(lines[2]).toMatchObject({ id: 3, result: { isError: false } });
    expect(JSON.stringify(lines[2])).toContain('tests passed');
    expect(calls).toEqual([['laptop_run', { command: 'npm test' }]]);
    input.end();
    await done;
    await sock.close();
  });

  it('refuses a wrong token', async () => {
    const sock = await serveHandsSocket({ call: async () => ({ ok: true }) });
    const input = new PassThrough();
    const output = new PassThrough();
    let text = '';
    output.on('data', (d: Buffer) => (text += d.toString()));
    const done = runHandsMcpShim(
      { EVERLIT_HANDS_SOCKET: sock.socketPath, EVERLIT_HANDS_TOKEN: 'wrong' },
      input,
      output,
    );
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'laptop_status' } })}\n`,
    );
    for (let i = 0; i < 100 && !text; i++) await new Promise((r) => setTimeout(r, 10));
    expect(text).toContain('bad token');
    input.end();
    await done;
    await sock.close();
  });
});
