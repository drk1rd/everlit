import type { Policy } from './config.js';

export type PolicyDecision = 'allow' | 'ask' | 'deny';

/** Hands tools reach the agent as MCP tools named `mcp__<server>__<tool>`; policies use the bare name. */
export function normalizeToolName(name: string): string {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? m[2]! : name;
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 's');
}

/** The string a `Tool(argument)` rule is matched against, for tools that have one. */
function argumentOf(tool: string, input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const i = input as Record<string, unknown>;
  if (tool === 'Bash' && typeof i.command === 'string') return i.command.trim();
  if (tool === 'laptop_run' && typeof i.command === 'string') return i.command.trim();
  if (typeof i.file_path === 'string') return i.file_path;
  if (typeof i.path === 'string') return i.path;
  if (typeof i.url === 'string') return i.url;
  return undefined;
}

/**
 * Does a rule such as `Read`, `Bash(npm test*)` or `laptop_run` match this call?
 * A Bash command that chains several commands (&&, ||, ;, |) matches an allow rule only if
 * every part matches, so `npm test && curl evil` is not allowed by `Bash(npm test*)`.
 */
export function ruleMatches(rule: string, tool: string, input: unknown): boolean {
  const name = normalizeToolName(tool);
  const m = /^([^()]+)\((.*)\)$/s.exec(rule.trim());
  if (!m) return rule.trim() === name;
  if (m[1]!.trim() !== name) return false;
  const arg = argumentOf(name, input);
  if (arg === undefined) return false;
  return globToRegExp(m[2]!).test(arg);
}

function bashParts(command: string): string[] {
  return command
    .split(/&&|\|\||;|\||\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/**
 * Evaluate a tool call against a repo policy. Order: deny wins, then allow, then ask.
 * Anything not mentioned is asked.
 */
export function evaluatePolicy(policy: Policy, tool: string, input: unknown): PolicyDecision {
  const name = normalizeToolName(tool);
  const command =
    (name === 'Bash' || name === 'laptop_run') && input && typeof input === 'object'
      ? (input as { command?: unknown }).command
      : undefined;
  const parts = typeof command === 'string' ? bashParts(command) : null;

  const any = (rules: string[], inp: unknown) => rules.some((r) => ruleMatches(r, name, inp));

  if (parts && parts.length > 1) {
    const each = parts.map((c) => ({ ...(input as object), command: c }));
    if (any(policy.deny, input) || each.some((p) => any(policy.deny, p))) return 'deny';
    if (each.every((p) => any(policy.allow, p))) return 'allow';
    return 'ask';
  }
  if (any(policy.deny, input)) return 'deny';
  if (any(policy.allow, input)) return 'allow';
  return 'ask';
}
