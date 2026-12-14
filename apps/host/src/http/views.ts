import type { ApprovalView, SessionView } from '@everlit/protocol';
import type { Approval, Device, Repo, Session, Store } from '@everlit/store';

/** A session as clients see it: no worktree paths, carry-in files or agent internals. */
export function sessionView(s: Session, repoName?: string): SessionView {
  return {
    id: s.id,
    repo_id: s.repo_id,
    ...(repoName ? { repo_full_name: repoName } : {}),
    name: s.name,
    origin: s.origin,
    state: s.state,
    wait_reason: s.wait_reason,
    mode: s.mode,
    prompt: s.prompt,
    branch: s.branch,
    agent: s.agent,
    budget_usd: s.budget_usd,
    max_turns: s.max_turns,
    cost_usd: s.cost_usd,
    turns: s.turns,
    queue_position: s.queue_position,
    start_after: s.start_after,
    pr_number: s.pr_number,
    pr_url: s.pr_url,
    watchers: s.watchers,
    error: s.error,
    summary: s.summary,
    created_at: s.created_at,
    started_at: s.started_at,
    ended_at: s.ended_at,
  };
}

/** sessionView with the repo name looked up. */
export function sessionViewFrom(store: Store, s: Session): SessionView {
  return sessionView(s, store.repos.get(s.repo_id)?.full_name);
}

export function approvalView(a: Approval): ApprovalView {
  let input: unknown;
  try {
    input = JSON.parse(a.input_json);
  } catch {
    input = a.input_json;
  }
  return {
    id: a.id,
    session_id: a.session_id,
    tool_name: a.tool_name,
    input,
    status: a.status,
    requested_at: a.requested_at,
    decided_at: a.decided_at,
    decided_via: a.decided_via,
  };
}

export function deviceView(d: Device, online?: boolean) {
  return {
    id: d.id,
    name: d.name,
    kind: d.kind,
    last_seen_at: d.last_seen_at,
    created_at: d.created_at,
    revoked_at: d.revoked_at,
    hands_version: d.hands_version,
    hands_allowlist: d.hands_tools_json ? (JSON.parse(d.hands_tools_json) as unknown) : null,
    ...(online !== undefined ? { online } : {}),
  };
}

export function repoView(r: Repo, store: Store) {
  const env = store.environments.get(r.id);
  return {
    id: r.id,
    full_name: r.full_name,
    source_url: r.source_url,
    default_branch: r.default_branch,
    imported_at: r.imported_at,
    policy_yaml: r.policy_yaml,
    memory_md: r.memory_md,
    github: !!r.installation_id,
    environment: env
      ? {
          status: env.status,
          source: env.source,
          last_check_at: env.last_check_at,
          has_log: !!env.log_ref,
        }
      : null,
  };
}

/** A readable name for a browser from its User-Agent, e.g. "Chrome on macOS". */
export function browserName(ua: string | undefined): string {
  if (!ua) return 'Browser';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /(Chrome|CriOS)\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser';
  const os = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Linux/.test(ua)
              ? 'Linux'
              : '';
  return os ? `${browser} on ${os}` : browser;
}
