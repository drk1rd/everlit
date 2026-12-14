# Everlit v1 — end-to-end build plan

Derived from the build spec (14 Dec 2026). No timeline: this is the full scope, in the order it has to be built, so it can be done in one continuous run. Each phase says what gets built, where it lives, and how we prove it works. A phase can start once the phases it depends on pass their checks.

Commits: authored by the owner only, never with a Claude co-author trailer (see `CLAUDE.md`).

---

## 0. Decisions to settle before code

These are gaps or tensions in the spec. The plan assumes the **proposed answer** unless you say otherwise.

| #   | Question                                                                                | Proposed answer                                                                                                                                                                                                                                                                                        |
| --- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | Spec says "one milestone per branch/PR, wait for approval"; you want one shot.          | Build all phases in one run on `main` (or one `v1` branch). Keep the phase order and checks; you review and commit at the checkpoints you choose.                                                                                                                                                      |
| D2  | The session state machine diagram didn't come through in the spec text.                 | `queued → starting → running ⇄ waiting(approval \| question \| laptop) → ready_for_review → merged`; plus `failed` and `cancelled` from any state; `retry` from `ready_for_review`/`failed` back to `running`. `waiting` frees its runner slot. Written as an ADR in P2.                               |
| D3  | A laptop step while the laptop sleeps: return "offline" to the agent, or hold the call? | **Hold** the MCP tool call open (the runner marks the session `waiting: laptop` and frees the slot), and complete it when the laptop says `hello`. The agent sees one slow tool call, not a failure it might work around. Cap with a long timeout (e.g. 24h), then return a structured offline result. |
| D4  | Approvals: same hold pattern?                                                           | Yes. `canUseTool` returns a promise that resolves when you decide. After `approval_timeout_minutes` the approval stays pending but the session moves to `waiting`, frees its slot, and resumes when answered.                                                                                          |
| D5  | Event granularity (token deltas would flood SQLite).                                    | Stream deltas live to clients, but persist coalesced events (one `text` event per assistant block). Replay shows the coalesced form.                                                                                                                                                                   |
| D6  | Host restart with sessions mid-run.                                                     | On boot, sessions in `running`/`waiting` are re-opened with `resume: agent_session_id`; pending approvals and parked hands calls are restored from the DB.                                                                                                                                             |
| D7  | Local development without a tailnet.                                                    | `listen: localhost` allowed in config for dev; `tailscale` is the production default.                                                                                                                                                                                                                  |
| D8  | Name / npm package / domain.                                                            | Check `everlit` on npm and GitHub before publishing; `everlit.dev` stays a placeholder until then.                                                                                                                                                                                                     |
| D12 | Agents must be pluggable, not Claude-only (owner request).                              | Adapters declare capabilities and the runner fills the gaps. Agents plug in three ways: built-in, any **ACP** agent through the generic `@everlit/adapter-acp`, or a **plugin module**. A conformance kit checks any adapter. **Done** (ADR 0003).                                                     |
| D9  | Native phone/desktop apps?                                                              | Out of v1 (owner decision, 2026-12-14). The dashboard is a phone-first web app that can be added to the home screen.                                                                                                                                                                                   |

---

## Phase map

```
P0 Skeleton
 └ P1 Store & config
    └ P2 Runner + FakeAdapter ─────────────┐
       ├ P3 Project environment            │
       │  └ P4 Claude adapter              │
       └ P5 Host API, auth, devices ◄──────┘
          ├ P6 CLI & terminal sessions
          ├ P7 Web dashboard
          ├ P8 GitHub
          ├ P9 Hands
          │  └ P10 Mirror & pull
          └ P11 Reports, memory, Telegram
             └ P12 Install & release
```

P6–P11 only depend on P5 (and P9 for P10), so they can be built in any order after it. Until P8 lands, repos are added from a local path or any git URL.

---

## P0 — Skeleton

**Build**

- pnpm workspace, Node 22 (`.nvmrc`, `engines`), `tsconfig.base.json` (strict, `module: NodeNext`), project references.
- Packages, each with `package.json`, `src/index.ts`, `tsup` build, a trivial test:
  - `apps/host`, `apps/web` (Vite + React 19), `apps/cli`, `apps/hands`
  - `packages/core`, `protocol`, `store`, `agent`, `adapter-claude`, `adapter-acp`, `github`, `env`
