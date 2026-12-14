import type { ApprovalView, SessionView } from '@everlit/protocol';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Same-origin JSON calls; the session cookie does the auth. */
export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const json = text ? (JSON.parse(text) as unknown) : {};
  if (!res.ok) {
    const e = (json as { error?: { code?: string; message?: string } }).error;
    throw new ApiError(res.status, e?.code ?? 'error', e?.message ?? `HTTP ${res.status}`);
  }
  return json as T;
}

export const get = <T>(p: string) => api<T>('GET', p);
export const post = <T>(p: string, b: unknown = {}) => api<T>('POST', p, b);
export const put = <T>(p: string, b: unknown) => api<T>('PUT', p, b);
export const patch = <T>(p: string, b: unknown) => api<T>('PATCH', p, b);
export const del = <T>(p: string) => api<T>('DELETE', p);

export type { ApprovalView, SessionView };

export interface Repo {
  id: string;
  full_name: string;
  source_url: string;
  default_branch: string;
  imported_at: string;
  policy_yaml: string | null;
  memory_md: string;
  github: boolean;
  environment: {
    status: string;
    source: string;
    last_check_at: string | null;
    has_log: boolean;
  } | null;
}

export interface Device {
  id: string;
  name: string;
  kind: 'laptop' | 'browser';
  last_seen_at: string | null;
  created_at: string;
  hands_version: string | null;
  hands_allowlist: { folders: string[]; commands: string[]; read_files: boolean } | null;
  /** Laptops only: the hands daemon is connected to the host right now. */
  online?: boolean;
}

export interface Agent {
  id: string;
  displayName: string;
  default: boolean;
  capabilities: Record<string, string | boolean>;
  status: { ok: boolean; message?: string; version?: string } | null;
}

export interface Report {
  id: string;
  period_start: string;
  period_end: string;
  body_md: string;
  sent_at: string | null;
  created_at: string;
}

export interface StoredEvent {
  session_id: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface Settings {
  runner: {
    max_parallel_sessions: number;
    default_budget_usd: number;
    default_max_turns: number;
    approval_timeout_minutes: number;
    daily_spend_cap_usd: number;
  };
  queue: { tonight_starts_at: string };
  report: { send_at: string; timezone: string };
  telegram: { chat_id: number | null };
}
