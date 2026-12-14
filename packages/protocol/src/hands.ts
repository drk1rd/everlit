import { z } from 'zod';

/** /v1/hands: the laptop daemon's socket. */

export const handsToolNameSchema = z.enum(['laptop_status', 'laptop_run', 'laptop_read_file']);

export const handsAllowlistSchema = z.object({
  folders: z.array(z.string()),
  commands: z.array(z.string()),
  read_files: z.boolean(),
  timeout_seconds: z.number().int().positive(),
});
export type HandsAllowlist = z.infer<typeof handsAllowlistSchema>;

export const laptopToHostSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    device_id: z.string(),
    version: z.string(),
    tools: handsAllowlistSchema,
  }),
  z.object({
    type: z.literal('result'),
    call_id: z.string(),
    ok: z.boolean(),
    exit_code: z.number().int().nullable().optional(),
    stdout_tail: z.string().max(64_000).optional(),
    stderr_tail: z.string().max(64_000).optional(),
    output_ref: z.string().nullable().optional(),
    content: z.string().max(2_000_000).optional(),
    data: z.unknown().optional(),
  }),
  z.object({ type: z.literal('refused'), call_id: z.string(), reason: z.string() }),
  z.object({ type: z.literal('ping') }),
  z.object({ type: z.literal('pong') }),
]);
export type LaptopToHost = z.infer<typeof laptopToHostSchema>;

export const hostToLaptopSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('call'),
    call_id: z.string(),
    session_id: z.string(),
    tool: handsToolNameSchema,
    args: z.record(z.string(), z.unknown()),
  }),
  z.object({ type: z.literal('ping') }),
  z.object({ type: z.literal('pong') }),
]);
export type HostToLaptop = z.infer<typeof hostToLaptopSchema>;

/** Three missed heartbeats mark a laptop offline. */
export const HANDS_MISSED_PINGS = 3;