- Every app starts and prints its version (`everlit --version`, `everlit-host --version`, etc.).
- ESLint (flat config, typescript-eslint) + Prettier; Vitest workspace; Playwright installed but empty.
- `.github/workflows/ci.yml`: install, build, lint, test on Node 22.
- `docs/SPEC.md` (the spec, exported), `docs/adr/0001-record-architecture-decisions.md`, MIT `LICENSE`, `README.md` stub, `CLAUDE.md` (done).

**Done when** `pnpm i && pnpm build && pnpm test && pnpm lint` passes locally and on CI.

---

## P1 — Store and config (`packages/core`, `packages/store`)

**Build**

- `core`: zod schemas for `/etc/everlit/config.yaml`, `everlit.env`, `settings` defaults, `hands.yaml`, repo `policy.yaml`, `.everlit/env.yaml`. A loader that turns zod errors into readable messages (`config.yaml: port must be a number, got "abc"`). Shared error types. ULID + UTC ISO time helpers.
- `core/crypto`: AES-256-GCM `encrypt/decrypt` keyed from `EVERLIT_SECRET_KEY`, versioned ciphertext format so the key can rotate later.
- `store`: Drizzle schema for all 16 tables in the spec (`users`, `auth_credentials`, `devices`, `github_apps`, `github_installations`, `repos`, `sessions`, `events`, `approvals`, `hands_calls`, `reports`, `memory_notes`, `push_subscriptions`, `settings`, `repo_environments`, `repo_secrets`), plus `pairing_codes` and `web_sessions` (needed by P5; not in the spec table). Indexes: `events(session_id, seq)` unique, `sessions(state, queue_position)`.
- better-sqlite3 with WAL, `busy_timeout`, foreign keys on. Migrations via drizzle-kit, applied on host start.
- Repositories (one module per aggregate) with a session state-transition function that rejects illegal moves (D2).
- `events.append(sessionId, type, payload)` assigns `seq` atomically in a transaction; `events.since(sessionId, fromSeq)`.

**Done when** a test creates a repo and a session, walks the session through every state (and is refused an illegal transition), appends events and reads them back from a given seq; a bad config fails with a readable error; encrypt/decrypt round-trips and rejects tampered ciphertext.

---

## P2 — Runner with a fake agent (`packages/agent`, `apps/host/runner`)

**Build**

- `agent`: the `AgentAdapter` / `AgentSession` / `AgentEvent` / `SessionContext` types from the spec (zod-backed where they cross a boundary).
- `FakeAdapter`: replays a script of events with optional delays, pauses on scripted `question`/approval/hands steps, records every `send()` in order, honours `interrupt()` and `setMode()`.
- `Worktrees`: bare clone per repo under `data_dir/repos/<id>.git`; `git worktree add` per session under `data_dir/sessions/<id>`; branch `everlit/<session-name>`; human-readable session names (adjective-noun-NN). Cleanup on cancel/merge.
- `SessionRunner`:
  - start / send / interrupt / setMode / cancel / retry.
  - An event pump: adapter events → persisted events (D5) → in-process pub/sub that P5 will fan out to sockets.
  - `requestPermission` and hands calls implemented as held promises (D3, D4) that move the session to `waiting` and release the slot.
  - Budget and turn caps: track `cost` events; stop the session on exceeding `budget_usd` or `max_turns`.
  - Messages sent mid-turn are queued in order and fed to the adapter's input stream.
- `Scheduler`: slots = `max_parallel_sessions`; picks `queued` sessions by `queue_position` whose `start_after` has passed; "tonight" sets `start_after` to the next `tonight_starts_at` in the configured time zone; daily spend cap blocks new starts for the day.
- Restart recovery (D6) against the fake adapter.
- ADR: session state machine.

**Done when** with the fake adapter: 3 queued sessions run in order under a limit of 2; a parked session frees its slot and resumes on unpark; messages sent mid-turn are delivered in order; a session over budget is stopped; a host restart resumes running sessions; no API key is needed for any test.

---

## P3 — Project environment (`packages/env`)

**Status: built.** Detection, compose port rewriting, runtimes (mise or system), shared caches, per-session ports, secrets and redaction, `EnvironmentManager` (repo check and session prepare, ready to plug into `RunnerHooks.prepare`). Verified: Node repo detected and checked with a secret that never reaches logs or events; two sessions set up in ~65 ms each with separate ports and both dev servers serving at once. **Not yet verified:** the Postgres check (needs Docker running; the test runs automatically when it is) and the mise provider (mise is not installed on the dev Mac). The host `main` wiring lands with P5.

