import fs from 'node:fs';
import { EverlitError, type SessionMode, type SessionOrigin } from '@everlit/core';
import type { Session, Store } from '@everlit/store';
import { uniqueSessionName } from '../runner/names.js';
import { fixEnvironmentPrompt } from './hooks.js';

export interface CreateSessionInput {
  /** Preset id (when files are written for the session before it exists). */
  id?: string;
  repoId: string;
  prompt: string;
  origin: SessionOrigin;
  mode?: SessionMode;
  agent?: string;
  budgetUsd?: number;
  maxTurns?: number;
  /** ISO time; omitted starts as soon as a slot is free. */
  startAfter?: string | null;
  startBranch?: string | null;
  baseSha?: string | null;
  carryInJson?: string | null;
  issueNumber?: number | null;
}

/**
 * Create a queued session with a unique name and its everlit/<name> branch, filling caps from
 * the dashboard settings. Used by the API, the CLI, Telegram, issues and Fix with agent.
 */
export function createSession(
  store: Store,
  input: CreateSessionInput,
  defaultAgent: string,
): Session {
  const repo = store.repos.require(input.repoId);
  if (!input.prompt.trim()) throw new EverlitError('prompt_required', 'a session needs a prompt');
  const settings = store.settings.get();
  const taken = (name: string) =>
    !!store.sessions.list({ repo_id: repo.id }).find((s) => s.name === name);
  const name = uniqueSessionName(taken);
  return store.sessions.create({
    ...(input.id ? { id: input.id } : {}),
    repo_id: repo.id,
    name,
    origin: input.origin,
    mode: input.mode ?? (input.origin === 'cli' ? 'plan' : 'build'),
    prompt: input.prompt,
    branch: `everlit/${name}`,
    agent: input.agent ?? defaultAgent,
    budget_usd: input.budgetUsd ?? settings.runner.default_budget_usd,
    max_turns: input.maxTurns ?? settings.runner.default_max_turns,
    start_after: input.startAfter ?? null,
    start_branch: input.startBranch ?? null,
    base_sha: input.baseSha ?? null,
    carry_in_json: input.carryInJson ?? null,
    issue_number: input.issueNumber ?? null,
  });
}

/** "Fix with agent": a build-mode session whose only job is to make the environment check pass. */
export function createFixEnvironmentSession(
  store: Store,
  repoId: string,
  defaultAgent: string,
): Session {
  const repo = store.repos.require(repoId);
  const env = store.environments.get(repoId);
  if (!env)
    throw new EverlitError('env_missing', 'this repo has no environment yet; run the check first');
  let logTail = '';
  try {
    logTail = env.log_ref ? fs.readFileSync(env.log_ref, 'utf8').slice(-8000) : '';
  } catch {
    // the log may have been cleaned up
  }
  return createSession(
    store,
    {
      repoId,
      origin: 'dashboard',
      mode: 'build',
      prompt: fixEnvironmentPrompt(repo, env.env_yaml, logTail),
    },
    defaultAgent,
  );
}
