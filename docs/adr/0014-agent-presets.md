# 0014 — Agent presets, and keys for other agents

Status: accepted · 2026-12-14

## Decision

- **Presets.** `agents.available` accepts `{ preset: codex | gemini | opencode | copilot }`, which expands at load time into a full ACP definition, so the rest of Everlit sees ordinary ACP agents. Any field (id, display name, env, modes, timeout) can be overridden. Launch commands come from each project's documentation and the ACP agent list, checked on 2026-12-14:
  - codex: `npx -y @agentclientprotocol/codex-acp` (the maintained adapter; Zed's `@zed-industries/codex-acp` was archived in July 2026), with `NO_BROWSER=1` because a headless server cannot do the ChatGPT browser login; key `CODEX_API_KEY` or `OPENAI_API_KEY`.
  - gemini: `gemini --acp`; key `GEMINI_API_KEY`. Google now positions Gemini CLI for enterprise use.
  - opencode: `opencode acp`. copilot: `copilot --acp --stdio`.
- **Keys.** Keys for other agents go in `/etc/everlit/everlit.env` with the host's own. At start the host puts every key there except its own three (the Anthropic key, the encryption key and the Telegram token) into its environment, which ACP agents inherit. The Anthropic key stays out, as before (ADR 0005); tool commands still get only an allowlisted environment.

## Consequences

- Adding Codex is two lines: a key in everlit.env and `- { preset: codex }` in config.yaml.
- Preset commands can drift as those projects change; a preset is a default, and a full `type: acp` definition always works.
