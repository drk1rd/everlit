import { parseEnvFile } from '@everlit/core';

/** The host's own secrets: never put in the environment that agent processes inherit. */
const HOST_OWN_KEYS = new Set(['ANTHROPIC_API_KEY', 'EVERLIT_SECRET_KEY', 'TELEGRAM_BOT_TOKEN']);

/**
 * Other keys in everlit.env are for other agents (OPENAI_API_KEY, GEMINI_API_KEY, …). Agent
 * processes inherit the host's environment, so they go there. Values already set win.
 */
export function exportAgentKeys(
  envFileText: string,
  target: NodeJS.ProcessEnv = process.env,
): string[] {
  const exported: string[] = [];
  for (const [k, v] of Object.entries(parseEnvFile(envFileText))) {
    if (HOST_OWN_KEYS.has(k) || !v || target[k] !== undefined) continue;
    target[k] = v;
    exported.push(k);
  }
  return exported;
}
