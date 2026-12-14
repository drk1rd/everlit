import type { HandsResult, HandsToolName } from './types.js';

/** JSON Schema definitions of the laptop tools, shared by every way of exposing them. */
export const handsToolDefinitions: {
  name: HandsToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}[] = [
  {
    name: 'laptop_status',
    description:
      "Check whether the owner's laptop is awake and which commands and folders it allows. Use before relying on laptop tools.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'laptop_run',
    description:
      "Run an allowlisted command on the owner's laptop, for things only the laptop has (a local database, a simulator, hardware). The laptop refuses anything not on its allowlist. If the laptop is asleep the call waits until it wakes.",
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The exact command, e.g. "npm test".' },
        cwd: {
          type: 'string',
          description: 'An allowlisted folder on the laptop, e.g. "~/code/shop".',
        },
        timeout_seconds: { type: 'number', description: 'Optional; the laptop caps it.' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'laptop_read_file',
    description: "Read a text file from an allowlisted folder on the owner's laptop.",
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Path inside an allowlisted folder.' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
];

export function isHandsTool(name: string): name is HandsToolName {
  return handsToolDefinitions.some((t) => t.name === name);
}

/** Render a hands result as text for the agent. */
export function formatHandsResult(r: HandsResult): string {
  if (!r.ok && r.status === 'refused')
    return `Refused by the laptop: ${r.reason ?? 'not on its allowlist'}`;
  if (!r.ok && r.status === 'offline')
    return `The laptop is offline: ${r.reason ?? 'it may be asleep'}`;
  if (!r.ok && r.status === 'timeout')
    return `Timed out on the laptop${r.reason ? `: ${r.reason}` : ''}`;
  const parts: string[] = [];
  if (r.exit_code !== undefined && r.exit_code !== null) parts.push(`exit code ${r.exit_code}`);
  if (r.content !== undefined) parts.push(r.content);
  if (r.data !== undefined) parts.push(JSON.stringify(r.data, null, 2));
  if (r.stdout_tail) parts.push(`stdout (tail):\n${r.stdout_tail}`);
  if (r.stderr_tail) parts.push(`stderr (tail):\n${r.stderr_tail}`);
  if (r.reason) parts.push(r.reason);
  return parts.join('\n\n') || (r.ok ? 'ok' : 'failed');
}
