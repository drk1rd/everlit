import fs from 'node:fs';
import { exec } from '@everlit/core';

export const MIRROR_LABEL = 'everlit-session';

export interface MirrorConflict {
  path: string;
  /** What happened on each side: changed, created or deleted. */
  laptop: string;
  host: string;
}

export interface MirrorSession {
  name: string;
  sessionId: string | undefined;
  status: string;
  alphaPath: string | undefined;
  conflicts: MirrorConflict[];
  lastError: string | undefined;
}

interface RawEntry {
  old?: { kind?: string } | null;
  new?: { kind?: string } | null;
  path?: string;
}

function describe(changes: RawEntry[] | undefined): string {
  const c = changes?.[0];
  if (!c) return 'unchanged';
  if (!c.new) return 'deleted';
  if (!c.old) return 'created';
  return 'changed';
}

/**
 * Parse `mutagen sync list --template '{{ json . }}'`. Only the fields Everlit needs are read;
 * unknown or missing ones are tolerated so Mutagen updates do not break the daemon.
 */
export function parseSyncList(text: string): MirrorSession[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text.trim() || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  type Changes = RawEntry[] | undefined;
  type RawConflict = { root?: string; alphaChanges?: Changes; betaChanges?: Changes };
  type RawSession = {
    name?: string;
    identifier?: string;
    labels?: Record<string, string>;
    status?: string;
    alpha?: { path?: string };
    lastError?: string;
    conflicts?: RawConflict[];
  };
  return (raw as RawSession[]).map((s) => ({
    name: String(s.name ?? s.identifier ?? ''),
    sessionId: s.labels?.[MIRROR_LABEL] ?? undefined,
    status: String(s.status ?? 'unknown'),
    alphaPath: s.alpha?.path ?? undefined,
    lastError: s.lastError ?? undefined,
    conflicts: (Array.isArray(s.conflicts) ? s.conflicts : []).map((c) => ({
      path: String(c.root ?? c.alphaChanges?.[0]?.path ?? c.betaChanges?.[0]?.path ?? ''),
      laptop: describe(c.alphaChanges),
      host: describe(c.betaChanges),
    })),
  }));
}

export interface CreateMirror {
  name: string;
  sessionId: string;
  /** Laptop folder. */
  local: string;
  /** user@host:/path, or a local path on development hosts. */
  remote: string;
  ignores: string[];
}

/** Mutagen, run as the laptop user. Sessions are labelled with the Everlit session id. */
export class Mutagen {
  constructor(readonly bin = process.env.EVERLIT_MUTAGEN ?? 'mutagen') {}

  async version(): Promise<string | null> {
    const r = await exec(this.bin, ['version'], { check: false, timeoutMs: 10_000 }).catch(
      () => null,
    );
    return r && r.code === 0 ? r.stdout.trim() : null;
  }

  async list(): Promise<MirrorSession[]> {
    const r = await exec(
      this.bin,
      ['sync', 'list', `--label-selector=${MIRROR_LABEL}`, '--template', '{{ json . }}'],
      {
        check: false,
        timeoutMs: 20_000,
      },
    );
    return r.code === 0 ? parseSyncList(r.stdout) : [];
  }

  async create(m: CreateMirror): Promise<void> {
    fs.mkdirSync(m.local, { recursive: true });
    await exec(
      this.bin,
      [
        'sync',
        'create',
        `--name=${m.name}`,
        `--label=${MIRROR_LABEL}=${m.sessionId}`,
        '--mode=two-way-safe',
        '--ignore-vcs',
        ...m.ignores.map((i) => `--ignore=${i}`),
        m.local,
        m.remote,
      ],
      { timeoutMs: 120_000 },
    );
  }

  /** Wait until both sides agree (or the timeout passes). */
  async flush(name: string, timeoutMs = 120_000): Promise<void> {
    await exec(this.bin, ['sync', 'flush', name], { timeoutMs, check: false });
  }

  async terminate(name: string): Promise<void> {
    await exec(this.bin, ['sync', 'terminate', name], { check: false, timeoutMs: 30_000 });
  }
}

/** Mirror folder on the laptop: ~/everlit/<repo name>/<session name>. */
export function mirrorFolder(home: string, repoFullName: string, sessionName: string): string {
  const repo = repoFullName.split('/').pop() ?? repoFullName;
  return `${home}/everlit/${repo}/${sessionName}`;
}
