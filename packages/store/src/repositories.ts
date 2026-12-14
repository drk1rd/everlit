import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lte,
  max,
  or,
  sql,
  sum,
  type SQL,
} from 'drizzle-orm';
import {
  canTransition,
  ConflictError,
  defaultSettings,
  liveOnlyEventTypes,
  newId,
  NotFoundError,
  nowIso,
  settingsSchema,
  type SessionEventBody,
  type SessionMode,
  type SessionOrigin,
  type SessionState,
  type Settings,
  type StoredEvent,
  type WaitReason,
} from '@everlit/core';
import type { Db } from './db.js';
import * as t from './schema.js';

export type User = typeof t.users.$inferSelect;
export type AuthCredential = typeof t.authCredentials.$inferSelect;
export type WebSession = typeof t.webSessions.$inferSelect;
export type Device = typeof t.devices.$inferSelect;
export type Repo = typeof t.repos.$inferSelect;
export type Session = typeof t.sessions.$inferSelect;
export type Approval = typeof t.approvals.$inferSelect;
export type HandsCall = typeof t.handsCalls.$inferSelect;
export type Report = typeof t.reports.$inferSelect;
export type MemoryNote = typeof t.memoryNotes.$inferSelect;
export type PushSubscription = typeof t.pushSubscriptions.$inferSelect;
export type RepoEnvironment = typeof t.repoEnvironments.$inferSelect;
export type GithubApp = typeof t.githubApps.$inferSelect;
export type GithubInstallation = typeof t.githubInstallations.$inferSelect;

// ---------------------------------------------------------------------------

export class UsersRepo {
  constructor(private db: Db) {}

  create(name: string): User {
    const row = { id: newId(), name, created_at: nowIso() };
    this.db.insert(t.users).values(row).run();
    return row;
  }

  count(): number {
    return this.db
      .select({ n: sql<number>`count(*)` })
      .from(t.users)
      .get()!.n;
  }

  get(id: string): User | undefined {
    return this.db.select().from(t.users).where(eq(t.users.id, id)).get();
  }

  owner(): User | undefined {
    return this.db.select().from(t.users).orderBy(asc(t.users.created_at)).limit(1).get();
  }
}

export class CredentialsRepo {
  constructor(private db: Db) {}

  add(row: Omit<AuthCredential, 'id' | 'created_at'>): AuthCredential {
    const full = { ...row, id: newId(), created_at: nowIso() };
    this.db.insert(t.authCredentials).values(full).run();
    return full;
  }

  forUser(userId: string, kind?: AuthCredential['kind']): AuthCredential[] {
    const where = kind
      ? and(eq(t.authCredentials.user_id, userId), eq(t.authCredentials.kind, kind))
      : eq(t.authCredentials.user_id, userId);
    return this.db.select().from(t.authCredentials).where(where).all();
  }

  byCredentialId(credentialId: string): AuthCredential | undefined {
    return this.db
      .select()
      .from(t.authCredentials)
      .where(eq(t.authCredentials.credential_id, credentialId))
      .get();
  }

  all(kind?: AuthCredential['kind']): AuthCredential[] {
    const q = this.db.select().from(t.authCredentials);
    return kind ? q.where(eq(t.authCredentials.kind, kind)).all() : q.all();
  }

  updateCounter(id: string, counter: number): void {
    this.db.update(t.authCredentials).set({ counter }).where(eq(t.authCredentials.id, id)).run();
  }
}

export class WebSessionsRepo {
  constructor(private db: Db) {}

  create(userId: string, tokenHash: string, expiresAt: string, deviceId: string | null = null) {
    const row = {
      id: newId(),
      user_id: userId,
      token_hash: tokenHash,
      device_id: deviceId,
      created_at: nowIso(),
      expires_at: expiresAt,
      revoked_at: null,
    };
    this.db.insert(t.webSessions).values(row).run();
    return row;
  }

  /** A session that exists, is not revoked and has not expired. */
  active(tokenHash: string, now: string = nowIso()): WebSession | undefined {
    return this.db
      .select()
      .from(t.webSessions)
      .where(
        and(
          eq(t.webSessions.token_hash, tokenHash),
          isNull(t.webSessions.revoked_at),
          gt(t.webSessions.expires_at, now),
        ),
      )
      .get();
  }

  revoke(id: string): void {
    this.db
      .update(t.webSessions)
      .set({ revoked_at: nowIso() })
      .where(eq(t.webSessions.id, id))
      .run();
  }

