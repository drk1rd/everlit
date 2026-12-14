# 0001 — Architecture: agent on an owned host, every device a window

Status: accepted · 2026-12-14

## Context

Coding agents started on a laptop die when the laptop sleeps. Remote-control tools mirror a session that still lives on the laptop; vendor clouds run on someone else's machines.

## Decision

- The agent never runs on the laptop. It runs on the Everlit host, a single Node 22 service on a server the owner controls.
- The host stores sessions as an append-only stream of structured events (from the Agent SDK), not terminal output. The CLI, the web dashboard, the phone and desktop apps and Telegram all render the same events.
- One TypeScript pnpm monorepo: `apps/host`, `apps/web`, `apps/cli`, `apps/hands` (later `apps/mobile`, `apps/desktop`) and shared `packages/*`.
- One SQLite file (WAL) is the only database. All network access to the host is over Tailscale.
- Workspace packages expose their TypeScript source through a `source` export condition, used by `tsc`, Vitest, Vite and tsup; apps bundle workspace packages so only npm dependencies stay external.

## Consequences

- A single always-on server is the unit of deployment; no cluster, no hosted service.
- Any client can reconnect and replay from a sequence number; there is no terminal state to recover.
- TypeScript is pinned below 6.1 while typescript-eslint does not support TypeScript 7.