**Build**

- `env.yaml` schema (runtimes, setup, services, env, secrets, check, ports).
- Detection: lockfiles (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `poetry.lock`, `requirements.txt`, `go.mod`, `Cargo.toml`), version files (`.nvmrc`, `.python-version`, `.tool-versions`), `docker-compose.yml` → a proposed `env.yaml` with `source: detected`.
- Runtimes via `mise` (per-repo `mise.toml` generated into the worktree, never committed).
- Services via `docker compose -p everlit-<repo>`; one stack per repo, shared by its sessions.
- `setup` per worktree with shared caches per repo (`PNPM_STORE_DIR`, `PIP_CACHE_DIR`, `GOMODCACHE`, `CARGO_HOME`).
- `check` runner with a captured log (`log_ref` file under `data_dir/logs`).
- Ports: allocate a block of `ports` per session, exposed as `EVERLIT_PORT_BASE` (and `EVERLIT_PG_PORT`-style service ports per repo); release on session end.
- Secrets: stored encrypted in `repo_secrets`, decrypted only into the environment of tool commands; a redaction filter applied to every event and log line as a backstop.
- Environment status flow on import: `pending → ready | failed`.

**Done when** importing a sample Node + Postgres repo with no `env.yaml` detects runtimes and the database and passes `check`; a second worktree's setup takes under 10 s; two sessions run dev servers at once without a port clash; a secret is visible to a test command but appears in no event or log.

---

## P4 — Claude adapter (`packages/adapter-claude`)

**Status: built.** `ClaudeAdapter` on the Agent SDK (streaming input, plan/build via permission modes, interrupt, resume, caps, policy-driven `canUseTool`, ExitPlanMode/AskUserQuestion become questions, in-process hands MCP, repo CLAUDE.md without loading repo settings, key scrubbed from tool commands; ADR 0005). Shared session hooks: Everlit rules and repo memory in the first message, a finish routine (commit, summary, lessons into memory), Fix with agent. Verified offline: the adapter passes the conformance kit against a simulated Claude Code; mapping, hooks, memory and cost-across-resume tests pass. **Not yet verified:** the two real-model e2e tests (adapter, Fix with agent) need `EVERLIT_E2E=1` and an `ANTHROPIC_API_KEY`.

**Build**

- `query()` from `@anthropic-ai/claude-agent-sdk` in streaming input mode: an async-iterable prompt fed by `send()`.
- Options: `cwd`, `resume`, `maxTurns`, `permissionMode` (`plan` / build mode), `mcpServers` (hands bridge from P9; a stub until then), `canUseTool` → repo policy (allow / ask / deny patterns like `Bash(npm test*)`) → `SessionContext.requestPermission`.
- `interrupt()` and `setPermissionMode()` from the returned query.
- Map SDK messages to `AgentEvent`s (system init → `agent_session`, assistant text/tool_use, tool results, result → `cost`/`done`/`error`). Validate the parts we rely on with zod so SDK changes fail loudly.
- First message = prompt + `memory_md` + Everlit rules (work in this worktree, never push, end with a summary and lessons) + environment warning if not ready.
- API key isolation: the key is passed to the SDK process only; the environment of tool commands is built explicitly without `ANTHROPIC_API_KEY`. Test that `env` / `printenv` inside a Bash tool call does not show it.
- "Fix with agent": a session template whose prompt is to make `check` pass and commit `.everlit/env.yaml`.
- Session end routine: commit remaining changes, produce `summary`, extract lessons into `memory_notes` (the push and PR come in P8).

- Registered as the built-in `claude` agent with full capabilities (native modes, interrupt, resume, per-tool permissions, cost, in-process hands MCP, tool-only env). It must pass `runAdapterConformance` under `EVERLIT_E2E=1`.

**Already done for pluggable agents (D12, ADR 0003):** capability-aware runner, `AgentRegistry` and plugin loading from `config.yaml` `agents`, the generic ACP adapter (`packages/adapter-acp`), the hands MCP shim for out-of-process agents, and the conformance kit. Still to do for agents: show the agent picker on New session (P7) and `--agent` in the CLI (P6), list agents with their probe status on Settings and in `everlit doctor` (P7, P12), and an opt-in e2e conformance run against a real ACP agent (for example Gemini CLI) under `EVERLIT_E2E=1`.