  revokeForDevice(deviceId: string): void {
    this.db
      .update(t.webSessions)
      .set({ revoked_at: nowIso() })
      .where(and(eq(t.webSessions.device_id, deviceId), isNull(t.webSessions.revoked_at)))
      .run();
  }
}

export class DevicesRepo {
  constructor(private db: Db) {}

  create(row: {
    user_id: string;
    name: string;
    kind: Device['kind'];
    token_hash: string | null;
  }): Device {
    const full: Device = {
      ...row,
      id: newId(),
      hands_tools_json: null,
      hands_version: null,
      last_seen_at: null,
      created_at: nowIso(),
      revoked_at: null,
    };
    this.db.insert(t.devices).values(full).run();
    return full;
  }

  get(id: string): Device | undefined {
    return this.db.select().from(t.devices).where(eq(t.devices.id, id)).get();
  }

  /** The device for a token hash, unless revoked. */
  activeByTokenHash(tokenHash: string): Device | undefined {
    return this.db
      .select()
      .from(t.devices)
      .where(and(eq(t.devices.token_hash, tokenHash), isNull(t.devices.revoked_at)))
      .get();
  }

  list(includeRevoked = false): Device[] {
    const q = this.db.select().from(t.devices).orderBy(desc(t.devices.created_at));
    return includeRevoked ? q.all() : q.where(isNull(t.devices.revoked_at)).all();
  }

  revoke(id: string): boolean {
    const r = this.db
      .update(t.devices)
      .set({ revoked_at: nowIso(), token_hash: null })
      .where(and(eq(t.devices.id, id), isNull(t.devices.revoked_at)))
      .run();
    return r.changes > 0;
  }

  touch(id: string, at: string = nowIso()): void {
    this.db.update(t.devices).set({ last_seen_at: at }).where(eq(t.devices.id, id)).run();
  }

  setHandsInfo(id: string, version: string, tools: unknown): void {
    this.db
      .update(t.devices)
      .set({
        hands_version: version,
        hands_tools_json: JSON.stringify(tools),
        last_seen_at: nowIso(),
      })
      .where(eq(t.devices.id, id))
      .run();
  }
}

export class PairingCodesRepo {
  constructor(private db: Db) {}

  create(codeHash: string, userId: string, kind: Device['kind'], expiresAt: string): void {
    this.db
      .insert(t.pairingCodes)
      .values({
        code_hash: codeHash,
        user_id: userId,
        kind,
        created_at: nowIso(),
        expires_at: expiresAt,
      })
      .run();
  }

  /** Atomically mark a code used; returns it only if it was unused and unexpired. */
  consume(codeHash: string, now: string = nowIso()) {
    const r = this.db
      .update(t.pairingCodes)
      .set({ used_at: now })
      .where(
        and(
          eq(t.pairingCodes.code_hash, codeHash),
          isNull(t.pairingCodes.used_at),
          gt(t.pairingCodes.expires_at, now),
        ),
      )
      .returning()
      .all();
    return r[0];
  }
}

// ---------------------------------------------------------------------------

export class ReposRepo {
  constructor(private db: Db) {}

  create(row: {
    full_name: string;
    source_url: string;
    default_branch: string;
    clone_path: string;
    installation_id?: string | null;
    policy_yaml?: string | null;
    id?: string;
  }): Repo {
    const full: Repo = {
      id: row.id ?? newId(),
      installation_id: row.installation_id ?? null,
      full_name: row.full_name,
      source_url: row.source_url,
      default_branch: row.default_branch,
      clone_path: row.clone_path,
      imported_at: nowIso(),
      policy_yaml: row.policy_yaml ?? null,
      memory_md: '',
    };
    try {
      this.db.insert(t.repos).values(full).run();
    } catch (err) {
      if (String(err).includes('UNIQUE'))
        throw new ConflictError(`${row.full_name} is already imported`);
      throw err;
    }
    return full;
  }

  get(id: string): Repo | undefined {
    return this.db.select().from(t.repos).where(eq(t.repos.id, id)).get();
  }

  require(id: string): Repo {
    const r = this.get(id);
    if (!r) throw new NotFoundError('repo');
    return r;
  }

  byFullName(fullName: string): Repo | undefined {
    return this.db.select().from(t.repos).where(eq(t.repos.full_name, fullName)).get();
  }

