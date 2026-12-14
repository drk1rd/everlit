import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { ConfigError } from './errors.js';
import { formatZodError } from './zod-format.js';

// ---------------------------------------------------------------------------
// Server: /etc/everlit/config.yaml
// ---------------------------------------------------------------------------

const agentId = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,31}$/, 'must be lowercase letters, digits and dashes (max 32)');

/**
 * An agent the host can run besides the built-in ones (ADR 0003):
 * - acp: any agent that speaks the Agent Client Protocol over stdio (Gemini CLI, Codex via
 *   codex-acp, OpenCode, Copilot CLI, ...).
 * - module: a JavaScript module exporting an Everlit agent plugin.
 */
export const agentDefinitionSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('acp'),
      id: agentId,
      display_name: z.string().min(1).optional(),
      /** Program to launch, e.g. "gemini" or an absolute path. */
      command: z.string().min(1),
      args: z.array(z.string()).default([]),
      /** Extra environment for the agent process (values may reference ${HOST_ENV_VAR}). */
      env: z.record(z.string(), z.string()).default({}),
      /** The agent's mode ids for Everlit's plan and build modes; omit to emulate plan mode. */
      modes: z
        .object({ plan: z.string().min(1), build: z.string().min(1) })
        .strict()
        .optional(),
      /** An authMethods id to use if the agent asks for authentication. */
      auth_method: z.string().min(1).optional(),
      startup_timeout_seconds: z.number().int().positive().max(600).default(60),
    })
    .strict(),
  z
    .object({
      type: z.literal('module'),
      id: agentId,
      /** A path (relative to the config file) or a package name. */
      module: z.string().min(1),
      options: z.record(z.string(), z.unknown()).default({}),
    })
    .strict(),
]);
export type AgentDefinition = z.infer<typeof agentDefinitionSchema>;

/**
 * Agents with a known Agent Client Protocol launch command (v0.2). `- { preset: codex }` in
 * config.yaml expands to the full acp definition. Keys go in /etc/everlit/everlit.env.
 * Sources: agentclientprotocol.com's agent list and each project's documentation.
 */
export const agentPresets = {
  codex: {
    display_name: 'Codex',
    // The maintained adapter (Zed's @zed-industries/codex-acp was archived in July 2026).
    command: 'npx',
    args: ['-y', '@agentclientprotocol/codex-acp'],
    // A headless server cannot do the ChatGPT browser login: use CODEX_API_KEY or OPENAI_API_KEY.
    env: { NO_BROWSER: '1' },
    startup_timeout_seconds: 180,
    keys: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
    install: 'nothing: npx fetches @agentclientprotocol/codex-acp on first use',
  },
  gemini: {
    display_name: 'Gemini CLI',
    command: 'gemini',
    args: ['--acp'],
    env: {},
    startup_timeout_seconds: 60,
    keys: ['GEMINI_API_KEY'],
    install: 'npm i -g @google/gemini-cli',
  },
  opencode: {
    display_name: 'OpenCode',
    command: 'opencode',
    args: ['acp'],
    env: {},
    startup_timeout_seconds: 60,
    keys: [],
    install: 'see opencode.ai',
  },
  copilot: {
    display_name: 'GitHub Copilot CLI',
    command: 'copilot',
    args: ['--acp', '--stdio'],
    env: {},
    startup_timeout_seconds: 60,
    keys: [],
    install: 'npm i -g @github/copilot',
  },
} as const;
export type AgentPreset = keyof typeof agentPresets;

const presetEntrySchema = z
  .object({
    preset: z.enum(Object.keys(agentPresets) as [AgentPreset, ...AgentPreset[]]),
    id: agentId.optional(),
    display_name: z.string().min(1).optional(),
    env: z.record(z.string(), z.string()).default({}),
    modes: z
      .object({ plan: z.string().min(1), build: z.string().min(1) })
      .strict()
      .optional(),
    auth_method: z.string().min(1).optional(),
    startup_timeout_seconds: z.number().int().positive().max(600).optional(),
  })
  .strict()
  .transform((p): AgentDefinition => {
    const base = agentPresets[p.preset];
    return {
      type: 'acp',
      id: p.id ?? p.preset,
      display_name: p.display_name ?? base.display_name,
      command: base.command,
      args: [...base.args],
      env: { ...base.env, ...p.env },
      ...(p.modes ? { modes: p.modes } : {}),
      ...(p.auth_method ? { auth_method: p.auth_method } : {}),
      startup_timeout_seconds: p.startup_timeout_seconds ?? base.startup_timeout_seconds,
    };
  });

/** An entry under agents.available: a full definition, or `{ preset: … }`. */
export const agentEntrySchema = z.union([presetEntrySchema, agentDefinitionSchema]);

