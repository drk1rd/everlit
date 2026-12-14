# 0003 — Pluggable agents

Status: accepted · 2026-12-14

## Context

The spec ships an `AgentAdapter` interface with Claude as the only v1 agent and Codex next. The owner wants the adapter layer generic, so that any agent can be plugged in without changing the host.

## Decision

1. **One contract, with declared capabilities.** Every adapter implements `AgentAdapter` (`@everlit/agent`) and declares `AgentCapabilities`: native or emulated plan mode, interrupt, resume, per-tool permissions, cost reporting, hands over MCP, how tool environment is applied, and streaming. The runner fills every gap instead of requiring every agent to do everything:
   - emulated modes → a plan-mode note in the prompt, and edit/delete/move tools denied while planning;
   - no interrupt → Stop ends the process; the next message resumes or recaps;
   - no resume → the process is kept alive while parked, and after a restart a new conversation starts with a recap built from the event log;
   - no cost → the runner counts turns so the turn cap still holds;
   - no per-tool permissions, process-wide env, no hands → a one-time notice on the session.
2. **Three ways to plug an agent in**, configured in `config.yaml` under `agents`:
   - **Built-in** adapters (Claude, on the Agent SDK, in P4).
   - **`type: acp`**: any agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com) over stdio, run by the generic `@everlit/adapter-acp` (Gemini CLI `gemini --acp`, Codex through `codex-acp`, Claude through `claude-agent-acp`, OpenCode `opencode acp`, Copilot CLI `copilot --acp --stdio`, and others). Permission requests become Everlit approvals, `usage_update` becomes cost, `session/resume` or `session/load` resumes, and configured mode ids map to plan and build.
   - **`type: module`**: a JavaScript module whose default export is `defineAgentPlugin({ options?, create(ctx, options) })`. Its options are validated with the plugin's own zod schema, and the adapter it returns is validated before it is registered.
3. **Laptop tools for out-of-process agents** go through a small stdio MCP server (`hands-mcp.js`, shipped with the host). It talks to the session over a per-session Unix socket that checks a token. In-process adapters call the hands toolset directly.
4. **A conformance kit** (`runAdapterConformance`) checks any adapter against the contract: it reports its conversation id first, takes turns in order, honours interrupt, routes permission requests, closes cleanly, resumes by id, and emits only valid events. It returns a report instead of asserting, so it works in tests and later in `everlit doctor`.
5. A session records its agent id. A plugin that fails to load is logged and skipped; it never stops the host.

## Consequences

- Codex, Gemini and others work in v1 through ACP with no new adapter code. This narrows the spec's "agents other than Claude Code are not in v1" line: the Claude adapter remains the reference one, and ACP agents are supported with the gaps their capabilities declare.
- For ACP agents, repo env values and secrets reach the whole agent process (the protocol has no tool-only environment), and the host's API-key isolation applies only to the agent's own keys being passed through. The session shows a notice saying so.
- Cost for ACP agents is only as good as their `usage_update`. Agents that never send it are held to their turn cap.