  bySourceUrl(url: string): Repo | undefined {
    return this.db.select().from(t.repos).where(eq(t.repos.source_url, url)).get();
  }

  list(): Repo[] {
    return this.db.select().from(t.repos).orderBy(asc(t.repos.full_name)).all();
  }

  update(
    id: string,
    patch: Partial<Pick<Repo, 'policy_yaml' | 'memory_md' | 'default_branch' | 'installation_id'>>,
  ): Repo {
    this.db.update(t.repos).set(patch).where(eq(t.repos.id, id)).run();
    return this.require(id);
  }

  remove(id: string): void {
    this.db.delete(t.repos).where(eq(t.repos.id, id)).run();
  }
}

export interface NewSession {
  repo_id: string;
  name: string;
  origin: SessionOrigin;
  mode: SessionMode;
  prompt: string;
  branch: string;
  budget_usd: number;
  max_turns: number;
  start_branch?: string | null;
  base_sha?: string | null;
  start_after?: string | null;
  issue_number?: number | null;
  carry_in_json?: string | null;
  agent?: string;
  id?: string;
}

export interface SessionFilter {
  repo_id?: string;
  states?: SessionState[];
  limit?: number;
}

export class SessionsRepo {
  constructor(private db: Db) {}

  create(input: NewSession): Session {
    const pos =
      this.db
        .select({ m: max(t.sessions.queue_position) })
        .from(t.sessions)
        .get()?.m ?? 0;
    const row: Session = {
      id: input.id ?? newId(),
      repo_id: input.repo_id,
      name: input.name,
      origin: input.origin,
      state: 'queued',
      wait_reason: null,
      mode: input.mode,
      prompt: input.prompt,
      start_branch: input.start_branch ?? null,
      base_sha: input.base_sha ?? null,
      branch: input.branch,
      worktree_path: null,
      agent: input.agent ?? 'claude',
      agent_session_id: null,
      budget_usd: input.budget_usd,
      max_turns: input.max_turns,
      cost_usd: 0,
      turns: 0,
      queue_position: pos + 1,
      start_after: input.start_after ?? null,
      pr_number: null,
      pr_url: null,
      issue_number: input.issue_number ?? null,
      watchers: 0,
      carry_in_json: input.carry_in_json ?? null,
      error: null,
      created_at: nowIso(),
      started_at: null,
      ended_at: null,
      summary: null,
    };
    this.db.insert(t.sessions).values(row).run();
    return row;
  }

  get(id: string): Session | undefined {
    return this.db.select().from(t.sessions).where(eq(t.sessions.id, id)).get();
  }

  require(id: string): Session {
    const s = this.get(id);
    if (!s) throw new NotFoundError('session');
    return s;
  }

  /** Look up by id or by name (names are unique enough for the CLI; newest wins). */
  find(idOrName: string): Session | undefined {
    return (
      this.get(idOrName) ??
      this.db
        .select()
        .from(t.sessions)
        .where(eq(t.sessions.name, idOrName))
        .orderBy(desc(t.sessions.created_at))
        .get()
    );
  }