export const hostConfigSchema = z
  .object({
    data_dir: z.string().min(1).default('/var/lib/everlit'),
    /** `tailscale` binds to the Tailscale address only; `localhost` is for development. */
    listen: z.union([z.enum(['tailscale', 'localhost']), z.ipv4(), z.ipv6()]).default('tailscale'),
    port: z.number().int().min(1).max(65535).default(7420),
    public_url: z.url(),
    /**
     * Where Preview links listen: 'tailscale' (the server's Tailscale address, for production
     * behind Tailscale Serve), 'loopback' (::1, development), an explicit IP, or 'auto' (the
     * listen address when it is the Tailscale one, otherwise loopback).
     */
    preview: z
      .object({
        bind: z
          .union([z.enum(['auto', 'tailscale', 'loopback']), z.ipv4(), z.ipv6()])
          .default('auto'),
      })
      .strict()
      .prefault({}),
    /**
     * v0.2: the dashboard on the public internet, for phones without Tailscale. Off by default.
     * The host serves a restricted copy of the app on 127.0.0.1:<port> (the dashboard and the
     * browser API behind sign-in; no device tokens, laptop daemon, pairing, setup or previews),
     * and Tailscale Funnel publishes it at `url`. `everlit server public on|off` manages it.
     */
    public: z
      .object({
        enabled: z.boolean().default(false),
        port: z.number().int().min(1).max(65535).default(7421),
        /** The public address; default: public_url's host on port 8443 (Funnel's other port). */
        url: z.url().optional(),
      })
      .strict()
      .prefault({}),
    /** How laptops reach session worktrees for the live mirror (Mutagen over Tailscale SSH). */
    mirror: z
      .object({
        /** The unprivileged user Everlit runs as on the server. */
        ssh_user: z.string().min(1).default('everlit'),
        /** Defaults to the public_url host name (the tailnet name). */
        ssh_host: z.string().min(1).optional(),
      })
      .strict()
      .prefault({}),
    /** The built-in Claude agent. */
    claude: z
      .object({
        model: z.string().min(1).default('claude-opus-5-5'),
        effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('high'),
        /** Use this Claude Code executable instead of the one bundled with the Agent SDK. */
        executable: z.string().min(1).optional(),
      })
      .strict()
      .prefault({}),
    agents: z
      .object({
        /** The agent new sessions use unless they pick one. */
        default: agentId.default('claude'),
        available: z.array(agentEntrySchema).default([]),
      })
      .strict()
      .prefault({})
      .refine(
        (a) => new Set(a.available.map((d) => d.id)).size === a.available.length,
        'agent ids must be unique',
      ),
  })
  .strict();
export type HostConfig = z.infer<typeof hostConfigSchema>;

// ---------------------------------------------------------------------------
// Server secrets: /etc/everlit/everlit.env
// ---------------------------------------------------------------------------

/** An optional env value where `KEY=` (empty, as the installer writes placeholders) means unset. */
const optionalValue = z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional());

export const hostSecretsSchema = z.object({
  ANTHROPIC_API_KEY: optionalValue,
  EVERLIT_SECRET_KEY: z.string().min(32, 'must be at least 32 characters'),
  TELEGRAM_BOT_TOKEN: optionalValue,
});
export type HostSecrets = z.infer<typeof hostSecretsSchema>;

// ---------------------------------------------------------------------------
// Settings edited on the dashboard (stored in the settings table)
// ---------------------------------------------------------------------------

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM (24-hour)');
const timezone = z.string().refine((tz) => {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}, 'must be an IANA time zone such as Europe/London');

export const settingsSchema = z.object({
  runner: z
    .object({
      max_parallel_sessions: z.number().int().min(1).max(32).default(2),
      default_budget_usd: z.number().positive().default(3),
      default_max_turns: z.number().int().positive().default(120),
      approval_timeout_minutes: z.number().int().positive().default(30),
      /** Stop starting new sessions for the day once today's spend reaches this. 0 = no cap. */
      daily_spend_cap_usd: z.number().min(0).default(0),
    })
    .prefault({}),
  queue: z.object({ tonight_starts_at: hhmm.default('01:00') }).prefault({}),
  report: z
    .object({
      send_at: hhmm.default('07:30'),
      timezone: timezone.default('Europe/London'),
    })
    .prefault({}),
  telegram: z.object({ chat_id: z.number().int().nullable().default(null) }).prefault({}),
});
export type Settings = z.infer<typeof settingsSchema>;
export const defaultSettings: Settings = settingsSchema.parse({});

// ---------------------------------------------------------------------------
// Laptop: ~/.everlit/hands.yaml (only the laptop can change this)
// ---------------------------------------------------------------------------

