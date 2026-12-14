# 0005 — The Claude adapter and API key isolation

Status: accepted · 2026-12-14

## Context

The built-in agent runs Claude Code through the Claude Agent SDK on the host. The host's Anthropic API key must reach Claude Code but never the commands the agent runs (spec security model: "M4 checks whether the agent's shell commands can read it and strips it from their environment if they can"). A repo must not be able to loosen Everlit's policy.

## Decision

- **Streaming input mode.** `query()` gets an async queue of user messages that the runner keeps feeding. `interrupt()` is Stop, and `setPermissionMode('plan' | 'default')` switches plan and build.
- **Permissions.** `permissionMode` is `plan` or `default`, and every prompt goes through `canUseTool` to the runner, then to the repo policy and approvals. `ExitPlanMode` and `AskUserQuestion` are answered by the adapter: the plan or question is shown to the owner as a question event, and the agent is told to stop and wait.
- **No filesystem settings** (`settingSources: []`), so a repo's `.claude/settings.json` cannot add allow rules or hooks. The repo's `CLAUDE.md` files are appended to the `claude_code` system prompt preset instead.
- **Own config directory** (`CLAUDE_CONFIG_DIR=<data>/claude`). Conversations for resume live there, apart from the host user's `~/.claude`, and no personal sign-in is used. v1 uses the API key, as the spec says.
- **Key isolation.** The Claude Code process environment is built explicitly: the session's tool environment (an allowlist plus repo env, secrets and ports; ADR 0004), the API key, and `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, which makes Claude Code strip Anthropic and cloud credentials from every subprocess it starts (Bash, hooks, MCP servers). `EVERLIT_SECRET_KEY` and other host variables are never in it. The opt-in e2e test runs `printenv ANTHROPIC_API_KEY` through the agent and asserts that the key is absent.
- **Laptop tools** are an in-process MCP server (`createSdkMcpServer`), so they need no shim.
- **Caps.** The runner passes what is left of the session's budget and turns as `maxBudgetUsd` and `maxTurns`, and also enforces both itself. Cost events count from each agent start; the runner adds them to the session's totals.
- **Defaults:** model `claude-opus-5-5`, effort `high`, both configurable in `config.yaml` under `claude`.

## Consequences

- Isolation depends on Claude Code honouring `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`. The e2e check is the guard; if it ever fails, the fallback is `sandbox.credentials.envVars` (`deny`) with the sandbox enabled.
- Repo-level Claude Code settings (custom hooks, permissions) are ignored by design; skills and commands from a repo's `.claude/` are not loaded in v1.