  list(filter: SessionFilter = {}): Session[] {
    const where: SQL[] = [];
    if (filter.repo_id) where.push(eq(t.sessions.repo_id, filter.repo_id));
    if (filter.states?.length) where.push(inArray(t.sessions.state, filter.states));
    return this.db
      .select()
      .from(t.sessions)
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(t.sessions.created_at))
      .limit(filter.limit ?? 500)
      .all();
  }

  /**
   * Move a session to a new state, enforcing the state machine.
   * Sets started_at on first start, ended_at on terminal states, and wait_reason for waiting.
   */
  /**
   * A running session blocked on the owner (an approval, or the agent's question) keeps its slot
   * for a while (the approval timeout) before it parks as 'waiting'. Meanwhile wait_reason says
   * what it needs, so every client can show it; any state change clears it.
   */
  markAwaitingOwner(id: string, reason: 'approval' | 'question' | null): void {
    this.db
      .update(t.sessions)
      .set({ wait_reason: reason })
      .where(and(eq(t.sessions.id, id), eq(t.sessions.state, 'running')))
      .run();
  }

  transition(
    id: string,
    to: SessionState,
    extra: Partial<Pick<Session, 'error' | 'summary' | 'start_after' | 'queue_position'>> & {
      wait_reason?: WaitReason | null;
    } = {},
  ): Session {
    const s = this.require(id);
    if (s.state === 'waiting' && to === 'waiting') {
      // Already waiting: only the reason changes (e.g. approval → laptop).
      const reason = extra.wait_reason ?? s.wait_reason;
      if (reason !== s.wait_reason) {
        this.db.update(t.sessions).set({ wait_reason: reason }).where(eq(t.sessions.id, id)).run();
      }
      return this.require(id);
    }
    if (!canTransition(s.state, to)) {
      throw new ConflictError(`session ${s.name} cannot go from ${s.state} to ${to}`);
    }
    const now = nowIso();
    const patch: Partial<Session> = {
      state: to,
      wait_reason: to === 'waiting' ? (extra.wait_reason ?? null) : null,
    };
    if (extra.error !== undefined) patch.error = extra.error;
    if (extra.summary !== undefined) patch.summary = extra.summary;
    if (extra.start_after !== undefined) patch.start_after = extra.start_after;
    if (extra.queue_position !== undefined) patch.queue_position = extra.queue_position;
    if (to === 'starting' && !s.started_at) patch.started_at = now;
    if (to === 'merged' || to === 'closed' || to === 'cancelled') patch.ended_at = now;
    if (to === 'running' || to === 'queued') patch.error = extra.error ?? null;
    this.db.update(t.sessions).set(patch).where(eq(t.sessions.id, id)).run();
    return this.require(id);
  }

  update(
    id: string,
    patch: Partial<
      Pick<
        Session,
        | 'mode'
        | 'agent_session_id'
        | 'worktree_path'
        | 'base_sha'
        | 'pr_number'
        | 'pr_url'
        | 'watchers'
        | 'summary'
        | 'start_after'
        | 'budget_usd'
        | 'max_turns'
        | 'prompt'
        | 'carry_in_json'
        | 'error'
        | 'queue_position'
      >
    >,
  ): Session {
    this.db.update(t.sessions).set(patch).where(eq(t.sessions.id, id)).run();
    return this.require(id);
  }

  /** Record spend reported by the agent (cumulative values for the session). */
  setUsage(id: string, costUsd: number, turns?: number): Session {
    const patch: Partial<Session> = { cost_usd: costUsd };
    if (turns !== undefined) patch.turns = turns;
    this.db.update(t.sessions).set(patch).where(eq(t.sessions.id, id)).run();
    return this.require(id);
  }

  countInStates(states: readonly SessionState[]): number {
    return this.db
      .select({ n: sql<number>`count(*)` })
      .from(t.sessions)
      .where(inArray(t.sessions.state, [...states]))
      .get()!.n;
  }

  /** Queued sessions ready to start, in queue order. */
  startable(now: string = nowIso()): Session[] {
    return this.db
      .select()
      .from(t.sessions)
      .where(
        and(
          eq(t.sessions.state, 'queued'),
          or(isNull(t.sessions.start_after), lte(t.sessions.start_after, now)),
        ),
      )
      .orderBy(asc(t.sessions.queue_position), asc(t.sessions.created_at))
      .all();
  }

  queue(): Session[] {
    return this.db
      .select()
      .from(t.sessions)
      .where(eq(t.sessions.state, 'queued'))
      .orderBy(asc(t.sessions.queue_position), asc(t.sessions.created_at))
      .all();
  }

  /** Set queue order to the given ids (others keep their relative order after them). */
  reorder(ids: string[]): void {
    this.db.transaction((tx) => {
      ids.forEach((id, i) => {
        tx.update(t.sessions)
          .set({ queue_position: i + 1 })
          .where(and(eq(t.sessions.id, id), eq(t.sessions.state, 'queued')))
          .run();
      });
      const rest = tx
        .select({ id: t.sessions.id })
        .from(t.sessions)
        .where(eq(t.sessions.state, 'queued'))
        .orderBy(asc(t.sessions.queue_position))
        .all()
        .filter((r) => !ids.includes(r.id));
      rest.forEach((r, i) => {
        tx.update(t.sessions)
          .set({ queue_position: ids.length + i + 1 })
          .where(eq(t.sessions.id, r.id))
          .run();
      });
    });
  }

  /** A position ahead of everything in the queue (for "run now" / retry). */
  frontOfQueue(): number {
    const min = this.db
      .select({ m: sql<number | null>`min(${t.sessions.queue_position})` })
      .from(t.sessions)
      .where(eq(t.sessions.state, 'queued'))
      .get()?.m;
    return (min ?? 1) - 1;
  }

  /** Total cost of sessions started at or after `sinceIso`. */
  spendSince(sinceIso: string): number {
    const r = this.db
      .select({ s: sum(t.sessions.cost_usd) })
      .from(t.sessions)
      .where(gte(t.sessions.started_at, sinceIso))
      .get();
    return Number(r?.s ?? 0);
  }

  endedBetween(fromIso: string, toIso: string): Session[] {
    return this.db
      .select()
      .from(t.sessions)
      .where(
        or(
          and(gte(t.sessions.ended_at, fromIso), lte(t.sessions.ended_at, toIso)),
          and(gte(t.sessions.started_at, fromIso), lte(t.sessions.started_at, toIso)),
        ),
      )
      .orderBy(asc(t.sessions.created_at))
      .all();
  }
}