**Done when** (opt-in, `EVERLIT_E2E=1`) a session plans then builds a small change in a sample repo, is interrupted and continues, is stopped and resumed from its id, and stays under budget; Fix with agent turns a broken sample environment into a passing check.

---

## P5 — Host API, auth and devices (`apps/host`, `packages/protocol`)

**Status: built.** Protocol schemas (client socket, hands socket, REST bodies); the REST API (auth, devices, agents, settings, repos and environments, secrets, sessions with carry-in, queue, approvals, reports read); the client WebSocket with gap-free replay and immediate revocation; owner setup and sign-in (password + TOTP, passkeys); pairing; `everlit-host` startup (config files or `--dev`), restart recovery, serving the dashboard. Verified: an API test drives a session from creation through an approval to ready for review over HTTP and the socket, with in-order, gap-free replay; unauthenticated requests and sockets are refused; a revoked token fails at once and its open socket closes; the built binary starts and prints readable config errors. **Not yet verified:** passkey sign-in (P7 Playwright with a virtual authenticator). GitHub routes come in P8, the preview proxy in P7, and report sending in P11.

**Build**

- `protocol`: zod schemas for every client WebSocket message, every hands message, and REST request/response bodies; exported types used by host, CLI, web and hands.
- Hono app with `@hono/node-server`; `ws` for `/v1/clients` and `/v1/hands`. Bind to Tailscale address (or localhost in dev, D7).
- Every REST route in the spec's Host API table (GitHub routes stubbed until P8, preview proxy until P7).
- Client socket: `subscribe(session_id, from_seq)` replays from the DB, then switches to live without gaps (subscribe to pub/sub first, buffer, replay, then drain buffer skipping seq ≤ last replayed). `send`, `interrupt`, `set_mode`, `approve`. Watcher counts → `session_update`. 15 s ping/pong.
- Auth:
  - First-run owner sign-up (only when no user exists).
  - Passkeys with `@simplewebauthn/server`; or password (argon2id) + TOTP.
  - Browser: HttpOnly, Secure, SameSite=Strict cookie, 14-day expiry, CSRF-safe by SameSite + origin check.
  - Devices: kinds `laptop`, `browser`. One-time pairing codes (short, expiring) → 32-byte token, stored hashed; revocation takes effect on the next request and closes open sockets for that device.
- Approvals: list, decide (from any client), timeout behaviour (D4), `decided_via` recorded.
- Rate limiting on auth routes; pino request logging with redaction.

**Done when** an API test drives a session from creation to done using only HTTP and the WebSocket (fake adapter); an unauthenticated request is refused; a revoked device token stops working at once, including on an open socket.

---

## P6 — CLI and terminal sessions (`apps/cli`)

**Status: built.** `everlit login`, `everlit` (pick an open session or start one, offering to import the repo), carry-in (branch, unpushed commits as a bundle, uncommitted changes, untracked files), the Ink full-screen session (Esc stops, `/go` `/plan` `/stop` `/tonight` `/cost` `/detach`, approvals with y/n), a plain line mode for pipes and scripts, reconnect with replay from the last seq, and `new`, `ls`, `status`, `logs [-f]`, `stop`, `cancel`, `import`, `doctor`, plus `--agent` to pick any configured agent. Verified in-process against a real host: from a clone with an unpushed commit, an edit and a new file, `everlit` starts a session whose worktree has all three; killing the terminal leaves it running; `everlit` again reattaches with the full history. The built binaries were driven in a pseudo-terminal (typing, Enter, Esc, Ctrl+C). **Still to come:** `login` installing the hands daemon (P9), `open` and `pull` (P10).

**Build**

