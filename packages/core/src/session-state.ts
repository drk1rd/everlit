import { z } from 'zod';

/**
 * Session lifecycle (ADR 0002):
 *
 *   queued → starting → running ⇄ waiting → ready_for_review → merged | closed
 *   failed and cancelled are reachable from any live state; retry takes
 *   ready_for_review or failed back to running (or queued when no slot is free).
 *   starting, running and waiting go back to queued when the host restarts or a session
 *   is sent to tonight's queue.
 *
 * `waiting` frees its runner slot. Its reason is stored in sessions.wait_reason.
 */
export const sessionStates = [
  'queued',
  'starting',
  'running',
  'waiting',
  'ready_for_review',
  'merged',
  'closed',
  'failed',
  'cancelled',
] as const;
export const sessionStateSchema = z.enum(sessionStates);
export type SessionState = z.infer<typeof sessionStateSchema>;

export const waitReasons = ['approval', 'question', 'laptop'] as const;
export const waitReasonSchema = z.enum(waitReasons);
export type WaitReason = z.infer<typeof waitReasonSchema>;

export const sessionModeSchema = z.enum(['plan', 'build']);
export type SessionMode = z.infer<typeof sessionModeSchema>;

export const sessionOriginSchema = z.enum(['cli', 'dashboard', 'telegram', 'issue']);
export type SessionOrigin = z.infer<typeof sessionOriginSchema>;

const transitions: Record<SessionState, readonly SessionState[]> = {
  queued: ['starting', 'cancelled'],
  starting: ['running', 'failed', 'cancelled', 'queued'],
  running: ['waiting', 'ready_for_review', 'failed', 'cancelled', 'queued'],
  waiting: ['running', 'failed', 'cancelled', 'queued'],
  ready_for_review: ['running', 'queued', 'merged', 'closed', 'cancelled'],
  failed: ['running', 'queued', 'cancelled'],
  merged: [],
  closed: [],
  cancelled: [],
};

export function canTransition(from: SessionState, to: SessionState): boolean {
  return transitions[from].includes(to);
}

export const terminalStates: readonly SessionState[] = ['merged', 'closed', 'cancelled'];
/** States that hold a runner slot. */
export const slotStates: readonly SessionState[] = ['starting', 'running'];
/** States in which the agent process is (or should be) alive. */
export const liveStates: readonly SessionState[] = ['starting', 'running', 'waiting'];

export function isTerminal(state: SessionState): boolean {
  return terminalStates.includes(state);
}