export class EventsRepo {
  constructor(private db: Db) {}

  /** Append an event with the next seq for its session (atomic). Live-only events are not stored. */
  append(sessionId: string, body: SessionEventBody, at: string = nowIso()): StoredEvent {
    const { type, ...payload } = body;
    if (liveOnlyEventTypes.has(type)) {
      return { session_id: sessionId, seq: this.lastSeq(sessionId), type, payload, created_at: at };
    }
    return this.db.transaction((tx) => {
      const last =
        tx
          .select({ m: max(t.events.seq) })
          .from(t.events)
          .where(eq(t.events.session_id, sessionId))
          .get()?.m ?? 0;
      const seq = last + 1;
      tx.insert(t.events)
        .values({
          id: newId(),
          session_id: sessionId,
          seq,
          type,
          payload_json: JSON.stringify(payload),
          created_at: at,
        })
        .run();
      return { session_id: sessionId, seq, type, payload, created_at: at };
    });
  }

  /** Events with seq greater than `afterSeq`, in order. */
  since(sessionId: string, afterSeq = 0, limit = 10_000): StoredEvent[] {
    return this.db
      .select()
      .from(t.events)
      .where(and(eq(t.events.session_id, sessionId), gt(t.events.seq, afterSeq)))
      .orderBy(asc(t.events.seq))
      .limit(limit)
      .all()
      .map((r) => ({
        session_id: r.session_id,
        seq: r.seq,
        type: r.type as StoredEvent['type'],
        payload: JSON.parse(r.payload_json) as StoredEvent['payload'],
        created_at: r.created_at,
      }));
  }

  lastSeq(sessionId: string): number {
    return (
      this.db
        .select({ m: max(t.events.seq) })
        .from(t.events)
        .where(eq(t.events.session_id, sessionId))
        .get()?.m ?? 0
    );
  }
}

export class ApprovalsRepo {
  constructor(private db: Db) {}

  create(sessionId: string, toolName: string, input: unknown): Approval {
    const row: Approval = {
      id: newId(),
      session_id: sessionId,
      tool_name: toolName,
      input_json: JSON.stringify(input ?? null),
      status: 'pending',
      requested_at: nowIso(),
      decided_at: null,
      decided_via: null,
    };
    this.db.insert(t.approvals).values(row).run();
    return row;
  }

  get(id: string): Approval | undefined {
    return this.db.select().from(t.approvals).where(eq(t.approvals.id, id)).get();
  }

  /** Decide a pending approval; returns undefined if it was already decided. */
  decide(id: string, status: 'approved' | 'denied' | 'expired', via: string): Approval | undefined {
    const r = this.db
      .update(t.approvals)
      .set({ status, decided_at: nowIso(), decided_via: via })
      .where(and(eq(t.approvals.id, id), eq(t.approvals.status, 'pending')))
      .returning()
      .all();
    return r[0];
  }

  pending(sessionId?: string): Approval[] {
    const where = sessionId
      ? and(eq(t.approvals.status, 'pending'), eq(t.approvals.session_id, sessionId))
      : eq(t.approvals.status, 'pending');
    return this.db
      .select()
      .from(t.approvals)
      .where(where)
      .orderBy(asc(t.approvals.requested_at))
      .all();
  }

  /** Expire every pending approval of a session (on cancel). */
  expireForSession(sessionId: string): void {
    this.db
      .update(t.approvals)
      .set({ status: 'expired', decided_at: nowIso(), decided_via: 'system' })
      .where(and(eq(t.approvals.session_id, sessionId), eq(t.approvals.status, 'pending')))
      .run();
  }
}

