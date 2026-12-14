import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { EnvYaml } from '@everlit/core';

/** What a session's container is made from. */
export type ContainerSpec =
  | { kind: 'image'; image: string; env: Record<string, string>; source: string }
  | {
      kind: 'build';
      dockerfile: string;
      context: string;
      args: Record<string, string>;
      env: Record<string, string>;
      source: string;
    };

// The parts of devcontainer.json Everlit uses; everything else (features, customizations…) is ignored.
const devcontainerSchema = z
  .object({
    image: z.string().min(1).optional(),
    dockerFile: z.string().min(1).optional(),
    build: z
      .object({
        dockerfile: z.string().min(1).optional(),
        dockerFile: z.string().min(1).optional(),
        context: z.string().optional(),
        args: z.record(z.string(), z.string()).optional(),
      })
      .optional(),
    containerEnv: z.record(z.string(), z.string()).optional(),
    remoteEnv: z.record(z.string(), z.string().nullable()).optional(),
  })
  .loose();

/** devcontainer.json is JSON with comments and trailing commas. */
export function parseJsonc(text: string): unknown {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      out += c;
      if (c === '\\') out += text[++i] ?? '';
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/** The devcontainer.json in a checkout, if any (the two locations the spec allows). */
export function findDevcontainer(dir: string): string | undefined {
  for (const rel of ['.devcontainer/devcontainer.json', '.devcontainer.json']) {
    const p = path.join(dir, rel);
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

/**
 * Where this repo's sessions should run, from env.yaml's `container` and the repo's
 * devcontainer.json. Undefined means on the host.
 */
export function resolveContainerSpec(
  dir: string,
  settings: Pick<EnvYaml, 'container'>,
): ContainerSpec | undefined {
  const setting = settings.container;
  if (setting === 'off') return undefined;
  if (setting !== 'auto') return { kind: 'image', image: setting, env: {}, source: 'env.yaml' };
  const file = findDevcontainer(dir);
  if (!file) return undefined;
  const rel = path.relative(dir, file);
  const parsed = devcontainerSchema.safeParse(parseJsonc(fs.readFileSync(file, 'utf8')));
  if (!parsed.success)
    throw new Error(`${rel} could not be read: ${parsed.error.issues[0]?.message}`);
  const dc = parsed.data;
  const env: Record<string, string> = { ...(dc.containerEnv ?? {}) };
  for (const [k, v] of Object.entries(dc.remoteEnv ?? {}))
    if (v !== null && !v.includes('${')) env[k] = v;
  const dockerfile = dc.build?.dockerfile ?? dc.build?.dockerFile ?? dc.dockerFile;
  if (dockerfile) {
    const base = path.dirname(file);
    return {
      kind: 'build',
      dockerfile: path.resolve(base, dockerfile),
      context: path.resolve(base, dc.build?.context ?? '.'),
      args: dc.build?.args ?? {},
      env,
      source: rel,
    };
  }
  if (dc.image) return { kind: 'image', image: dc.image, env, source: rel };
  throw new Error(
    `${rel} has neither an image nor a Dockerfile (Docker Compose devcontainers are not supported yet)`,
  );
}
