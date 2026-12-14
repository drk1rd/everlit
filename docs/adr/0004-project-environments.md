# 0004 — Project environments on the host, without containers (v1)

Status: accepted · 2026-12-14

## Context

Sessions run on the server, so the server must install, build, test and run each project without the laptop. The spec puts per-session containers (devcontainer.json) in v0.2 and runs v1 sessions as the unprivileged `everlit` user.

## Decision

- **One environment per repo**, described by `.everlit/env.yaml` (from the repo, detected from lockfiles, version files and a compose file, or edited on the dashboard, which wins). Stored in `repo_environments`, proven by running `check` in a scratch worktree of the default branch. A session branch's own `.everlit/env.yaml` applies to that session unless the owner edited one on the dashboard.
- **Runtimes** through a `RuntimeProvider`: mise in production (pinned per repo, installed by install.sh); on machines without mise, the tools already on PATH, with version mismatches shown as warnings.
- **Services** through Docker Compose, one project per repo (`everlit-<repo id>`), shared by its sessions. Everlit rewrites the compose file into the data directory: every published port is bound to **127.0.0.1** on a port leased for the repo, `container_name` is dropped, and `EVERLIT_<SERVICE>_PORT` variables (plus aliases such as `EVERLIT_PG_PORT`) name the ports. A detected Postgres service also gets a `DATABASE_URL`.
- **Per session:** `setup` runs in the new worktree with package caches shared per repo (pnpm store, npm, yarn, pip, uv, poetry, Go, Cargo). Each session leases its own block of `ports`, exposed as `EVERLIT_PORT_BASE`, `EVERLIT_PORT_COUNT` and `PORT`.
- **Tool environment** is built from an allowlist of host variables (PATH, HOME, locale, TMPDIR, …), never the host's own environment: `ANTHROPIC_API_KEY`, `EVERLIT_SECRET_KEY` and anything else not on the list never reach project commands. `env` values are interpolated in order (`${EVERLIT_PG_PORT}`, earlier values, secrets).
- **Secrets** are encrypted at rest, write-only through the API, decrypted only into the tool environment, and scrubbed from every event and log by a redactor.
- **Failures are warnings for sessions:** a repo whose environment is not ready can still run sessions. The agent is told, and fixing `.everlit/env.yaml` becomes part of its job.

## Consequences

- No isolation between sessions beyond the unprivileged user and separate worktrees; the host should be used only for Everlit (as the spec says). Containers per session remain the v0.2 path.
- Shared services mean tests that write data should use their own schema or database name.
- Compose files that rely on fixed host ports from other tooling get different ports under Everlit; the variables say which.
