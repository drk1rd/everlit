# 0012 — Session containers

Status: accepted · 2026-12-14

## Decision

- **Which sessions.** `env.yaml` gets `container: auto | off | <image>`, default `auto`: a repo with a `.devcontainer/devcontainer.json` (or `.devcontainer.json`) runs each session in a container made from it; others run on the host as before. An image name forces one; `off` forces the host. From devcontainer.json Everlit uses `image`, `build` (`dockerfile`, `context`, `args`) and `containerEnv`/`remoteEnv`; features, lifecycle commands and Docker Compose devcontainers are not supported yet.
- **What runs inside.** The agent process itself, through the Claude Agent SDK's `spawnClaudeCodeProcess` (and the ACP adapter's launch), so every command the agent runs is in the container too. Setup runs inside as well, so native dependencies are built for the container. `docker exec` carries environment values in its own environment, never on the command line.
- **What is mounted, at the same paths:** the session's worktree, the repo's git data, the repo's package caches, the agent's state (`data_dir/claude`), a per-session home and a run directory for the laptop-tools socket (read-write); the host's Claude Code binary and Everlit's laptop-tools bridge (read-only). Nothing else from the host, so other repos, the database and the host's keys are out of reach.
- **The image runs the host's Claude Code binary,** so it must be glibc-based (Debian, Ubuntu; most devcontainer images). Alpine images are detected and the session falls back to the host with a warning. ACP agents must be installed in the image.
- **Network:** the container uses the host's network, so repo services, session ports and Preview links work unchanged. The isolation is of files and processes, not of the network.
- **Lifecycle:** one container per session (`everlit-<session id>`, labelled), started when the session's agent starts and reused across restarts, removed when the session ends. Images built from a Dockerfile are tagged by the Dockerfile's hash. If Docker is unavailable or the container cannot start, the session runs on the host and says why.

## Consequences

- A repo that already has a devcontainer gets isolation without new configuration. Owners who want the old behaviour set `container: off`.
- Sessions of the same repo share the repo's git data and caches, as before; the container isolates the host from the agent, not one session of a repo from another.
- Tests: real-Docker tests (skipped without Docker) cover same-path mounts, the host user's uid, environment handling, Alpine refusal, setup inside the container from a devcontainer.json, and removal; on Linux, the real Claude Code binary runs inside a container.
