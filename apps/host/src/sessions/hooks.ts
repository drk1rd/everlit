import fs from 'node:fs';
import type { Repo, Session, Store } from '@everlit/store';
import type { Logger } from '../logger.js';
import type { RunnerHooks } from '../runner/runner.js';
import type { Worktrees } from '../runner/worktrees.js';

/** How many lessons the rendered repo memory keeps (newest win). */
const MEMORY_LIMIT = 60;

/** The rules every agent gets, whatever it is. */
export function everlitFirstMessage(session: Session, repo: Repo, warnings: string[]): string {
  const memory = repo.memory_md.trim();
  return [
    `You are working in an Everlit session on ${repo.full_name}, on branch ${session.branch}.`,
    '',
    'How this session works:',
    '- Work only in the current working tree. Do not push and do not switch or create branches: Everlit commits and pushes your work and opens the pull request.',
    "- The owner may be away from their keyboard. Don't stop for routine confirmations; ask only when a decision really needs them.",
    "- Tools named laptop_* reach the owner's laptop. Use them only for what this server cannot do (a local database, a simulator, hardware).",
    '- If you start a dev server, listen on 127.0.0.1 at the port in $PORT (more ports: $EVERLIT_PORT_BASE up to $EVERLIT_PORT_BASE + $EVERLIT_PORT_COUNT - 1). The owner opens it from the dashboard.',
    '- When the task is done, end your final message with these two sections:',
    '  ## Summary',
    '  What changed and why, in a few lines.',
    '  ## Lessons',
    '  Up to 3 short, durable notes that would help a future session in this repo (commands, gotchas, conventions), one per line starting with "- ". Write "- none" if there is nothing new.',
    ...(memory ? ['', 'Project memory (lessons from earlier sessions):', memory] : []),
    ...(warnings.length ? ['', 'Before you start, note:', ...warnings.map((w) => `- ${w}`)] : []),
    '',
    'The task:',
    session.prompt,
  ].join('\n');
}

/** Pull "## Summary" and "## Lessons" out of the agent's final message. */
export function parseWrapUp(text: string): { summary?: string; lessons: string[] } {
  const section = (name: string) => {
    const m = new RegExp(
      `^#{1,3}\\s*${name}\\s*$([\\s\\S]*?)(?=^#{1,3}\\s|$(?![\\s\\S]))`,
      'mi',
    ).exec(text);
    return m?.[1]?.trim();
  };
  const summary = section('Summary');
  const lessons = (section('Lessons') ?? '')
    .split('\n')
    .map((l) => l.replace(/^\s*[-*•]\s*/, '').trim())
    .filter((l) => l && !/^none\.?$/i.test(l))
    .slice(0, 3);
  return { ...(summary ? { summary } : {}), lessons };
}

/** Render memory_md from the repo's lessons (newest last, capped). */
export function renderMemory(store: Store, repoId: string): string {
  const notes = store.memoryNotes.forRepo(repoId).slice(-MEMORY_LIMIT);
  return notes.map((n) => `- ${n.text}`).join('\n');
}

export interface SessionHooksDeps {
  store: Store;
  worktrees: Worktrees;
  logger: Logger;
  /** P3: per-session environment. */
  prepare?: RunnerHooks['prepare'];
  /** P8: push the branch and open or update the draft PR. */
  publish?(session: Session, repo: Repo): Promise<void>;
  /** The session ended: release what prepare set up (v0.2: its container). */
  ended?: RunnerHooks['ended'];
}

/**
 * The runner hooks the host installs: the first message with Everlit's rules and repo memory,
 * and the finish routine (commit, summary, lessons into repo memory, then publish).
 */
export function sessionHooks(deps: SessionHooksDeps): RunnerHooks {
  return {
    prepare: deps.prepare,
    ...(deps.ended ? { ended: deps.ended } : {}),
    firstMessage: everlitFirstMessage,
    async finish(session, repo, result) {
      const lastText = [...deps.store.events.since(session.id)]
        .reverse()
        .find((e) => e.type === 'text')?.payload as { text?: string } | undefined;
      const wrap = parseWrapUp(`${lastText?.text ?? ''}\n${result}`);
      const summary = wrap.summary ?? (lastText?.text ?? result).trim().slice(0, 2000);

      // Lessons go into project memory once per finish (a retried session can add more).
      for (const lesson of wrap.lessons) deps.store.memoryNotes.add(repo.id, session.id, lesson);
      if (wrap.lessons.length)
        deps.store.repos.update(repo.id, { memory_md: renderMemory(deps.store, repo.id) });

      if (session.worktree_path && fs.existsSync(session.worktree_path)) {
        const title = (summary.split('\n').find((l) => l.trim()) ?? session.prompt)
          .trim()
          .slice(0, 72);
        const sha = await deps.worktrees.commitAll(
          session.worktree_path,
          `${title}\n\nEverlit session ${session.name}\n\n${summary}`.trim(),
        );
        if (sha) deps.logger.info({ sessionId: session.id, sha }, 'committed session work');
      }
      // The PR is titled and described from the summary, so store it before publishing.
      deps.store.sessions.update(session.id, { summary });
      if (deps.publish) await deps.publish(deps.store.sessions.require(session.id), repo);
      return { summary };
    },
  };
}

/** The prompt for "Fix with agent" on a repo whose environment check failed. */
export function fixEnvironmentPrompt(repo: Repo, envYaml: string, logTail: string): string {
  return [
    `The Everlit environment check for ${repo.full_name} failed. Your only job: make it pass.`,
    '',
    'The environment is described by .everlit/env.yaml (runtimes, setup, services, env, secrets, check, ports). This is the one in use:',
    '```yaml',
    envYaml.trim(),
    '```',
    '',
    'The end of the failing log:',
    '```',
    logTail.trim().slice(-6000),
    '```',
    '',
    'Change .everlit/env.yaml (and, only if truly needed, the project) until the setup command and then the check command both succeed when you run them here. Do not weaken or skip tests to make the check pass. Commit nothing yourself; describe what you changed in the summary.',
  ].join('\n');
}
