import { z } from 'zod';
import { sessionModeSchema, sessionStateSchema } from '@everlit/core';

/** Request bodies of the REST API (/v1). Responses are documented by the views they return. */

const prompt = z.string().trim().min(1).max(100_000);

export const carryInBodySchema = z.object({
  branch: z.string().max(255).optional(),
  head_sha: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/)
    .optional(),
  /** base64 git bundle of commits not on the remote. */
  bundle_b64: z.string().optional(),
  /** base64 `git diff --binary HEAD`. */
  patch_b64: z.string().optional(),
  /** base64 tar of untracked, non-ignored files. */
  untracked_tar_b64: z.string().optional(),
});
export type CarryInBody = z.infer<typeof carryInBodySchema>;

export const createSessionBodySchema = z
  .object({
    repo_id: z.string().min(1),
    prompt,
    origin: z.enum(['cli', 'dashboard', 'telegram']).default('dashboard'),
    mode: sessionModeSchema.optional(),
    agent: z.string().min(1).optional(),
    budget_usd: z.number().positive().max(1000).optional(),
    max_turns: z.number().int().positive().max(10_000).optional(),
    /** Start tonight (at tonight_starts_at) instead of when a slot is free. */
    tonight: z.boolean().optional(),
    start_after: z.iso.datetime().optional(),
    start_branch: z.string().max(255).optional(),
    carry_in: carryInBodySchema.optional(),
  })
  .strict();
export type CreateSessionBody = z.infer<typeof createSessionBodySchema>;

export const listSessionsQuerySchema = z.object({
  repo_id: z.string().optional(),
  state: z
    .string()
    .optional()
    .transform((s) => (s ? s.split(',') : undefined))
    .pipe(z.array(sessionStateSchema).optional()),
  limit: z.coerce.number().int().positive().max(500).optional(),
});

export const sendMessageBodySchema = z
  .object({ text: z.string().trim().min(1).max(200_000) })
  .strict();
export const retryBodySchema = z
  .object({ message: z.string().trim().min(1).max(200_000).optional() })
  .strict();
export const setModeBodySchema = z.object({ mode: sessionModeSchema }).strict();
/** Edit a session that has not started yet (the Queue page's Edit). */
export const editQueuedSessionBodySchema = z
  .object({
    prompt: prompt.optional(),
    mode: sessionModeSchema.optional(),
    budget_usd: z.number().positive().max(1000).optional(),
    max_turns: z.number().int().positive().max(10_000).optional(),
    /** 'now' = next free slot, 'tonight' = tonight_starts_at, or an exact time. */
    start: z.union([z.enum(['now', 'tonight']), z.iso.datetime()]).optional(),
  })
  .strict();
export const reorderQueueBodySchema = z
  .object({ order: z.array(z.string().min(1)).max(1000) })
  .strict();
export const decideApprovalBodySchema = z
  .object({ decision: z.enum(['approved', 'denied']) })
  .strict();
export const bulkApprovalsBodySchema = z
  .object({
    ids: z.array(z.string().min(1)).min(1).max(500),
    decision: z.enum(['approved', 'denied']),
  })
  .strict();

export const importRepoBodySchema = z
  .object({
    /** A GitHub owner/name (with the GitHub App, P8), any git URL, or a local path on the host. */
    source: z.string().trim().min(1).max(2000),
    full_name: z.string().trim().min(1).max(200).optional(),
    default_branch: z.string().trim().min(1).max(255).optional(),
  })
  .strict();

export const patchRepoBodySchema = z
  .object({
    policy_yaml: z.string().max(100_000).nullable().optional(),
    memory_md: z.string().max(200_000).optional(),
  })
  .strict();

export const putEnvBodySchema = z.object({ env_yaml: z.string().max(100_000) }).strict();
export const putSecretBodySchema = z.object({ value: z.string().min(1).max(100_000) }).strict();

export const pairingCodeBodySchema = z
  .object({ kind: z.enum(['laptop', 'browser']).default('laptop') })
  .strict();
export const pairBodySchema = z
  .object({ code: z.string().trim().min(6).max(32), name: z.string().trim().min(1).max(100) })
  .strict();

// Auth
export const passwordSetupBeginSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    password: z.string().min(12, 'use at least 12 characters').max(1024),
  })
  .strict();
export const passwordSetupFinishSchema = z
  .object({ state: z.string().min(1), code: z.string().regex(/^\d{6}$/) })
  .strict();
export const passwordLoginSchema = z
  .object({
    password: z.string().min(1).max(1024),
    code: z.string().regex(/^\d{6}$/),
    device_name: z.string().max(100).optional(),
  })
  .strict();
export const passkeySetupOptionsSchema = z
  .object({ name: z.string().trim().min(1).max(100) })
  .strict();
export const passkeyVerifySchema = z
  .object({
    state: z.string().min(1),
    response: z.record(z.string(), z.unknown()),
    device_name: z.string().max(100).optional(),
  })
  .strict();
