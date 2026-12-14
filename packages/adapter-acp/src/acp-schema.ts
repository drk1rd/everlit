import { z } from 'zod';

/*
 * The parts of the Agent Client Protocol (v1) Everlit relies on, validated as they arrive.
 * Objects are loose: agents may send fields we do not use.
 */

export const ACP_PROTOCOL_VERSION = 1;

export const initializeResultSchema = z.looseObject({
  protocolVersion: z.number().int(),
  agentCapabilities: z
    .looseObject({
      loadSession: z.boolean().optional(),
      sessionCapabilities: z
        .looseObject({ resume: z.unknown().optional(), close: z.unknown().optional() })
        .nullish(),
      mcpCapabilities: z.looseObject({ http: z.boolean().optional() }).nullish(),
    })
    .nullish(),
  agentInfo: z.looseObject({ name: z.string(), version: z.string().optional() }).nullish(),
  authMethods: z.array(z.looseObject({ id: z.string(), name: z.string().optional() })).nullish(),
});
export type InitializeResult = z.infer<typeof initializeResultSchema>;

const modesSchema = z
  .looseObject({
    currentModeId: z.string(),
    availableModes: z.array(z.looseObject({ id: z.string(), name: z.string().optional() })),
  })
  .nullish();

export const newSessionResultSchema = z.looseObject({
  sessionId: z.string().min(1),
  modes: modesSchema,
});
export const loadSessionResultSchema = z.looseObject({ modes: modesSchema }).nullish();

export const promptResultSchema = z.looseObject({
  stopReason: z.string(),
});

const contentBlockSchema = z.looseObject({ type: z.string(), text: z.string().optional() });

const toolCallContentSchema = z.looseObject({
  type: z.string(),
  content: contentBlockSchema.optional(),
  path: z.string().optional(),
  newText: z.string().optional(),
});

export const toolCallFieldsSchema = z.looseObject({
  toolCallId: z.string(),
  title: z.string().nullish(),
  name: z.string().nullish(),
  kind: z.string().nullish(),
  status: z.enum(['pending', 'in_progress', 'completed', 'failed']).nullish(),
  content: z.array(toolCallContentSchema).nullish(),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
});
export type ToolCallFields = z.infer<typeof toolCallFieldsSchema>;

export const sessionUpdateSchema = z.looseObject({
  sessionId: z.string(),
  update: z.looseObject({ sessionUpdate: z.string() }),
});

export const messageChunkSchema = z.looseObject({
  messageId: z.string().nullish(),
  content: contentBlockSchema,
});

export const usageUpdateSchema = z.looseObject({
  used: z.number().optional(),
  size: z.number().optional(),
  cost: z.looseObject({ amount: z.number(), currency: z.string() }).nullish(),
});

export const requestPermissionSchema = z.looseObject({
  sessionId: z.string(),
  toolCall: toolCallFieldsSchema,
  options: z.array(
    z.looseObject({
      optionId: z.string(),
      name: z.string().optional(),
      kind: z.enum(['allow_once', 'allow_always', 'reject_once', 'reject_always']),
    }),
  ),
});