export const handsConfigSchema = z
  .object({
    folders: z.array(z.string().min(1)).default([]),
    commands: z.array(z.object({ match: z.string().min(1) }).strict()).default([]),
    read_files: z.boolean().default(false),
    timeout_seconds: z.number().int().positive().max(86_400).default(600),
  })
  .strict();
export type HandsConfig = z.infer<typeof handsConfigSchema>;

// ---------------------------------------------------------------------------
// Per repo: policy (.everlit/policy.yaml or the Repo page)
// ---------------------------------------------------------------------------

export const policySchema = z
  .object({
    allow: z.array(z.string().min(1)).default([]),
    ask: z.array(z.string().min(1)).default([]),
    deny: z.array(z.string().min(1)).default([]),
  })
  .strict();
export type Policy = z.infer<typeof policySchema>;

export const defaultPolicy: Policy = {
  allow: [
    'Read',
    'Glob',
    'Grep',
    'Edit',
    'Write',
    'MultiEdit',
    'NotebookEdit',
    'TodoWrite',
    'Bash(git status*)',
    'Bash(git diff*)',
    'Bash(git log*)',
    'Bash(git add*)',
    'Bash(git commit*)',
    'Bash(ls*)',
  ],
  ask: ['Bash(*)', 'laptop_run', 'laptop_read_file', 'WebFetch', 'WebSearch'],
  deny: ['Bash(git push*)', 'Bash(rm -rf*)', 'Bash(curl*)', 'Bash(wget*)', 'Bash(sudo*)'],
};

// ---------------------------------------------------------------------------
// Per repo: .everlit/env.yaml
// ---------------------------------------------------------------------------

export const envYamlSchema = z
  .object({
    runtimes: z.record(z.string(), z.string()).default({}),
    setup: z.string().optional(),
    services: z.string().optional(),
    env: z.record(z.string(), z.string()).default({}),
    secrets: z
      .array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'must be UPPER_SNAKE_CASE'))
      .default([]),
    check: z.string().optional(),
    ports: z.number().int().min(0).max(50).default(3),
    /**
     * Where sessions run: 'auto' (the default) uses the repo's devcontainer.json when it has one
     * and the host otherwise; 'off' always uses the host; anything else is an image to run in.
     */
    container: z.union([z.literal('auto'), z.literal('off'), z.string().min(1)]).default('auto'),
  })
  .strict();
export type EnvYaml = z.infer<typeof envYamlSchema>;

// ---------------------------------------------------------------------------
// Laptop: ~/.everlit/device.json
// ---------------------------------------------------------------------------

export const deviceFileSchema = z
  .object({
    host_url: z.url(),
    device_id: z.string().min(1),
    token: z.string().min(1),
  })
  .strict();
export type DeviceFile = z.infer<typeof deviceFileSchema>;

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

/** Validate already-parsed data; throws ConfigError with one line per problem. */
export function parseConfig<S extends z.ZodType>(
  schema: S,
  data: unknown,
  label: string,
): z.output<S> {
  const result = schema.safeParse(data ?? {});
  if (!result.success) throw new ConfigError(formatZodError(label, result.error));
  return result.data;
}

/** Read and validate a YAML file. */
export function loadYamlFile<S extends z.ZodType>(schema: S, file: string): z.output<S> {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new ConfigError(
      `${file}: cannot read (${(err as NodeJS.ErrnoException).code ?? 'error'})`,
    );
  }
  let data: unknown;
  try {
    data = parseYaml(text);
  } catch (err) {
    throw new ConfigError(`${file}: not valid YAML: ${(err as Error).message}`);
  }
  return parseConfig(schema, data, file);
}

/** Parse YAML text (for files stored in the database or committed in a repo). */
export function parseYamlText<S extends z.ZodType>(
  schema: S,
  text: string,
  label: string,
): z.output<S> {
  let data: unknown;
  try {
    data = parseYaml(text);
  } catch (err) {
    throw new ConfigError(`${label}: not valid YAML: ${(err as Error).message}`);
  }
  return parseConfig(schema, data, label);
}

/** Parse a KEY=value env file (comments and blank lines allowed, optional quotes). */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    const hash = value.search(/\s+#/);
    if (hash >= 0 && !/^["']/.test(value)) value = value.slice(0, hash).trim();
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    out[key] = value;
  }
  return out;
}

export function loadEnvFile<S extends z.ZodType>(schema: S, file: string): z.output<S> {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new ConfigError(
      `${file}: cannot read (${(err as NodeJS.ErrnoException).code ?? 'error'})`,
    );
  }
  return parseConfig(schema, parseEnvFile(text), file);
}

/** Expand a leading `~` to the home directory. */
export function expandHome(p: string, home: string = os.homedir()): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}
