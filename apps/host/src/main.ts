import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportAgentKeys } from './agent-keys.js';
import {
  ConfigError,
  EVERLIT_VERSION,
  hostConfigSchema,
  hostSecretsSchema,
  loadEnvFile,
  loadYamlFile,
  parseConfig,
  type HostConfig,
  type HostSecrets,
} from '@everlit/core';
import { buildHost } from './host.js';
import { createLogger } from './logger.js';

const HELP = `everlit-host ${EVERLIT_VERSION}

Usage:
  everlit-host [--config /etc/everlit/config.yaml] [--env /etc/everlit/everlit.env]
  everlit-host --dev        run locally on http://127.0.0.1:7420 with data in ./.everlit-dev
  everlit-host --version
`;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Development: a local data dir, a generated secret key, the fake agent alongside Claude. */
function devConfig(): { config: HostConfig; secrets: HostSecrets; configDir: string } {
  const dir = path.resolve(process.env.EVERLIT_DEV_DIR ?? '.everlit-dev');
  fs.mkdirSync(dir, { recursive: true });
  const keyFile = path.join(dir, 'secret.key');
  if (!fs.existsSync(keyFile))
    fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('base64url'), { mode: 0o600 });
  const port = Number(process.env.EVERLIT_PORT ?? 7420);
  const config = parseConfig(
    hostConfigSchema,
    {
      data_dir: path.join(dir, 'data'),
      listen: 'localhost',
      port,
      public_url: process.env.EVERLIT_PUBLIC_URL ?? `http://127.0.0.1:${port}`,
      // Without an API key, new sessions use the scripted fake agent so local development works.
      agents: { default: process.env.ANTHROPIC_API_KEY ? 'claude' : 'fake' },
    },
    'dev config',
  );
  const secrets = parseConfig(
    hostSecretsSchema,
    {
      EVERLIT_SECRET_KEY: fs.readFileSync(keyFile, 'utf8').trim(),
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || undefined,
    },
    'dev secrets',
  );
  return { config, secrets, configDir: dir };
}

async function main(): Promise<void> {
  if (process.argv.includes('--version') || process.argv.includes('-v')) {
    console.log(EVERLIT_VERSION);
    return;
  }
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(HELP);
    return;
  }
  const dev = process.argv.includes('--dev');
  const logger = createLogger();
  let loaded: { config: HostConfig; secrets: HostSecrets; configDir: string };
  if (dev) loaded = devConfig();
  else {
    const configFile = arg('--config') ?? '/etc/everlit/config.yaml';
    const envFile = arg('--env') ?? '/etc/everlit/everlit.env';
    loaded = {
      config: loadYamlFile(hostConfigSchema, configFile),
      secrets: loadEnvFile(hostSecretsSchema, envFile),
      configDir: path.dirname(path.resolve(configFile)),
    };
    // Other keys in everlit.env are for other agents (OPENAI_API_KEY, GEMINI_API_KEY, …):
    // agent processes inherit the host's environment, so put them there. The host's own
    // secrets stay out of it.
    exportAgentKeys(fs.readFileSync(envFile, 'utf8'));
  }
  // The API key lives only in the host's memory and the Claude Code process; never in env for tools.
  delete process.env.ANTHROPIC_API_KEY;

  const here = path.dirname(fileURLToPath(import.meta.url));
  const webDir = [
    process.env.EVERLIT_WEB_DIR,
    path.join(here, 'web'),
    path.join(here, '..', '..', 'web', 'dist'),
  ].find((d): d is string => !!d && fs.existsSync(path.join(d, 'index.html')));
  const host = await buildHost({
    ...loaded,
    logger,
    includeFake: dev,
    ...(webDir ? { webDir } : {}),
  });
  const url = await host.start();
  logger.info(
    { url, public_url: loaded.config.public_url, dashboard: !!webDir },
    `Everlit host ${EVERLIT_VERSION} listening`,
  );

  const stop = async (signal: string) => {
    logger.info({ signal }, 'shutting down');
    await host.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
}

main().catch((err: unknown) => {
  // Configuration problems print as a readable message, not a stack trace.
  if (err instanceof ConfigError) console.error(err.message);
  else console.error(err instanceof Error ? (err.stack ?? err.message) : err);
  process.exit(1);
});
