import type { ApprovalView, SessionView } from '@everlit/protocol';
import type { Colors } from './io.js';
import type { SessionEvent } from './socket.js';

function short(v: unknown, max = 160): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  const one = (s ?? '').replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** The most useful one-line view of a tool call's input. */
export function describeTool(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const bare = name.replace(/^mcp__hands__/, '');
  const arg = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.title;
  return arg !== undefined ? `${bare} ${short(arg, 120)}` : bare;
}

export function stateLabel(s: SessionView): string {
  if (s.state === 'running' && s.wait_reason === 'question') return 'needs your reply';
  if (s.state === 'running' && s.wait_reason === 'approval') return 'needs approval';
  if (s.state === 'waiting') {
    return (
      {
        approval: 'waiting for approval',
        question: 'waiting for you',
        laptop: 'waiting on laptop',
      }[s.wait_reason ?? ''] ?? 'waiting'
    );
  }
  return s.state.replace(/_/g, ' ');
}

export function headerLine(s: SessionView, c: Colors): string {
  const repo = s.repo_full_name ?? 'repo';
  return `${c.bold(repo)} · ${s.name} · ${s.mode} · ${stateLabel(s)} · $${s.cost_usd.toFixed(2)}/$${s.budget_usd.toFixed(2)} · running on host`;
}

/** Render one stored event as terminal lines (empty for events not shown). */
export function renderEvent(e: SessionEvent, c: Colors): string[] {
  const p = e.payload;
  switch (e.type) {
    case 'user_message':
      return [
        c.cyan(`› ${String(p.text ?? '')}`) +
          (p.via && p.via !== 'cli' ? c.dim(`  (from ${String(p.via)})`) : ''),
      ];
    case 'text':
      return [String(p.text ?? ''), ''];
    case 'question':
      return [c.yellow(`? ${String(p.text ?? '')}`), ''];
    case 'tool_call':
      return [c.dim(`  ● ${describeTool(String(p.name ?? ''), p.input)}`)];
    case 'tool_result':
      return p.ok ? [] : [c.red(`    ✗ ${short(p.summary ?? 'failed')}`)];
    case 'approval_requested':
      return [
        c.magenta(`  ◆ approval needed: ${describeTool(String(p.tool_name ?? ''), p.input)}`),
      ];
    case 'approval_decided':
      return [c.dim(`  ◆ ${String(p.decision)} (${String(p.via)})`)];
    case 'mode_changed':
      return [
        c.blue(
          `— ${p.mode === 'build' ? 'build mode: the agent may now make changes' : 'plan mode: the agent plans and changes nothing'} —`,
        ),
      ];
    case 'interrupted':
      return [c.yellow('— stopped —')];
    case 'notice':
      return [(p.level === 'warning' ? c.yellow : c.dim)(`! ${String(p.text ?? '')}`)];
    case 'error':
      return [c.red(`✗ ${String(p.message ?? 'error')}`)];
    case 'done':
      return [c.green('✓ done')];
    case 'state_changed': {
      const st = String(p.state);
      if (st === 'ready_for_review') return [c.green('✓ ready for review')];
      if (st === 'failed') return [c.red('✗ failed')];
      if (st === 'cancelled') return [c.red('✗ cancelled')];
      if (st === 'waiting' && p.wait_reason === 'laptop')
        return [c.yellow('… waiting on your laptop')];
      return [];
    }
    default:
      return [];
  }
}

export function approvalPrompt(a: ApprovalView, c: Colors): string {
  return c.magenta(`Allow ${describeTool(a.tool_name, a.input)}?  [y] yes  [n] no`);
}

export const HELP_LINES = [
  'Type to send a message. Esc stops the current step.',
  '/go  build mode    /plan  plan mode    /tonight  queue for tonight',
  '/cost  spend       /detach  leave it running    /help',
];
