import { isTerminal } from '@everlit/core';
import type { HostContext } from '../http/context.js';
import { createSession } from '../sessions/create.js';
import { EVERLIT_LABEL } from './service.js';

/** How many PR polls between issue polls (60 s × 5 = the spec's 5 minutes). */
const ISSUE_EVERY = 5;

/**
 * Polls GitHub because the host's address is private and webhooks cannot reach it: open
 * Everlit PRs and their checks every interval, and issues labelled `everlit` every fifth time.
 */
export class GithubPoller {
  private timer?: NodeJS.Timeout;
  private ticks = 0;
  private running = false;
  /** Last check state per session, so a change is reported once. */
  private lastChecks = new Map<string, string>();

  constructor(private ctx: HostContext) {}

  start(intervalMs: number): void {
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<void> {
    if (this.running || !this.ctx.github.status().connected) return;
    this.running = true;
    try {
      await this.pollPulls();
      if (this.ticks++ % ISSUE_EVERY === 0) await this.pollIssues();
    } catch (err) {
      this.ctx.logger.warn({ err: (err as Error).message }, 'GitHub poll failed');
    } finally {
      this.running = false;
    }
  }

  /** Merged or closed PRs end their sessions; failing checks are reported on the session. */
  async pollPulls(): Promise<void> {
    const { store, runner, github, bus } = this.ctx;
    for (const s of store.sessions.list({ limit: 500 })) {
      if (!s.pr_number || isTerminal(s.state)) continue;
      const repo = store.repos.get(s.repo_id);
      if (!repo?.installation_id) continue;
      try {
        const gh = github.client(repo.installation_id);
        const pr = await gh.pull(repo.full_name, s.pr_number);
        if (pr.state === 'closed') {
          const merged = !!(pr.merged || pr.merged_at);
          runner.record(s.id, {
            type: 'notice',
            level: 'info',
            text: merged ? `PR #${pr.number} was merged.` : `PR #${pr.number} was closed.`,
          });
          await runner.end(s.id, merged ? 'merged' : 'closed');
          this.lastChecks.delete(s.id);
          continue;
        }
        const checks = await gh.checks(repo.full_name, pr.head.sha);
        const key = `${pr.head.sha}:${checks.state}`;
        if (this.lastChecks.get(s.id) !== key) {
          this.lastChecks.set(s.id, key);
          if (checks.state === 'failure') {
            runner.record(s.id, {
              type: 'notice',
              level: 'warning',
              text: `Checks failed on PR #${pr.number}: ${checks.failed.join(', ')}`,
            });
            bus.emit('notify', {
              kind: 'failed',
              session_id: s.id,
              title: `${s.name}: checks failed`,
              body: checks.failed.join(', '),
              url: `/sessions/${s.id}`,
            });
          } else if (checks.state === 'success') {
            runner.record(s.id, {
              type: 'notice',
              level: 'info',
              text: `Checks passed on PR #${pr.number}.`,
            });
          }
        }
      } catch (err) {
        this.ctx.logger.warn(
          { sessionId: s.id, err: (err as Error).message },
          'polling a PR failed',
        );
      }
    }
  }

  /** Open issues labelled `everlit` become queued sessions (once each). */
  async pollIssues(): Promise<void> {
    const { store, github, agents, scheduler } = this.ctx;
    for (const repo of store.repos.list()) {
      if (!repo.installation_id) continue;
      try {
        const gh = github.client(repo.installation_id);
        const issues = await gh.labelledIssues(repo.full_name, EVERLIT_LABEL);
        const taken = new Set(
          store.sessions
            .list({ repo_id: repo.id, limit: 500 })
            .map((s) => s.issue_number)
            .filter(Boolean),
        );
        for (const issue of issues) {
          if (taken.has(issue.number)) continue;
          const s = createSession(
            store,
            {
              repoId: repo.id,
              origin: 'issue',
              mode: 'build',
              issueNumber: issue.number,
              prompt:
                `GitHub issue #${issue.number}: ${issue.title}\n\n${(issue.body ?? '').trim()}`.trim(),
            },
            agents.defaultAgentId ?? 'claude',
          );
          this.ctx.bus.emit('session_update', s);
          try {
            await gh.comment(
              repo.full_name,
              issue.number,
              `Everlit picked this up as session \`${s.name}\`. A draft PR will link back here.`,
            );
          } catch {
            // Commenting is a courtesy; the session runs either way.
          }
        }
      } catch (err) {
        this.ctx.logger.warn(
          { repo: repo.full_name, err: (err as Error).message },
          'polling issues failed',
        );
      }
    }
    scheduler.kick();
  }
}