export class HandsCallsRepo {
  constructor(private db: Db) {}

  create(row: {
    id?: string;
    session_id: string;
    device_id: string | null;
    tool: string;
    args: unknown;
  }): HandsCall {
    const full: HandsCall = {
      id: row.id ?? newId(),
      session_id: row.session_id,
      device_id: row.device_id,
      tool: row.tool,
      args_json: JSON.stringify(row.args ?? null),
      status: 'pending',
      exit_code: null,
      output_ref: null,
      stdout_tail: null,
      stderr_tail: null,
      reason: null,
      started_at: nowIso(),
      finished_at: null,
    };
    this.db.insert(t.handsCalls).values(full).run();
    return full;
  }

  update(id: string, patch: Partial<Omit<HandsCall, 'id' | 'session_id'>>): void {
    this.db.update(t.handsCalls).set(patch).where(eq(t.handsCalls.id, id)).run();
  }

  get(id: string): HandsCall | undefined {
    return this.db.select().from(t.handsCalls).where(eq(t.handsCalls.id, id)).get();
  }

  forSession(sessionId: string): HandsCall[] {
    return this.db
      .select()
      .from(t.handsCalls)
      .where(eq(t.handsCalls.session_id, sessionId))
      .orderBy(asc(t.handsCalls.started_at))
      .all();
  }

  pending(): HandsCall[] {
    return this.db
      .select()
      .from(t.handsCalls)
      .where(inArray(t.handsCalls.status, ['pending', 'offline', 'running']))
      .all();
  }
}

export class ReportsRepo {
  constructor(private db: Db) {}

  create(periodStart: string, periodEnd: string, bodyMd: string): Report {
    const row: Report = {
      id: newId(),
      period_start: periodStart,
      period_end: periodEnd,
      body_md: bodyMd,
      sent_at: null,
      created_at: nowIso(),
    };
    this.db.insert(t.reports).values(row).run();
    return row;
  }

  markSent(id: string): void {
    this.db.update(t.reports).set({ sent_at: nowIso() }).where(eq(t.reports.id, id)).run();
  }

  list(limit = 60): Report[] {
    return this.db.select().from(t.reports).orderBy(desc(t.reports.created_at)).limit(limit).all();
  }

  latest(): Report | undefined {
    return this.db.select().from(t.reports).orderBy(desc(t.reports.created_at)).limit(1).get();
  }
}

export class MemoryNotesRepo {
  constructor(private db: Db) {}

  add(repoId: string, sessionId: string | null, text: string): MemoryNote {
    const row = { id: newId(), repo_id: repoId, session_id: sessionId, text, created_at: nowIso() };
    this.db.insert(t.memoryNotes).values(row).run();
    return row;
  }

  forRepo(repoId: string): MemoryNote[] {
    return this.db
      .select()
      .from(t.memoryNotes)
      .where(eq(t.memoryNotes.repo_id, repoId))
      .orderBy(asc(t.memoryNotes.created_at))
      .all();
  }
}

export class PushSubscriptionsRepo {
  constructor(private db: Db) {}

  upsert(deviceId: string, endpoint: string, keys: unknown): void {
    this.db
      .insert(t.pushSubscriptions)
      .values({
        id: newId(),
        device_id: deviceId,
        endpoint,
        keys_json: JSON.stringify(keys),
        created_at: nowIso(),
      })
      .onConflictDoUpdate({
        target: t.pushSubscriptions.endpoint,
        set: { device_id: deviceId, keys_json: JSON.stringify(keys) },
      })
      .run();
  }

  /** Subscriptions of devices that are not revoked. */
  active(): PushSubscription[] {
    return this.db
      .select({ s: t.pushSubscriptions })
      .from(t.pushSubscriptions)
      .innerJoin(t.devices, eq(t.devices.id, t.pushSubscriptions.device_id))
      .where(isNull(t.devices.revoked_at))
      .all()
      .map((r) => r.s);
  }

  removeEndpoint(endpoint: string): void {
    this.db.delete(t.pushSubscriptions).where(eq(t.pushSubscriptions.endpoint, endpoint)).run();
  }
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

export class SettingsRepo {
  constructor(private db: Db) {}