- commander commands: `login <code>`, (bare) `everlit`, `new "<prompt>" [--tonight] [--budget N]`, `ls`, `status`, `logs <s> -f`, `stop`, `cancel`, `import`, `report`, `doctor` (partial now, completed in P12). `open`/`pull` in P10.
- `~/.everlit/device.json` (host URL + token, mode 600). Tailscale check (`tailscale status --json`) before anything else.
- Project detection from `git remote get-url origin`; offer import if unknown.
- Carry-in: current branch + HEAD; if HEAD isn't on the remote, `git bundle create` for the missing commits; `git diff --binary HEAD` for tracked changes; untracked non-ignored files packed alongside. Uploaded with `POST /v1/sessions`. Host side: fetch, worktree at base, apply bundle and patch, add untracked files, create branch.
- Ink UI drawn from events: header (`shop · <name> · running on host`, mode, cost/budget), conversation and tool calls, approval prompts inline, input line. Esc → interrupt; slash commands `/go`, `/plan`, `/detach`, `/tonight`, `/cost`.
- Reattach: session picker for the repo, replay from seq 0 then live.
- `login` also installs and starts the hands daemon service (the daemon itself comes in P9; until then it's a no-op install).

**Done when** from a clone with an unpushed commit and an edited (and an untracked) file, `everlit` starts a session whose worktree contains all of them; killing the terminal leaves it running; `everlit` again reattaches with the full history.

---

## P7 — Web dashboard (`apps/web`)

**Status: built.** Every page (Home, Sessions, Session, New session, Queue, Repos, Repo, Approvals, Reports, Devices, Settings, plus sign-in and owner setup with a QR code for the authenticator app), live over the client socket with reconnect, a phone tab bar and desktop sidebar, installable (manifest, icons, service worker), web push (VAPID keys made on first start; notifications on approval, question, laptop wait, done, failed), Preview links (the host listens on the same port on its own address and forwards to the dev server on 127.0.0.1, so absolute asset paths work; a dashboard token becomes a cookie for that origin), adding a passkey. Verified with Playwright in full Chromium: owner setup and password sign-in, import, starting a session, approving, a live message, reading the diff, Stop, a Preview link opening the dev server, all 12 pages at 390 px without sideways scrolling, a push message shown by the service worker, adding a passkey and signing in with it (virtual authenticator). Also checked by hand in the browser at desktop and phone width. **Not verified:** a real push service delivering to a real phone (needs a phone on the tailnet).

**Build**

- React 19 + Vite + TanStack Router + TanStack Query + Tailwind; built into `apps/host` static serving.
- A small client for the shared WebSocket protocol with reconnect + replay from last seq; Query cache updated from `session_update` / `approval_request`.
- Every page in the spec: Home, Sessions, Session, New session, Queue (drag to reorder), Repos, Repo (env status, logs, memory editor, policy editor, write-only secrets, rerun check, Fix with agent), Approvals (bulk), Reports, Devices (pair / revoke, reported allowlists), Settings.
- Session page: live conversation and tool calls, plan/build toggle, Stop, retry, cancel, diff viewer from `/v1/sessions/:id/diff`, files changed, pending approvals, cost vs budget, Preview links.
- Preview proxy: `/v1/sessions/:id/preview/:port/*` → `localhost:<port>` only within that session's port block (HTTP + WebSocket upgrade for HMR).
- Phone-first layout; PWA manifest + service worker (installable); web push with VAPID keys generated on first start (approval, question, parked on laptop, done, failed, report ready).
- Sign-in pages: passkey and password + TOTP; first-run owner setup.

**Done when** Playwright covers sign-in, starting a session, sending a message, approving, Stop and reading the diff; at a 390 px viewport every page works without horizontal scroll; a push notification arrives when a session needs approval; a Preview link opens a session's dev server from a phone.

---

## P8 — GitHub (`packages/github`)

**Status: built.** Manifest flow (personal or organization), installation callback, fine-grained token fallback, repo list and owner/name import, installation tokens for git through environment variables only, push of `everlit/` branches only, draft PRs labelled `everlit` (created, then updated on later finishes), polling of PRs and checks (merge or close ends the session and removes the worktree; failing checks notify) and of `everlit` issues (one session each, with a comment), and the dashboard's GitHub settings and importable repo list (ADR 0007). Verified against a fake GitHub that checks the app JWT signatures, with a real git remote: the whole connect flow, import, a finished session pushed with a labelled draft PR, PR update on a later finish, failing-check notice, merge ending the session and removing its worktree, issue to session once, refusal to push other branches, and the token fallback. **Not yet verified:** the spec's done-when on a real GitHub account (Connect to import in under 2 minutes; a real draft PR; merging it) needs you to run it.

**Build**

- Manifest flow: `POST /v1/github/manifest` returns the auto-submitting form (personal or org target) with name `Everlit (<host>)`, redirect/setup URLs, webhook off, permissions (Contents RW, Pull requests RW, Issues RW, Checks R, Metadata R), and a random `state` with a 1-hour expiry.
- Callback: verify state, `POST /app-manifests/{code}/conversions`, store app id / key / secrets encrypted, redirect to the install page; `/github/installed` stores the `installation_id`.
- PAT fallback in Settings (fine-grained, same permissions).
- Installation tokens minted on demand, held in memory, passed to git via `GIT_ASKPASS`/`http.extraHeader` per command; never written to disk or git config.
- Repo list and import (replacing the local-path import, which stays as a dev option).
- Session end: host pushes `everlit/<name>` (refuses default branch or any branch it didn't create), opens a draft PR labelled `everlit` with summary, cost and session link.
- Polling: PRs + checks for active Everlit branches every 60 s; issues labelled `everlit` every 5 min → queued sessions with `Closes #n` in the PR. Merged/closed PR → session ends, worktree and mirror removed.

**Done when** on a real GitHub account, Connect GitHub → imported repo takes under 2 minutes; a finished session produces a pushed branch and a draft PR; merging it ends the session and removes its worktree. _(Needs you: a GitHub account and a browser on the tailnet.)_

---

## P9 — Hands (`apps/hands`, host hands bridge)

**Status: built.** Laptop daemon (`everlit hands run|install|uninstall|status`, installed by `everlit login`) with its own allowlist in `~/.everlit/hands.yaml` (re-read on change), the three tools, a local JSON-lines audit log, reconnect with backoff and heartbeats; host hands hub with parking on no laptop (the session waits on the laptop and frees its slot), resume on hello, a 24 h hold, `hands_calls` audit, online status on Devices and in `everlit doctor`; service install via launchd, a systemd user unit or a logon task (ADR 0008). Verified: a session runs `npm test` on the laptop and succeeds; with the daemon stopped the session parks as Waiting on laptop, frees its slot and finishes when the daemon comes back; a command outside the allowlist is refused and logged on both sides; allowlist escapes (chained commands, `$( )`, `..`, symlinks) are refused. **Not yet verified:** installing the service for real on each OS (the generated launchd, systemd and Windows files are unit-tested; running `everlit hands install` on your Mac is the real check).

**Build**

- Daemon: reads `~/.everlit/device.json` and `~/.everlit/hands.yaml` (only the laptop edits it); keeps `/v1/hands` open with backoff reconnect; sends `hello` with version + allowlist; 15 s heartbeat.
- Tools: `laptop_status`, `laptop_run` (command must match an allowlist entry, cwd inside an allowlisted folder, timeout, no shell interpolation beyond the matched command), `laptop_read_file` (allowlisted folders only, path traversal and symlink escapes rejected).
- Large output stored locally, `output_ref` + tails sent back.
- Local audit log (`~/.everlit/hands.log`, JSON lines); host `hands_calls` table mirrors it.
- Host bridge: `createSdkMcpServer` + `tool()` with zod args; forwards to the device; 3 missed pings → offline; offline handling per D3; resume on `hello`.
- Service install: launchd (macOS), systemd user unit (Linux), Windows service; wired into `everlit login`.

**Done when** a session that runs `npm test` on the laptop succeeds; with the laptop asleep the session shows _Waiting on laptop_ and resumes on wake; a command outside the allowlist is refused and logged on both sides.

---

## P10 — Mirror and pull

**Status: built.** `everlit open` (Mutagen two-way-safe mirror per session, VCS and build folders ignored, editor opened), mirror status and conflicts reported by the hands daemon and shown on the session page, mirrors removed when their sessions end, `everlit pull` via a git bundle from the host (uncommitted agent work as a snapshot commit; refuses over local changes), `everlit doctor` checks Mutagen (ADR 0009). Verified: pull from a fresh clone brings the carried-in commit, the edited and untracked files and new uncommitted agent work, without touching the session's own branch; conflict reports show on the session page once and ended sessions' mirrors are removed (with a stand-in Mutagen). Then verified with real Mutagen 0.18.1: `everlit open` mirrors a live session without `.git`; an agent edit reaches the mirror and a mirror edit reaches the session within 3 s; reopening reuses the mirror; a real conflict reaches the session page through the daemon; cancelling the session removes the sync and its folder. The parser was checked against real `mutagen sync list` JSON. CI installs Mutagen so these run there too. **Not yet verified:** the mirror over Tailscale SSH to a real server (here both sides are on one machine).

**Build**

- Mutagen session per Everlit session: laptop mirror folder (`~/everlit/<repo>/<session>`) ↔ server worktree over Tailscale SSH as the `everlit` user, `two-way-safe`, VCS ignored, limited to the sessions directory.
- `everlit open [session]` creates/resumes the sync and opens `$EDITOR` / `code`.
- Conflicts surfaced from `mutagen sync list` into session events and the Session page.
- `everlit pull [session]`: fetch the session branch into your own clone and check it out (your clone is never touched otherwise).
- Mirror torn down on merge/cancel.

**Done when** an agent edit appears in the laptop mirror within 3 s; an edit in the mirror reaches the session; `everlit pull` checks out the branch with every change.

---

## P11 — Reports, memory and Telegram

**Status: built.** Morning report at the configured time and time zone (finished and PRs ready, needs your call, waited on the laptop, failed, running, queued, cost), stored, pushed and sent to Telegram, with Send now on the dashboard, `everlit report` and `/report`; project memory from each session's Lessons (built in P4); the Telegram bot with one-chat linking, alerts, Approve and Deny buttons, reply-to-steer, and `/new` `/status` `/sessions` `/cancel` `/report` (ADR 0010). Verified: the report fires at 07:30 London time (summer time) and lists the sessions with their costs and PR links, then plans the next day; a lesson from one session appears in the next session's first message (P4 test); against a fake Telegram Bot API, linking works once and other chats are ignored, an approval answered in Telegram unblocks the session, replying to a question resumes its session, and the commands work. Also hardened host shutdown (two after-close store accesses found by these tests). **Not yet verified:** a real Telegram bot (needs a token from @BotFather).

**Build**

- Morning report at `report.send_at` in `report.timezone`: finished, PRs ready, needs your call, waited on laptop, failed, cost. Stored in `reports`, shown on Home and `/reports`, pushed and sent to Telegram. "Send now" from all surfaces.
- Memory: lessons from each session end → `memory_notes` → rendered into `repos.memory_md` (and `.everlit/memory.md` on the session branch), included in the next session's first message.
- Telegram (grammY, long polling, optional): link flow from Settings (one-time code to the bot), alerts, inline Approve / Deny buttons that call the same approval path, commands `/new`, `/status`, `/sessions`, `/cancel`, `/report`. Only the linked chat id is obeyed.

**Done when** at the configured time the report lists the night's sessions with costs; a lesson from one session appears in the next session's first message; an approval answered in Telegram unblocks the session.

---

## P12 — Install and release

**Status: built.** One npm package, `everlit` (the CLI, `everlit-host`, the hands MCP shim and the dashboard in one bundle; ~300 KB; the name is free on npm); `everlit server install` (the `everlit` user, `/etc/everlit/config.yaml` kept on re-install, `everlit.env` at 600 with a generated secret key kept on re-install, a hardened systemd unit, Tailscale Serve on HTTPS 443; `--dry-run`, `--no-service`); `everlit doctor --server`; `scripts/install.sh` for Ubuntu 24.04 (Node 22, git, Docker, mise for the everlit user, Tailscale with SSH; idempotent); README and CHANGELOG. Verified: the real tarball installed by `install.sh` in a fresh Ubuntu 24.04 container; the host started as the everlit user, served the dashboard and asked for owner setup; doctor reported correctly. Found and fixed: empty values in everlit.env would have stopped the host from starting. **Not yet verified:** the spec's done-when (a stranger, a fresh server, under 15 minutes to a draft PR) needs a real server with systemd and Tailscale and a real GitHub account; the demo clip; `everlit.dev` is still a placeholder domain for `install.sh`; publishing to npm and tagging v0.1.0 are yours to do.

**Hardening pass after P12.** Queue editing (prompt, budget, turns, mode, start time) in the API and on the Queue page, as the spec's Queue page lists; Home, Devices and `everlit status` show whether a laptop's daemon is connected now, from the host, instead of guessing from "last seen"; the laptop login service now carries the installing shell's PATH (a bare launchd/systemd PATH would not find `npm`); `server install` survives a missing `tailscale` binary. Verified: the real launchd service on macOS, installed by the real `everlit login`, ran `npm test` for a session and came back after the daemon was killed (`EVERLIT_SERVICE_E2E=1`); and `pnpm e2e:server` installs the packed package with `install.sh` on a real systemd Ubuntu 24.04, then drives owner setup, import, pairing, a session started by `everlit new` from a laptop clone with an uncommitted file, two approvals, `npm test` on the laptop through the daemon, the diff, the summary, a lesson in memory, `everlit pull`, the morning report and a service restart with the laptop reconnecting by itself. The agent there is a self-contained plugin module loaded from config.yaml, which also proves the plugin path on an installed host. CI runs it as the `server` job.

**Final pass.** `everlit login CODE@host` (the pairing code carries the host, as the spec's one-line login shows); Settings reports whether the Anthropic key is set, from the Claude adapter; ADR 0011; shellcheck (`pnpm lint:sh`, in CI). Found by screenshotting every screen against a seeded host and fixed, each with a test: sessions holding their slot while blocked on an approval or a question showed as Running (now "Needs approval" / "Needs your reply" everywhere, and in the report); approvals were stored before the text and tool call that led to them; setup in a repo with no lockfile wrote one into the agent's branch; Home and the report counted a session with a pending approval twice; report lines were cut mid-word; agent markdown showed raw; tool results were hidden; `everlit status` counted blocked sessions as running; browsers were named by their raw User-Agent. `pnpm screenshots` regenerates docs/screenshots/.

**Build**

- `scripts/install.sh` for Ubuntu 24.04: Node 22, git, Docker, mise, Mutagen, Tailscale (`tailscale up`, SSH on, Serve for HTTPS), creates the `everlit` user, `/etc/everlit/config.yaml`, `everlit.env` (mode 600, generated `EVERLIT_SECRET_KEY`, prompts for `ANTHROPIC_API_KEY`), installs the systemd unit, prints the dashboard URL. Idempotent on re-run.
- `everlit server install` (what install.sh calls) and `everlit doctor` (Tailscale, host reachability, daemon running, Mutagen, keys present, versions).
- README: what it is, the 10-minute setup, a demo clip, security model summary.
- Tag `v0.1.0` and publish packages (owner does the tag and publish).

**Done when** on a fresh server a stranger following only the README goes from nothing to a session started from their laptop and a draft PR in under 15 minutes. _(Needs you: a fresh Ubuntu server and a second person or a clean laptop.)_

---

## Cross-cutting, every phase

- **Security checks** from the spec's threat table get a test where they can: no public bind, cookie flags, token hashing and revocation, hands allowlist enforced on the laptop, agent denied `git push`/`curl`/`rm -rf`, budget caps, secrets never in events or logs, API key absent from tool environments.
- **Redaction**: one pino redaction config + one event redaction filter, shared from `core`.
- **ADRs** to write along the way: architecture (P0), state machine and hold-don't-fail parking (P2, written), pluggable agents (written), coalesced events (P2), env per repo without containers (P3, written), API key isolation (P4, written), auth model (P5, written), per-install GitHub App (P8, written), hands allowlist ownership (P9, written), Mutagen mirror (P10, written).
- **Dependencies**: each new one gets a one-line reason in the PR/commit description.

## What needs you (can't be verified by Claude alone)

- An Anthropic API key for `EVERLIT_E2E=1` runs (P4 onward).
- A GitHub account to register the App (P8).
- A phone on the tailnet for push and Preview checks (P7).
- A Linux server with Tailscale for mirror and install checks (P10, P12).
- Every commit, push, tag and publish.

---

## v0.2 (2026-12-14)

**Status: built.** Session containers from devcontainer.json (ADR 0012), the public dashboard through Tailscale Funnel (ADR 0013), agent presets for Codex, Gemini CLI, OpenCode and Copilot CLI with keys from everlit.env (ADR 0014), the Windows laptop daemon as a task definition with no time limit and restart on failure, tested on Windows in CI, a recorded demo (`pnpm demo`), and CI hygiene (current Actions, Dependabot, CodeQL). Verified here: container tests against real Docker (same-path mounts, uid, environment, Alpine refusal, setup inside from a devcontainer.json, removal), the public surface over real HTTP and WebSockets, presets and key export, the Windows task definition. Verified in CI only: the real Claude Code binary inside a container (Linux), and the Windows logon task.
