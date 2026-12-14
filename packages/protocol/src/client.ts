import { z } from 'zod';
import { sessionModeSchema } from '@everlit/core';

/** /v1/clients: the WebSocket the CLI and the dashboard share. JSON, one message per frame. */

export const clientToHostSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('subscribe'),
    session_id: z.string().min(1),
    from_seq: z.number().int().min(0).default(0),
  }),
  z.object({ type: z.literal('unsubscribe'), session_id: z.string().min(1) }),
  z.object({
    type: z.literal('send'),
    session_id: z.string().min(1),
    text: z.string().min(1).max(200_000),
  }),
  z.object({ type: z.literal('interrupt'), session_id: z.string().min(1) }),
  z.object({ type: z.literal('set_mode'), session_id: z.string().min(1), mode: sessionModeSchema }),
  z.object({
    type: z.literal('approve'),
    approval_id: z.string().min(1),
    decision: z.enum(['approved', 'denied']),
  }),
  z.object({ type: z.literal('ping') }),
  z.object({ type: z.literal('pong') }),
]);
export type ClientToHost = z.infer<typeof clientToHostSchema>;

/** A session as clients see it (the session row, minus internals). */
export const sessionViewSchema = z.object({
  id: z.string(),
  repo_id: z.string(),
  repo_full_name: z.string().optional(),
  name: z.string(),
  origin: z.string(),
  state: z.string(),
  wait_reason: z.string().nullable(),
  mode: sessionModeSchema,
  prompt: z.string(),
  branch: z.string(),
  agent: z.string(),
  budget_usd: z.number(),
  max_turns: z.number(),
  cost_usd: z.number(),
  turns: z.number(),
  queue_position: z.number().nullable(),
  start_after: z.string().nullable(),
  pr_number: z.number().nullable(),
  pr_url: z.string().nullable(),
  watchers: z.number(),
  error: z.string().nullable(),
  summary: z.string().nullable(),
  created_at: z.string(),
  started_at: z.string().nullable(),
  ended_at: z.string().nullable(),
});
export type SessionView = z.infer<typeof sessionViewSchema>;

export const approvalViewSchema = z.object({
  id: z.string(),
  session_id: z.string(),
  tool_name: z.string(),
  input: z.unknown(),
  status: z.string(),
  requested_at: z.string(),
  decided_at: z.string().nullable(),
  decided_via: z.string().nullable(),
});
export type ApprovalView = z.infer<typeof approvalViewSchema>;

export const hostToClientSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('event'),
    session_id: z.string(),
    seq: z.number().int(),
    event_type: z.string(),
    payload: z.unknown(),
    created_at: z.string(),
    /** Live-only events (text_delta) are not stored and carry the last stored seq. */
    live: z.boolean().optional(),
  }),
  z.object({ type: z.literal('session_update'), session: sessionViewSchema }),
  z.object({ type: z.literal('approval_request'), approval: approvalViewSchema }),
  z.object({ type: z.literal('approval_decided'), approval: approvalViewSchema }),
  /** Sent after replay finishes for a subscription; later events are live. */
  z.object({ type: z.literal('subscribed'), session_id: z.string(), last_seq: z.number().int() }),
  z.object({
    type: z.literal('error'),
    message: z.string(),
    code: z.string().optional(),
    ref: z.string().optional(),
  }),
  z.object({ type: z.literal('ping') }),
  z.object({ type: z.literal('pong') }),
]);
export type HostToClient = z.infer<typeof hostToClientSchema>;

/** Heartbeat interval on both sockets. */
export const PING_INTERVAL_MS = 15_000;