  /** All dashboard settings, stored values merged over defaults and validated. */
  get(): Settings {
    const rows = this.db.select().from(t.settings).all();
    const raw: Record<string, unknown> = {};
    for (const r of rows) raw[r.key] = JSON.parse(r.value_json);
    const merged: Record<string, unknown> = {};
    for (const key of Object.keys(defaultSettings) as (keyof Settings)[]) {
      merged[key] = { ...defaultSettings[key], ...((raw[key] as object | undefined) ?? {}) };
    }
    return settingsSchema.parse(merged);
  }

  /** Validate and store a partial update. Throws a zod error on bad values. */
  patch(update: DeepPartial<Settings>): Settings {
    const current = this.get();
    const next: Record<string, unknown> = { ...current };
    for (const [k, v] of Object.entries(update)) {
      next[k] = { ...(current as Record<string, object>)[k], ...(v as object) };
    }
    const valid = settingsSchema.parse(next);
    this.db.transaction((tx) => {
      for (const key of Object.keys(update) as (keyof Settings)[]) {
        tx.insert(t.settings)
          .values({ key, value_json: JSON.stringify(valid[key]) })
          .onConflictDoUpdate({
            target: t.settings.key,
            set: { value_json: JSON.stringify(valid[key]) },
          })
          .run();
      }
    });
    return valid;
  }

  /** Internal key/value storage for host state that is not a dashboard setting (VAPID keys etc.). */
  getRaw<T>(key: string): T | undefined {
    const r = this.db.select().from(t.settings).where(eq(t.settings.key, key)).get();
    return r ? (JSON.parse(r.value_json) as T) : undefined;
  }

  setRaw(key: string, value: unknown): void {
    this.db
      .insert(t.settings)
      .values({ key, value_json: JSON.stringify(value) })
      .onConflictDoUpdate({ target: t.settings.key, set: { value_json: JSON.stringify(value) } })
      .run();
  }
}

export class EnvironmentsRepo {
  constructor(private db: Db) {}

  get(repoId: string): RepoEnvironment | undefined {
    return this.db
      .select()
      .from(t.repoEnvironments)
      .where(eq(t.repoEnvironments.repo_id, repoId))
      .get();
  }

  upsert(
    repoId: string,
    patch: Partial<Omit<RepoEnvironment, 'id' | 'repo_id'>> &
      Pick<RepoEnvironment, 'env_yaml' | 'source'>,
  ): RepoEnvironment {
    const existing = this.get(repoId);
    if (existing) {
      this.db
        .update(t.repoEnvironments)
        .set(patch)
        .where(eq(t.repoEnvironments.id, existing.id))
        .run();
    } else {
      this.db
        .insert(t.repoEnvironments)
        .values({
          id: newId(),
          repo_id: repoId,
          status: 'pending',
          last_check_at: null,
          log_ref: null,
          ...patch,
        })
        .run();
    }
    return this.get(repoId)!;
  }

  setStatus(repoId: string, status: RepoEnvironment['status'], logRef?: string | null): void {
    const patch: Partial<RepoEnvironment> = { status };
    if (status === 'ready' || status === 'failed') patch.last_check_at = nowIso();
    if (logRef !== undefined) patch.log_ref = logRef;
    this.db
      .update(t.repoEnvironments)
      .set(patch)
      .where(eq(t.repoEnvironments.repo_id, repoId))
      .run();
  }
}

export class SecretsRepo {
  constructor(private db: Db) {}

  set(repoId: string, name: string, valueEnc: string): void {
    this.db
      .insert(t.repoSecrets)
      .values({ id: newId(), repo_id: repoId, name, value_enc: valueEnc, updated_at: nowIso() })
      .onConflictDoUpdate({
        target: [t.repoSecrets.repo_id, t.repoSecrets.name],
        set: { value_enc: valueEnc, updated_at: nowIso() },
      })
      .run();
  }

  /** Names and update times only: values are write-only through the API. */
  names(repoId: string): { name: string; updated_at: string }[] {
    return this.db
      .select({ name: t.repoSecrets.name, updated_at: t.repoSecrets.updated_at })
      .from(t.repoSecrets)
      .where(eq(t.repoSecrets.repo_id, repoId))
      .orderBy(asc(t.repoSecrets.name))
      .all();
  }

  /** Encrypted values, for injecting into tool commands. Never send these to a client. */
  encryptedValues(repoId: string): { name: string; value_enc: string }[] {
    return this.db
      .select({ name: t.repoSecrets.name, value_enc: t.repoSecrets.value_enc })
      .from(t.repoSecrets)
      .where(eq(t.repoSecrets.repo_id, repoId))
      .all();
  }

