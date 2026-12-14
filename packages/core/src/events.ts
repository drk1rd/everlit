import { z } from 'zod';
import { sessionModeSchema, sessionStateSchema, waitReasonSchema } from './session-state.js';

/**
 * Events an agent adapter produces (the spec's AgentEvent), validated at the adapter boundary.
 */
export const agentEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('agent_session'), id: z.string() }),
  z.object({ type: z.literal('text'), text: z.string() }),
  /** Live-only partial text; never persisted (decision D5). */
  z.object({ type: z.literal('text_delta'), text: z.string() }),
  z.object({ type: z.literal('tool_call'), id: z.string(), name: z.string(), input: z.unknown() }),
  z.object({
    type: z.literal('tool_result'),
    id: z.string(),
    ok: z.boolean(),
    summary: z.string(),
  }),
  z.object({ type: z.literal('question'), text: z.string() }),
  z.object({ type: z.literal('turn_end') }),
  z.object({
    type: z.literal('cost'),
    usd: z.number().min(0),
    turns: z.number().int().min(0).optional(),
  }),
  z.object({ type: z.literal('parked'), reason: z.enum(['approval', 'laptop_offline']) }),
  z.object({ type: z.literal('done'), result: z.string() }),
  z.object({ type: z.literal('error'), message: z.string() }),
]);
export type AgentEvent = z.infer<typeof agentEventSchema>;

/** Events the host itself adds to a session's stream. */
export const hostEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('user_message'), text: z.string(), via: z.string() }),
  z.object({ type: z.literal('mode_changed'), mode: sessionModeSchema }),
  z.object({
    type: z.literal('state_changed'),
    state: sessionStateSchema,
    wait_reason: waitReasonSchema.nullable().optional(),
  }),
  z.object({
    type: z.literal('approval_requested'),
    approval_id: z.string(),
    tool_name: z.string(),
    input: z.unknown(),
  }),
  z.object({
    type: z.literal('approval_decided'),
    approval_id: z.string(),
    decision: z.enum(['approved', 'denied', 'expired']),
    via: z.string(),
  }),
  z.object({ type: z.literal('interrupted'), via: z.string() }),
  z.object({ type: z.literal('notice'), level: z.enum(['info', 'warning']), text: z.string() }),
]);
export type HostEvent = z.infer<typeof hostEventSchema>;

export const sessionEventBodySchema = z.union([agentEventSchema, hostEventSchema]);
export type SessionEventBody = AgentEvent | HostEvent;
export type SessionEventType = SessionEventBody['type'];

/** An event as stored and sent to clients. */
export interface StoredEvent {
  session_id: string;
  seq: number;
  type: SessionEventType;
  payload: Omit<SessionEventBody, 'type'>;
  created_at: string;
}

/** Events that are streamed live but never written to the events table. */
export const liveOnlyEventTypes: ReadonlySet<SessionEventType> = new Set(['text_delta']);
