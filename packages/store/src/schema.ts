import { sql } from 'drizzle-orm';
import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

/*
 * One SQLite file, WAL mode. Times are UTC ISO strings; ids are ULIDs.
 * Columns ending in _enc are encrypted with EVERLIT_SECRET_KEY (see @everlit/core crypto).
 * Columns ending in _json hold JSON text.
 */

const id = () => text('id').primaryKey();
const createdAt = () => text('created_at').notNull();

export const users = sqliteTable('users', {
  id: id(),
  name: text('name').notNull(),
  created_at: createdAt(),
});

export const authCredentials = sqliteTable(
  'auth_credentials',
  {
    id: id(),
    user_id: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** passkey | password */
    kind: text('kind', { enum: ['passkey', 'password'] }).notNull(),
    /** Passkey: base64url credential id. */
    credential_id: text('credential_id'),
    /** Passkey: base64url COSE public key. */
    public_key: text('public_key'),
    counter: integer('counter'),
    transports_json: text('transports_json'),
    /** Password: argon2/scrypt hash string. */
    password_hash: text('password_hash'),
    /** Password: TOTP secret, encrypted. */
    totp_secret_enc: text('totp_secret_enc'),
    created_at: createdAt(),
  },
  (t) => [uniqueIndex('auth_credentials_credential_id').on(t.credential_id)],
);

/** Browser sign-in sessions (cookie holds a random token; only its hash is stored). */
export const webSessions = sqliteTable(
  'web_sessions',
  {
    id: id(),
    user_id: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    token_hash: text('token_hash').notNull(),
    device_id: text('device_id'),
    created_at: createdAt(),
    expires_at: text('expires_at').notNull(),
    revoked_at: text('revoked_at'),
  },
  (t) => [uniqueIndex('web_sessions_token_hash').on(t.token_hash)],
);

export const devices = sqliteTable(
  'devices',
  {
    id: id(),
    user_id: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    kind: text('kind', { enum: ['laptop', 'browser'] }).notNull(),
    token_hash: text('token_hash'),
    /** The hands allowlist the laptop last reported in its hello. */
    hands_tools_json: text('hands_tools_json'),
    hands_version: text('hands_version'),
    last_seen_at: text('last_seen_at'),
    created_at: createdAt(),
    revoked_at: text('revoked_at'),
  },
  (t) => [uniqueIndex('devices_token_hash').on(t.token_hash)],
);

/** One-time codes shown on the dashboard and exchanged by `everlit login <code>`. */
export const pairingCodes = sqliteTable('pairing_codes', {
  code_hash: text('code_hash').primaryKey(),
  user_id: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: ['laptop', 'browser'] }).notNull(),
  created_at: createdAt(),
  expires_at: text('expires_at').notNull(),
  used_at: text('used_at'),
});

export const githubApps = sqliteTable('github_apps', {
  id: id(),
  /** github_app for the manifest flow, pat for the fine-grained token fallback. */
  kind: text('kind', { enum: ['github_app', 'pat'] })
    .notNull()
    .default('github_app'),
  app_id: integer('app_id'),
  slug: text('slug'),
  owner_login: text('owner_login'),
  html_url: text('html_url'),
  private_key_enc: text('private_key_enc'),
  client_id: text('client_id'),
  client_secret_enc: text('client_secret_enc'),
  webhook_secret_enc: text('webhook_secret_enc'),
  pat_enc: text('pat_enc'),
  created_at: createdAt(),
});

export const githubInstallations = sqliteTable(
  'github_installations',
  {
    id: id(),
    github_app_id: text('github_app_id')
      .notNull()
      .references(() => githubApps.id, { onDelete: 'cascade' }),
    installation_id: integer('installation_id').notNull(),
    account_login: text('account_login').notNull(),
    created_at: createdAt(),
  },
  (t) => [uniqueIndex('github_installations_installation_id').on(t.installation_id)],
);

export const repos = sqliteTable(
  'repos',
  {
    id: id(),
    installation_id: text('installation_id').references(() => githubInstallations.id, {
      onDelete: 'set null',
    }),
    /** owner/name for GitHub repos; a readable name for local or plain-git imports. */
    full_name: text('full_name').notNull(),
    /** Where the host clones from: a GitHub https URL, any git URL, or a local path. */
    source_url: text('source_url').notNull(),
    default_branch: text('default_branch').notNull(),
    clone_path: text('clone_path').notNull(),
    imported_at: text('imported_at').notNull(),
    policy_yaml: text('policy_yaml'),
    memory_md: text('memory_md').notNull().default(''),
  },
  (t) => [uniqueIndex('repos_full_name').on(t.full_name)],
);

