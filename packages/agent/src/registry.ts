import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { EverlitError, NotFoundError } from '@everlit/core';
import type { AgentAdapter } from './types.js';

/** The minimal logger adapters receive (pino satisfies it). */
export interface AdapterLogger {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

/** What the host hands to an adapter plugin when creating it. */
export interface AgentPluginContext {
  /** The id this agent is registered under (from config). */
  id: string;
  logger: AdapterLogger;
  /** A private directory the adapter may use for state. */
  dataDir: string;
  /** Host environment (the agent's API keys live here). */
  env: Readonly<Record<string, string | undefined>>;
  everlitVersion: string;
}

/**
 * A plugin module's default export (or named export `plugin`):
 *
 *   import { defineAgentPlugin } from '@everlit/agent';
 *   export default defineAgentPlugin({
 *     create(ctx, options) { return new MyAdapter(ctx, options); },
 *   });
 */
export interface AgentPlugin<O = unknown> {
  /** Validates the `options` block from config before create() sees it. */
  options?: z.ZodType<O>;
  create(ctx: AgentPluginContext, options: O): AgentAdapter | Promise<AgentAdapter>;
}

export function defineAgentPlugin<O>(plugin: AgentPlugin<O>): AgentPlugin<O> {
  return plugin;
}

const capabilitiesSchema = z.object({
  modes: z.enum(['native', 'emulated']),
  interrupt: z.boolean(),
  resume: z.boolean(),
  permissions: z.enum(['per_tool', 'none']),
  cost: z.boolean(),
  hands: z.enum(['mcp', 'none']),
  toolEnv: z.enum(['tools_only', 'process', 'none']),
  streaming: z.boolean(),
});

const adapterShape = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, 'must be lowercase letters, digits and dashes'),
  displayName: z.string().min(1),
  capabilities: capabilitiesSchema,
  start: z.custom<AgentAdapter['start']>((v) => typeof v === 'function', 'must be a function'),
});

/** Check that an object really implements AgentAdapter (plugins are untrusted input). */
export function validateAdapter(candidate: unknown, source: string): AgentAdapter {
  const r = adapterShape.safeParse(candidate);
  if (!r.success) {
    const problems = r.error.issues
      .map((i) => `${i.path.join('.') || '(adapter)'}: ${i.message}`)
      .join('; ');
    throw new EverlitError(
      'agent_plugin_invalid',
      `${source} is not a valid agent adapter: ${problems}`,
    );
  }
  return candidate as AgentAdapter;
}

/**
 * Load an adapter from a plugin module: an absolute or relative path (resolved against
 * `baseDir`) or a package name. The module's default export (or `plugin`) is an AgentPlugin.
 */
export async function loadAgentPlugin(
  specifier: string,
  baseDir: string,
  ctx: AgentPluginContext,
  rawOptions: unknown,
): Promise<AgentAdapter> {
  const isPath = specifier.startsWith('.') || path.isAbsolute(specifier);
  const url = isPath ? pathToFileURL(path.resolve(baseDir, specifier)).href : specifier;
  let mod: Record<string, unknown>;
  try {
    mod = (await import(url)) as Record<string, unknown>;
  } catch (err) {
    throw new EverlitError(
      'agent_plugin_load',
      `cannot load agent plugin ${specifier}: ${(err as Error).message}`,
    );
  }
  const plugin = (mod.default ?? mod.plugin) as AgentPlugin | undefined;
  if (!plugin || typeof plugin.create !== 'function') {
    throw new EverlitError(
      'agent_plugin_invalid',
      `${specifier} must export an agent plugin (default export with a create() function)`,
    );
  }
  let options: unknown = rawOptions ?? {};
  if (plugin.options) {
    const r = plugin.options.safeParse(options);
    if (!r.success) {
      throw new EverlitError(
        'agent_plugin_options',
        `options for agent "${ctx.id}" are invalid: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      );
    }
    options = r.data;
  }
  const adapter = validateAdapter(await plugin.create(ctx, options), specifier);
  if (adapter.id !== ctx.id) {
    // The config's id wins, so two instances of one plugin can be registered side by side.
    (adapter as { id: string }).id = ctx.id;
  }
  return adapter;
}

export interface AgentInfo {
  id: string;
  displayName: string;
  capabilities: AgentAdapter['capabilities'];
  default: boolean;
}

/** Every agent the host can run, by id. */
export class AgentRegistry {
  private adapters = new Map<string, AgentAdapter>();
  private defaultId: string | undefined;

  register(adapter: AgentAdapter): void {
    validateAdapter(adapter, `agent "${adapter.id}"`);
    if (this.adapters.has(adapter.id)) {
      throw new EverlitError(
        'agent_duplicate',
        `an agent with id "${adapter.id}" is already registered`,
      );
    }
    this.adapters.set(adapter.id, adapter);
    this.defaultId ??= adapter.id;
  }

  has(id: string): boolean {
    return this.adapters.has(id);
  }

  get(id: string): AgentAdapter | undefined {
    return this.adapters.get(id);
  }

  require(id: string): AgentAdapter {
    const a = this.adapters.get(id);
    if (!a) throw new NotFoundError(`agent "${id}"`);
    return a;
  }

  setDefault(id: string): void {
    this.require(id);
    this.defaultId = id;
  }

  get defaultAgentId(): string | undefined {
    return this.defaultId;
  }

  list(): AgentInfo[] {
    return [...this.adapters.values()].map((a) => ({
      id: a.id,
      displayName: a.displayName,
      capabilities: a.capabilities,
      default: a.id === this.defaultId,
    }));
  }

  /** A plain record for the runner. */
  asRecord(): Record<string, AgentAdapter> {
    return Object.fromEntries(this.adapters);
  }

  async disposeAll(): Promise<void> {
    await Promise.allSettled([...this.adapters.values()].map((a) => a.dispose?.()));
  }
}