  remove(repoId: string, name: string): boolean {
    return (
      this.db
        .delete(t.repoSecrets)
        .where(and(eq(t.repoSecrets.repo_id, repoId), eq(t.repoSecrets.name, name)))
        .run().changes > 0
    );
  }
}

export class PortLeasesRepo {
  constructor(private db: Db) {}

  /**
   * Lease the lowest free block of `size` ports within [rangeStart, rangeEnd).
   * Re-leasing for the same owner returns its existing block.
   */
  lease(
    ownerKind: 'session' | 'repo',
    ownerId: string,
    size: number,
    rangeStart = 20000,
    rangeEnd = 30000,
  ): number {
    return this.db.transaction((tx) => {
      const existing = tx
        .select()
        .from(t.portLeases)
        .where(and(eq(t.portLeases.owner_kind, ownerKind), eq(t.portLeases.owner_id, ownerId)))
        .get();
      if (existing) return existing.port_base;
      const taken = tx.select().from(t.portLeases).orderBy(asc(t.portLeases.port_base)).all();
      let base = rangeStart;
      for (const l of taken) {
        if (base + size <= l.port_base) break;
        base = Math.max(base, l.port_base + l.size);
      }
      if (base + size > rangeEnd) throw new ConflictError('no free port block');
      tx.insert(t.portLeases)
        .values({
          port_base: base,
          size,
          owner_kind: ownerKind,
          owner_id: ownerId,
          created_at: nowIso(),
        })
        .run();
      return base;
    });
  }

  get(
    ownerKind: 'session' | 'repo',
    ownerId: string,
  ): { port_base: number; size: number } | undefined {
    return this.db
      .select({ port_base: t.portLeases.port_base, size: t.portLeases.size })
      .from(t.portLeases)
      .where(and(eq(t.portLeases.owner_kind, ownerKind), eq(t.portLeases.owner_id, ownerId)))
      .get();
  }

  release(ownerKind: 'session' | 'repo', ownerId: string): void {
    this.db
      .delete(t.portLeases)
      .where(and(eq(t.portLeases.owner_kind, ownerKind), eq(t.portLeases.owner_id, ownerId)))
      .run();
  }
}

export class FlowStatesRepo {
  constructor(private db: Db) {}

  put(state: string, kind: string, data: unknown, expiresAt: string): void {
    this.db
      .insert(t.flowStates)
      .values({ state, kind, data_json: JSON.stringify(data ?? {}), expires_at: expiresAt })
      .run();
  }

  /** Read and delete a state if it exists, matches the kind and has not expired. */
  take<T>(state: string, kind: string, now: string = nowIso()): T | undefined {
    const rows = this.db
      .delete(t.flowStates)
      .where(and(eq(t.flowStates.state, state), eq(t.flowStates.kind, kind)))
      .returning()
      .all();
    const r = rows[0];
    if (!r || r.expires_at <= now) return undefined;
    return JSON.parse(r.data_json) as T;
  }
}

export class GithubRepo {
  constructor(private db: Db) {}

  saveApp(row: Omit<GithubApp, 'id' | 'created_at'>): GithubApp {
    const full = { ...row, id: newId(), created_at: nowIso() };
    this.db.insert(t.githubApps).values(full).run();
    return full;
  }

  app(): GithubApp | undefined {
    return this.db
      .select()
      .from(t.githubApps)
      .orderBy(desc(t.githubApps.created_at))
      .limit(1)
      .get();
  }

  removeAll(): void {
    this.db.delete(t.githubApps).run();
  }

  saveInstallation(
    githubAppId: string,
    installationId: number,
    accountLogin: string,
  ): GithubInstallation {
    const existing = this.db
      .select()
      .from(t.githubInstallations)
      .where(eq(t.githubInstallations.installation_id, installationId))
      .get();
    if (existing) return existing;
    const row = {
      id: newId(),
      github_app_id: githubAppId,
      installation_id: installationId,
      account_login: accountLogin,
      created_at: nowIso(),
    };
    this.db.insert(t.githubInstallations).values(row).run();
    return row;
  }

  installations(): GithubInstallation[] {
    return this.db.select().from(t.githubInstallations).all();
  }

  installation(id: string): GithubInstallation | undefined {
    return this.db
      .select()
      .from(t.githubInstallations)
      .where(eq(t.githubInstallations.id, id))
      .get();
  }
}
