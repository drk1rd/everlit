# 0008 — Laptop hands: the laptop owns its allowlist

Status: accepted · 2026-12-14

## Context

The host could one day be compromised, and it holds a line into the laptop. The spec says: "The laptop enforces its own allowlist, which the host cannot change. No arbitrary shell, no file writes, no browser control in v1. Every call is logged on both sides."

## Decision

- **`~/.everlit/hands.yaml` is the only authority.** It holds folders, exact commands (or `prefix*` rules), `read_files` and a timeout. Only the laptop reads it, and the daemon re-reads it when it changes. The host learns the allowlist from `hello`, for display only; nothing the host sends can widen it. A fresh install writes a starter file that allows nothing.
- **Command matching:** a rule matches the whole command, or with a trailing `*` its prefix. Extra arguments may not contain shell metacharacters (`; & | $ \` < > ( ) { } \`), so an allowed command cannot carry a second one. The working folder and read paths are resolved to real paths (symlinks included) and must be inside an allowed folder.
- **Three tools only:** `laptop_status`, `laptop_run` and `laptop_read_file` (text, up to 1 MB). Commands run with the daemon's environment minus anything named like a token, secret, password or key. Full output goes to `~/.everlit/hands-output/<call>.log`; the host gets tails.
- **Logged on both sides:** the laptop appends JSON lines to `~/.everlit/hands.log`; the host records every call in `hands_calls` (device, status, exit code, tails, reason).
- **Sleep without failure (D3):** with no laptop online, a call waits. The session moves to `waiting: laptop` and frees its slot, and the call goes out the moment a laptop says `hello`. After 24 hours it returns "offline". If the laptop drops mid-call, the agent is told the outcome is unknown and to check before retrying. Three missed heartbeats (15 s each) mark a laptop offline.
- **Service install, user level, no admin:** a launchd agent on macOS, a systemd user unit on Linux, a logon scheduled task on Windows (the spec's "Windows service" would need administrator rights). All run `everlit hands run` from the same `everlit` package. `everlit login` installs it.

## Consequences

- An agent cannot reach the laptop until the owner edits `hands.yaml`, which is deliberate.
- Commands still run with the owner's user rights inside the allowed folders. The allowlist, not a sandbox, is the boundary in v1.
