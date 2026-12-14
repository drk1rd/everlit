import { z } from 'zod';
import type { AgentEvent } from '@everlit/core';

/*
 * The parts of the Agent SDK's messages Everlit relies on, validated loosely so that new SDK
 * fields never break us but a changed shape we depend on fails loudly in tests.
 */

const textBlock = z.looseObject({ type: z.literal('text'), text: z.string() });
const toolUseBlock = z.looseObject({
  type: z.literal('tool_use'),
  id: z.string(),
  name: z.string(),
  input: z.unknown(),
});
const toolResultBlock = z.looseObject({
  type: z.literal('tool_result'),
  tool_use_id: z.string(),
  is_error: z.boolean().nullish(),
  content: z.unknown(),
});

const systemInit = z.looseObject({
  type: z.literal('system'),
  subtype: z.literal('init'),
  session_id: z.string(),
});
const assistantMsg = z.looseObject({
  type: z.literal('assistant'),
  parent_tool_use_id: z.string().nullish(),
  message: z.looseObject({ content: z.array(z.looseObject({ type: z.string() })) }),
});
const userMsg = z.looseObject({
  type: z.literal('user'),
  parent_tool_use_id: z.string().nullish(),
  message: z.looseObject({
    content: z.union([z.string(), z.array(z.looseObject({ type: z.string() }))]),
  }),
});
const resultMsg = z.looseObject({
  type: z.literal('result'),
  subtype: z.string(),
  is_error: z.boolean().optional(),
  num_turns: z.number(),
  total_cost_usd: z.number(),
  result: z.string().optional(),
  errors: z.array(z.string()).optional(),
});
const streamEvent = z.looseObject({
  type: z.literal('stream_event'),
  parent_tool_use_id: z.string().nullish(),
  event: z.looseObject({
    type: z.string(),
    delta: z.looseObject({ type: z.string(), text: z.string().optional() }).optional(),
  }),
});

/** Per-conversation state the mapper needs. */
export interface MapState {
  /** Set by interrupt(); the next result is the interrupted turn. */
  interrupted: boolean;
  /** Tool calls the adapter answered itself (ExitPlanMode, AskUserQuestion). */
  handled: Set<string>;
}

export function newMapState(): MapState {
  return { interrupted: false, handled: new Set() };
}

function resultSummary(content: unknown): string {
  if (typeof content === 'string') return content.slice(0, 300);
  if (Array.isArray(content)) {
    const text = content
      .map((c) =>
        c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : '',
      )
      .join('\n')
      .trim();
    return text.slice(0, 300);
  }
  return '';
}

/**
 * Turn one SDK message into Everlit events. Subagent traffic (parent_tool_use_id set) is not
 * part of the main conversation and is dropped; its parent Task tool call is reported instead.
 */
export function mapSdkMessage(msg: unknown, state: MapState): AgentEvent[] {
  const type = (msg as { type?: unknown })?.type;
  switch (type) {
    case 'system': {
      const init = systemInit.safeParse(msg);
      return init.success ? [{ type: 'agent_session', id: init.data.session_id }] : [];
    }
    case 'stream_event': {
      const s = streamEvent.safeParse(msg);
      if (!s.success || s.data.parent_tool_use_id) return [];
      const d = s.data.event.delta;
      if (s.data.event.type === 'content_block_delta' && d?.type === 'text_delta' && d.text) {
        return [{ type: 'text_delta', text: d.text }];
      }
      return [];
    }
    case 'assistant': {
      const a = assistantMsg.parse(msg);
      if (a.parent_tool_use_id) return [];
      const out: AgentEvent[] = [];
      for (const block of a.message.content) {
        const t = textBlock.safeParse(block);
        if (t.success && t.data.text.trim()) out.push({ type: 'text', text: t.data.text });
        const u = toolUseBlock.safeParse(block);
        if (u.success)
          out.push({
            type: 'tool_call',
            id: u.data.id,
            name: u.data.name,
            input: u.data.input ?? {},
          });
      }
      return out;
    }
    case 'user': {
      const u = userMsg.parse(msg);
      if (u.parent_tool_use_id || typeof u.message.content === 'string') return [];
      const out: AgentEvent[] = [];
      for (const block of u.message.content) {
        const r = toolResultBlock.safeParse(block);
        if (!r.success) continue;
        if (state.handled.has(r.data.tool_use_id)) {
          state.handled.delete(r.data.tool_use_id);
          out.push({
            type: 'tool_result',
            id: r.data.tool_use_id,
            ok: true,
            summary: 'shown to the owner',
          });
          continue;
        }
        out.push({
          type: 'tool_result',
          id: r.data.tool_use_id,
          ok: !r.data.is_error,
          summary: resultSummary(r.data.content) || (r.data.is_error ? 'failed' : 'done'),
        });
      }
      return out;
    }
    case 'result': {
      const r = resultMsg.parse(msg);
      const out: AgentEvent[] = [{ type: 'cost', usd: r.total_cost_usd, turns: r.num_turns }];
      const wasInterrupted = state.interrupted;
      state.interrupted = false;
      if (r.subtype === 'success' || wasInterrupted) {
        out.push({ type: 'turn_end' });
      } else if (r.subtype === 'error_max_turns' || r.subtype === 'error_max_budget_usd') {
        // The runner's caps stop the session from the cost event; end the turn either way.
        out.push({ type: 'turn_end' });
      } else {
        out.push({
          type: 'error',
          message: r.errors?.length ? r.errors.join('; ') : `the agent stopped (${r.subtype})`,
        });
      }
      return out;
    }
    default:
      return [];
  }
}

/** A question the agent asked through AskUserQuestion, as plain text for every client. */
export function formatAskUserQuestion(input: unknown): string {
  const qs = (input as { questions?: unknown })?.questions;
  if (!Array.isArray(qs) || !qs.length) return 'The agent has a question for you.';
  return qs
    .map((q) => {
      const item = q as { question?: unknown; options?: unknown };
      const opts = Array.isArray(item.options)
        ? item.options
            .map((o) => (o && typeof o === 'object' ? (o as { label?: unknown }).label : o))
            .filter((l): l is string => typeof l === 'string')
        : [];
      return `${String(item.question ?? '')}${opts.length ? `\n${opts.map((o) => `- ${o}`).join('\n')}` : ''}`;
    })
    .join('\n\n');
}
