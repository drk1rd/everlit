import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome, handsConfigSchema, parseYamlText, type HandsConfig } from '@everlit/core';

/** The commented starter file written on first run. Nothing is allowed until the owner edits it. */
export const STARTER_HANDS_YAML = `# What the Everlit agent may do on this laptop. Only this file decides; the host cannot change it.
# Everything not listed here is refused, and every call is logged to ~/.everlit/hands.log.

# Folders commands may run in and files may be read from.
folders: []
#  - ~/code/shop

# Commands, matched exactly. End a match with * to allow extra arguments ("npm test*").
commands: []
#  - match: "npm test"
#  - match: "npm run e2e"
#  - match: "docker compose ps"

# Whether the agent may read text files inside the folders above.
read_files: false

# Longest a command may run.
timeout_seconds: 600
`;

export function handsFile(everlitDir: string): string {
  return path.join(everlitDir, 'hands.yaml');
}

/** Read hands.yaml, writing the empty starter file if there is none. */
export function loadAllowlist(everlitDir: string): HandsConfig {
  const file = handsFile(everlitDir);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(everlitDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, STARTER_HANDS_YAML, { mode: 0o600 });
  }
  return parseYamlText(handsConfigSchema, fs.readFileSync(file, 'utf8'), file);
}

export interface Allowlist {
  folders: string[];
  commands: string[];
  readFiles: boolean;
  timeoutSeconds: number;
}

/** Resolve folders to real absolute paths (folders that do not exist are dropped). */
export function resolveAllowlist(cfg: HandsConfig, home: string = os.homedir()): Allowlist {
  const folders: string[] = [];
  for (const f of cfg.folders) {
    try {
      folders.push(fs.realpathSync(expandHome(f, home)));
    } catch {
      // Missing folder: nothing can run there.
    }
  }
  return {
    folders,
    commands: cfg.commands.map((c) => c.match.trim()),
    readFiles: cfg.read_files,
    timeoutSeconds: cfg.timeout_seconds,
  };
}

export class Refusal extends Error {}

/** Shell characters that would let one allowed command smuggle in another. */
const SHELL_META = /[;&|`$<>\\\n\r(){}]/;

/**
 * Is this exact command allowed? A rule matches the whole command, or with a trailing `*`
 * its prefix (`npm test*` allows `npm test -- --run`). Extra arguments may not contain shell
 * metacharacters, so `npm test; rm -rf ~` is refused.
 */
export function checkCommand(list: Allowlist, command: string): string {
  const cmd = command.trim();
  if (!cmd) throw new Refusal('empty command');
  for (const rule of list.commands) {
    if (rule.endsWith('*')) {
      const prefix = rule.slice(0, -1);
      if (cmd.startsWith(prefix) && !SHELL_META.test(cmd.slice(prefix.length))) return cmd;
    } else if (cmd === rule) {
      return cmd;
    }
  }
  throw new Refusal(`"${cmd}" is not in the laptop's allowlist (~/.everlit/hands.yaml)`);
}

function within(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** The real folder a command runs in; must be (inside) an allowlisted folder. */
export function checkCwd(
  list: Allowlist,
  cwd: string | undefined,
  home: string = os.homedir(),
): string {
  if (!list.folders.length)
    throw new Refusal('no folders are allowed on this laptop (~/.everlit/hands.yaml)');
  if (!cwd) return list.folders[0]!;
  const candidate = path.isAbsolute(expandHome(cwd, home))
    ? expandHome(cwd, home)
    : path.join(list.folders[0]!, cwd);
  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    throw new Refusal(`folder ${cwd} does not exist on the laptop`);
  }
  if (!list.folders.some((f) => within(f, real)))
    throw new Refusal(`folder ${cwd} is not allowed on this laptop`);
  return real;
}

/** A readable file inside an allowlisted folder (symlinks resolved, so they cannot escape). */
export function checkReadPath(list: Allowlist, p: string, home: string = os.homedir()): string {
  if (!list.readFiles)
    throw new Refusal('reading files is turned off on this laptop (read_files: false)');
  if (!list.folders.length) throw new Refusal('no folders are allowed on this laptop');
  const candidate = path.isAbsolute(expandHome(p, home))
    ? expandHome(p, home)
    : path.join(list.folders[0]!, p);
  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    throw new Refusal(`${p} does not exist on the laptop`);
  }
  if (!list.folders.some((f) => within(f, real)))
    throw new Refusal(`${p} is outside the allowed folders`);
  if (!fs.statSync(real).isFile()) throw new Refusal(`${p} is not a file`);
  return real;
}