export const sessions = sqliteTable(
  'sessions',
  {
    id: id(),
    repo_id: text('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    origin: text('origin', { enum: ['cli', 'dashboard', 'telegram', 'issue'] }).notNull(),
    state: text('state', {
      enum: [
        'queued',
        'starting',
        'running',
        'waiting',
        'ready_for_review',
        'merged',
        'closed',
        'failed',
        'cancelled',
      ],
    }).notNull(),
    wait_reason: text('wait_reason', { enum: ['approval', 'question', 'laptop'] }),
    mode: text('mode', { enum: ['plan', 'build'] }).notNull(),
    prompt: text('prompt').notNull(),
    /** Branch the session started from (the user's branch, or the repo default). */
    start_branch: text('start_branch'),
    base_sha: text('base_sha'),
    branch: text('branch').notNull(),
    worktree_path: text('worktree_path'),
    agent: text('agent').notNull().default('claude'),
    agent_session_id: text('agent_session_id'),
    budget_usd: real('budget_usd').notNull(),
    max_turns: integer('max_turns').notNull(),
    cost_usd: real('cost_usd').notNull().default(0),
    turns: integer('turns').notNull().default(0),
    queue_position: real('queue_position'),
    start_after: text('start_after'),
    pr_number: integer('pr_number'),
    pr_url: text('pr_url'),
    issue_number: integer('issue_number'),
    watchers: integer('watchers').notNull().default(0),
    /** Carry-in bundle/patch paths on the host, consumed when the worktree is created. */
    carry_in_json: text('carry_in_json'),
    error: text('error'),
    created_at: createdAt(),
    started_at: text('started_at'),
    ended_at: text('ended_at'),
    summary: text('summary'),
  },
  (t) => [
    uniqueIndex('sessions_branch').on(t.repo_id, t.branch),
    index('sessions_state_queue').on(t.state, t.queue_position),
    index('sessions_repo').on(t.repo_id, t.created_at),
  ],
);

export const events = sqliteTable(
  'events',
  {
    id: id(),
    session_id: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    type: text('type').notNull(),
    payload_json: text('payload_json').notNull(),
    created_at: createdAt(),
  },
  (t) => [uniqueIndex('events_session_seq').on(t.session_id, t.seq)],
);

export const approvals = sqliteTable(
  'approvals',
  {
    id: id(),
    session_id: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    tool_name: text('tool_name').notNull(),
    input_json: text('input_json').notNull(),
    status: text('status', { enum: ['pending', 'approved', 'denied', 'expired'] }).notNull(),
    requested_at: text('requested_at').notNull(),
    decided_at: text('decided_at'),
    decided_via: text('decided_via'),
  },
  (t) => [index('approvals_status').on(t.status, t.requested_at)],
);

export const handsCalls = sqliteTable(
  'hands_calls',
  {
    id: id(),
    session_id: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    device_id: text('device_id'),
    tool: text('tool').notNull(),
    args_json: text('args_json').notNull(),
    status: text('status', {
      enum: ['pending', 'running', 'ok', 'failed', 'refused', 'offline'],
    }).notNull(),
    exit_code: integer('exit_code'),
    output_ref: text('output_ref'),
    stdout_tail: text('stdout_tail'),
    stderr_tail: text('stderr_tail'),
    reason: text('reason'),
    started_at: text('started_at').notNull(),
    finished_at: text('finished_at'),
  },
  (t) => [index('hands_calls_session').on(t.session_id, t.started_at)],
);

export const reports = sqliteTable('reports', {
  id: id(),
  period_start: text('period_start').notNull(),
  period_end: text('period_end').notNull(),
  body_md: text('body_md').notNull(),
  sent_at: text('sent_at'),
  created_at: createdAt(),
});

export const memoryNotes = sqliteTable(
  'memory_notes',
  {
    id: id(),
    repo_id: text('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    session_id: text('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    text: text('text').notNull(),
    created_at: createdAt(),
  },
  (t) => [index('memory_notes_repo').on(t.repo_id, t.created_at)],
);

export const pushSubscriptions = sqliteTable(
  'push_subscriptions',
  {
    id: id(),
    device_id: text('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull(),
    keys_json: text('keys_json').notNull(),
    created_at: createdAt(),
  },
  (t) => [uniqueIndex('push_subscriptions_endpoint').on(t.endpoint)],
);

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value_json: text('value_json').notNull(),
});

export const repoEnvironments = sqliteTable(
  'repo_environments',
  {
    id: id(),
    repo_id: text('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    env_yaml: text('env_yaml').notNull(),
    source: text('source', { enum: ['repo', 'detected', 'dashboard'] }).notNull(),
    status: text('status', { enum: ['pending', 'preparing', 'ready', 'failed'] }).notNull(),
    last_check_at: text('last_check_at'),
    log_ref: text('log_ref'),
  },
  (t) => [uniqueIndex('repo_environments_repo').on(t.repo_id)],
);

export const repoSecrets = sqliteTable(
  'repo_secrets',
  {
    id: id(),
    repo_id: text('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    value_enc: text('value_enc').notNull(),
    updated_at: text('updated_at').notNull(),
  },
  (t) => [uniqueIndex('repo_secrets_repo_name').on(t.repo_id, t.name)],
);

/** Ports claimed by sessions (EVERLIT_PORT_BASE blocks) and repo services. */
export const portLeases = sqliteTable('port_leases', {
  port_base: integer('port_base').primaryKey(),
  size: integer('size').notNull(),
  owner_kind: text('owner_kind', { enum: ['session', 'repo'] }).notNull(),
  owner_id: text('owner_id').notNull(),
  created_at: createdAt(),
});

/** Short-lived state for flows such as the GitHub manifest (state param, 1 h expiry). */
export const flowStates = sqliteTable('flow_states', {
  state: text('state').primaryKey(),
  kind: text('kind').notNull(),
  data_json: text('data_json')
    .notNull()
    .default(sql`'{}'`),
  expires_at: text('expires_at').notNull(),
});
