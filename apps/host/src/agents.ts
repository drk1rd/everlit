import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVERLIT_VERSION, type HostConfig } from '@everlit/core';
import {
  AgentRegistry,
  FakeAdapter,
  loadAgentPlugin,
  type AgentAdapter,
  type FakeScript,
  type StartInput,
} from '@everlit/agent';
import { AcpAdapter } from '@everlit/adapter-acp';
import { ClaudeAdapter } from '@everlit/adapter-claude';
import type { Logger } from './logger.js';
import type { HandsMcpLauncher } from './runner/runner.js';

export interface BuildAgentsOptions {
  config: HostConfig;
  /** Directory of the config file; module paths are relative to it. */
  configDir: string;
  logger: Logger;
  env?: Record<string, string | undefined>;
  /** Built-in adapters (the Claude adapter, from P4). */
  builtins?: AgentAdapter[];
  /** Register the scripted fake agent (development and tests only). */
  includeFake?: boolean;
}

/**
 * Build the agent registry: built-in adapters, then every agent in config.yaml's
 * `agents.available` (ACP agents and plugin modules). A broken plugin is logged and skipped so
 * one bad entry never stops the host.
 */
export async function buildAgentRegistry(opts: BuildAgentsOptions): Promise<AgentRegistry> {
  const registry = new AgentRegistry();
  const env = opts.env ?? process.env;
  for (const a of opts.builtins ?? []) registry.register(a);
  if (opts.includeFake) registry.register(new FakeAdapter(devFakeScript));

  for (const def of opts.config.agents.available) {
    const log = opts.logger.child({ agent: def.id });
    try {
      if (def.type === 'acp') {
        const adapter = new AcpAdapter({
          id: def.id,
          displayName: def.display_name ?? def.id,
          command: def.command,
          args: def.args,
          env: def.env,
          ...(def.modes ? { modes: def.modes } : {}),
          ...(def.auth_method ? { authMethod: def.auth_method } : {}),
          startupTimeoutMs: def.startup_timeout_seconds * 1000,
          logger: log,
        });
        registry.register(adapter);
        // Learn whether it can resume conversations; failures only mean it is not set up yet.
        void adapter
          .probe()
          .then((p) =>
            p.ok
              ? log.info({ version: p.version }, p.message ?? 'agent ready')
              : log.warn({}, `agent not ready: ${p.message}`),
          );
      } else {
        const adapter = await loadAgentPlugin(
          def.module,
          opts.configDir,
          {
            id: def.id,
            logger: log,
            dataDir: path.join(opts.config.data_dir, 'agents', def.id),
            env,
            everlitVersion: EVERLIT_VERSION,
          },
          def.options,
        );
        registry.register(adapter);
      }
    } catch (err) {
      log.error({ err }, `agent "${def.id}" could not be loaded and is unavailable`);
    }
  }

  if (registry.has(opts.config.agents.default)) registry.setDefault(opts.config.agents.default);
  else if (registry.list().length) {
    opts.logger.warn(
      { wanted: opts.config.agents.default, using: registry.defaultAgentId },
      'the configured default agent is not available',
    );
  }
  return registry;
}

/** The built-in Claude agent, configured from config.yaml's `claude` block and the env file. */
export function claudeBuiltin(
  config: HostConfig,
  apiKey: string | undefined,
  logger: Logger,
): ClaudeAdapter {
  return new ClaudeAdapter({
    ...(apiKey ? { apiKey } : {}),
    model: config.claude.model,
    effort: config.claude.effort,
    configDir: path.join(config.data_dir, 'claude'),
    ...(config.claude.executable ? { executablePath: config.claude.executable } : {}),
    logger: logger.child({ agent: 'claude' }),
  });
}

/**
 * The development fake agent's behaviour, chosen by words in the first message:
 * "[approval]" asks to run a command first, "[slow]" keeps working until stopped, "[edit]" writes
 * a file; anything else answers and then echoes each message.
 */
export function devFakeScript(input: StartInput): FakeScript {
  const m = input.firstMessage;
  if (m.includes('[approval]')) {
    return {
      turns: [
        [
          { text: 'I need to build first.' },
          { tool: 'Bash', input: { command: 'pnpm build' } },
          { text: 'Built. ## Summary\nBuilt it.\n## Lessons\n- none' },
        ],
      ],
      afterScript: 'echo',
      costPerTurn: 0.02,
    };
  }
  if (m.includes('[slow]')) {
    return {
      turns: [[{ text: 'Working on it…' }, { wait: 600_000 }, { text: 'done' }]],
      afterScript: 'echo',
    };
  }
  return {
    turns: [[{ text: 'Here is my plan: start small, test as I go.' }]],
    afterScript: 'echo',
    costPerTurn: 0.01,
  };
}

/** How out-of-process agents launch the hands MCP shim: this host's own hands-mcp entry. */
export function handsMcpLauncher(): HandsMcpLauncher {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return { command: process.execPath, args: [path.join(here, 'hands-mcp.js')] };
}
