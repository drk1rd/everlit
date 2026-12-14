# Everlit: build spec

14 Dec 2026 · Suryansh Prajapati

Everlit runs your coding agents on a server you own, so a session you start at your laptop keeps going after you close the lid. You can pick it up from the web dashboard, your phone or the laptop again, and the agent can still use your laptop's tools whenever it is awake. This document is the single source of truth for building v1 with Claude Code.

## Overview

**The promise.** Start, plan and steer work at your laptop exactly as you do today. Close the lid and nothing stops. Open the dashboard on any device and you see the same live session. Come back to the laptop and the files are already there.

**How it does that.** The agent never runs on your laptop. It runs on the Everlit host, a small always-on service on your server. Your laptop, browser, phone and Telegram are all windows into that host. A small daemon on the laptop keeps a folder in sync and, when you allow it, lets the agent use tools that only exist on your laptop.

**Where it stands.** Remote-control apps (Claude Code Remote Control, Happy) mirror a session that still dies when the laptop sleeps. Overnight loops (gnhf, Nightly, several Nightshift projects) run unattended but have no live interactive session, no dashboard and no reach into your machine. Vendor clouds run on someone else's machines and only see a GitHub repo. Everlit's difference is the combination: interactive and unattended work in one place, a host you own, local hands, a synced workspace, a full web dashboard with GitHub, and memory that builds up per project.

## Goals for v1

- Typing `everlit` in a project folder opens a live agent session in the terminal that runs on the host, with plan mode first.
- Closing the laptop does not interrupt the session; it continues on the host.
- The web dashboard shows every session live, lets you chat with it, approve actions, read diffs and open PRs, from desktop or phone.
- GitHub connects from the dashboard in one flow; repos are imported from a list, and every session ends as a branch and a draft PR.
- A queue of sessions runs unattended overnight, and a morning report arrives on the dashboard and Telegram.
- The agent can call allowlisted tools on the laptop when it is awake; those steps park, without failing, when it is asleep.
- One command installs the host on an Ubuntu server; one command pairs a laptop.

## Not in v1

- ~~Agents other than Claude Code (the adapter interface ships in v1; Codex comes next).~~ *Changed 2026-12-14 at the owner's request: the adapter layer is pluggable in v1. Claude is the built-in reference adapter; any agent that speaks the Agent Client Protocol (Codex, Gemini CLI, OpenCode, …) and custom plugin modules can be configured. Each declares capabilities and the runner covers the gaps. See ADR 0003.*
- Native phone apps (the dashboard is a mobile-friendly web app that can be added to the home screen).
- Automatic server provisioning, teams and multiple users, a hosted version.
- GitLab and Bitbucket.
- Watch links and tournament mode.

## The experience, end to end

One person, one project (`shop`), one ordinary day. Everything below is what v1 must make true.

### 1. One-time setup (about 10 minutes)

1. On a fresh Ubuntu server: `curl -fsSL https://everlit.dev/install.sh | sh`. It installs Node, git, Tailscale and Everlit, joins your Tailscale network and starts the host. It prints one link: `https://everlit.<your-tailnet>.ts.net`.
2. Open that link on the laptop. Create the owner account (a passkey, or a password plus a one-time code).
3. Click **Connect GitHub**. GitHub opens, you name the app and pick which repos it may see, and you land back on the dashboard. Your repos are listed; click **Import** on `shop`. The host clones it, installs what the project needs and runs its tests once to prove the environment works.
4. The dashboard shows **Pair a device** with a one-time code. On the laptop: `npm i -g everlit && everlit login <code>`. This installs the CLI and the small hands daemon, which starts with the laptop from then on.
5. Optional: on the phone, install Tailscale, open the same link and add it to the home screen. Link Telegram from Settings for alerts when you are not on Tailscale.

### 2. At the laptop: start and plan

1. `cd ~/code/shop` and type `everlit`. Within 2 seconds a terminal session opens. The header reads `shop · new session · running on host`.
2. Everlit carries in where you are: your current branch and any uncommitted changes, including commits you have not pushed. The agent starts from exactly your state, on a new branch `everlit/<session-name>`.
3. The session opens in plan mode: the agent reads the code and talks the plan through with you, but changes nothing. When you agree, type `/go` and it switches to building.
4. `everlit open` opens a live mirror of the session's files in your editor. You watch files change as the agent works. You can also edit there; your edits sync back to the session.
5. When the agent needs something only your laptop has (the local database, a simulator, a test that needs your hardware), it calls a hands tool. If that tool is on your allowlist it just runs; if not, the call is refused and logged.

### 3. Walking away

1. Close the lid. The terminal connection drops; the host marks the session "no one watching" and keeps working. Nothing is moved and nothing restarts.
2. If the agent needs an approval or asks you a question, you get a push notification from the dashboard (and Telegram, if linked).
3. If it needs a laptop-only tool while the laptop sleeps, that one step parks and the session shows **Waiting on laptop**. It resumes by itself when the laptop wakes.

### 4. On the phone

1. Open the dashboard. The session page shows the live conversation, the step the agent is on, the diff so far and any pending approvals.
2. Type a message to steer it, tap **Approve**, or tap **Stop** to interrupt the current step without ending the session.
3. Tap **New session** to queue more work: pick the repo, the starting branch, the prompt, a budget, and **Start now** or **Tonight**.

### 5. Overnight

1. At the configured hour the host starts the queued sessions, one or more at a time, each on its own branch and worktree.
2. Each session ends by committing, pushing its branch and opening a draft PR, writing a summary, and adding lessons to the project memory.

### 6. The next morning

1. The morning report is on the dashboard home and in Telegram: what finished, which PRs are ready, what needs your call, what waited on the laptop, what failed, and what it cost.
2. Review a diff on the dashboard and mark the PR ready, or reply in the session to continue it.

### 7. Back at the laptop

1. `everlit` in the `shop` folder lists the sessions for this repo. Pick one and you are back in it with the full history, as if you never left.
2. `everlit pull` checks out the session's branch in your own clone, with every change the agent made.
3. When the PR is merged, the host cleans up the session's worktree and mirror.

## How your laptop connects

The laptop never runs the agent. It keeps up to three connections to the host, all over Tailscale, so nothing is exposed to the internet and each can drop without harming the session.

| Connection | Open when | Carries | Built with |
|---|---|---|---|
| Client | A terminal session or everlit command is open | Session events down, your messages, approvals and interrupts up | WebSocket `/v1/clients` |
| Hands | Always, while the laptop is awake | Tool calls from the agent, results back, heartbeats | WebSocket `/v1/hands`, from the hands daemon |
| Mirror | While a session mirror is open | File changes in both directions | Mutagen over Tailscale SSH |

### What happens when you type `everlit`

1. The CLI reads `~/.everlit/device.json` (host URL and device token) and checks that Tailscale is up. If it is not, it says so and stops.
2. It finds the project from `git remote get-url origin`. If that repo is not imported yet, it offers to import it.
3. With no session for this repo it starts a new one; otherwise it lists open sessions and lets you pick, or start new.
4. Carry-in for a new session: it records your branch and HEAD. If HEAD is not on GitHub it packs the missing commits into a git bundle. It packs uncommitted changes with `git diff --binary HEAD` plus untracked files that are not ignored. All of it goes up with `POST /v1/sessions`.
5. The host fetches the repo, creates a git worktree at that commit, applies the bundle and the patch, creates `everlit/<session-name>`, and starts the agent in plan mode.
6. The CLI opens the client WebSocket, subscribes to the session and draws it in the terminal. Your keystrokes go up as messages; Esc sends an interrupt.
7. Reattaching to an existing session asks for events from a given sequence number, so the full history replays first and then the stream continues live.
8. Closing the terminal or the lid only closes the client WebSocket. The host notes that nobody is watching and carries on.

### What actually streams: events, not a terminal

The server runs no terminal for the agent, and the CLI does not copy screen output. The agent runs through the Agent SDK, which produces structured events: text, tool calls, tool results, questions, approval requests, cost. The host stores each event with a sequence number and sends the same events to every client that is watching.

- The CLI draws them as a terminal interface, so it feels like Claude Code in your terminal.
- The dashboard draws them as a web page, with diffs, buttons and a layout that fits a phone.
- Telegram turns a few of them (questions, approvals, done, failed) into messages.

What you type goes the other way as a `send` message, never as keystrokes. Because the stream is data rather than screen output, any device shows the session properly, a client that reconnects replays what it missed, and an approval can be answered from wherever you are.

## Architecture

The session runner is the heart of the host: it owns every live session, feeds it messages from any client, and decides what runs when. Every arrow into the host travels over Tailscale except the two outbound ones to Anthropic and GitHub. Telegram (optional) is another outbound connection from the host.

### Components

| Component | Runs on | Does | Built with |
|---|---|---|---|
| Host (`everlit-host`) | Server, systemd service | API, WebSockets, session runner, scheduler, approvals, notifications, reports; serves the dashboard | Node 22, TypeScript, Hono, SQLite via better-sqlite3 + Drizzle |
| Session runner | Inside the host | Owns every live agent session: start, stream, park, resume, interrupt, stop; enforces budgets | Node, AgentAdapter interface |
| Claude adapter | Inside the host | Runs a session with the Agent SDK in streaming input mode; maps SDK messages to Everlit events; routes permission requests to approvals; switches plan mode | `@anthropic-ai/claude-agent-sdk` |
| Hands bridge | Inside the host | Exposes laptop tools to the agent as an in-process MCP server and forwards calls to the hands daemon | Agent SDK `createSdkMcpServer` + `tool()`, zod |
| GitHub service | Inside the host | GitHub App credentials, repo list, clone and fetch, push, draft PRs, PR status polling | Octokit (`@octokit/app`, `@octokit/rest`) |
| Web dashboard | Browser, served by the host | Everything a person does without a terminal, on desktop and phone | React 19, Vite, TanStack Router + Query, Tailwind CSS |
| CLI (`everlit`) | Laptop and server | Login and pairing, the terminal session UI, open, pull, status, server install and doctor | Node 22, TypeScript, Ink, commander |
| Hands daemon | Laptop, user service (launchd, systemd user unit or Windows service) | Keeps the hands WebSocket open; runs allowlisted tools; local audit log | Node 22, TypeScript, ws |
| Mirror | Laptop and server | Live two-way copy of a session's working tree; `.git` stays on the server | Mutagen, two-way-safe mode, VCS ignored |
| Telegram bot | Inside the host (optional) | Alerts, approval buttons, morning report, quick commands | grammY |
| Network | Every device | Private network; HTTPS for the dashboard on the tailnet name | Tailscale, Tailscale Serve, Tailscale SSH |
| Environment manager | Inside the host | Detects and prepares each repo's environment; runs setup per worktree; starts services; injects env and secrets; assigns ports; proxies Preview links | mise, Docker Compose, Node |

## Web dashboard

The dashboard is the home of Everlit. Anything you can do in the CLI you can do here, so a phone is a full control surface. It is a single-page app served by the host, live over the client WebSocket, installable to the home screen, and laid out for a phone first.

| Page | Route | Shows | You can |
|---|---|---|---|
| Home | `/` | Latest morning report, sessions needing you, running sessions, laptop online or offline, spend today | Open anything that needs you in one tap |
| Sessions | `/sessions` | Every session with repo, branch, state, cost, last activity; filters by repo and state | Start a new session, open one |
| Session | `/sessions/:id` | Live conversation and tool calls, current step, plan, diff so far, files changed, pending approvals, cost against budget, Preview links for the session's dev servers | Send a message, approve or deny, Stop (interrupt), switch plan or build mode, retry, cancel, open the PR |
| New session | `/sessions/new` | Repo, starting branch, prompt, budget, max turns, start now or tonight | Create it |
| Queue | `/queue` | Sessions waiting to start, in order | Reorder, edit, remove, run now |
| Repos | `/repos` | Imported repos and repos the GitHub App can see but are not imported | Import, remove, edit the repo's policy and memory |
| Repo | `/repos/:id` | Default branch, sessions, open Everlit PRs, environment status, `.everlit/memory.md`, policy | Edit memory, policy, environment and secrets; rerun the environment check; start a session |
| Approvals | `/approvals` | Every pending approval across sessions | Approve or deny in bulk |
| Reports | `/reports` | Past morning reports | Send one now |
| Devices | `/devices` | Paired laptops and browsers, online status, last seen, hands allowlist as reported by each laptop | Pair a new device, revoke one |
| Settings | `/settings` | GitHub connection, Anthropic key status, budgets and limits, report time and time zone, notifications, Telegram link | Change them |

**Notifications.** The dashboard asks for permission to send web push notifications. A push goes out when a session needs an approval, asks a question, parks on the laptop, finishes or fails, and when the morning report is ready.

## GitHub integration

Each Everlit install registers its own private GitHub App, owned by you, through GitHub's App Manifest flow. There is no shared Everlit app and no Everlit-run server in between, so your code and tokens only ever pass between GitHub and your host.

### Connect GitHub (one click, then one confirm)

1. **Connect GitHub** on the dashboard submits a form to `https://github.com/settings/apps/new` (or `/organizations/<org>/settings/apps/new` for an org) with a JSON manifest and a random `state`.
2. The manifest sets the name (`Everlit (<host name>)`), the homepage, `redirect_url = <dashboard>/github/manifest-callback`, `setup_url = <dashboard>/github/installed`, the webhook switched off, and these repository permissions: Contents read and write, Pull requests read and write, Issues read and write, Checks read, Metadata read.
3. You confirm the name on GitHub. GitHub sends the browser back to the dashboard with a temporary code and the same state. The redirect works because the browser itself is on the tailnet; GitHub never has to reach the host.
4. The host exchanges the code with `POST /app-manifests/{code}/conversions` for the app id, private key, client secret and webhook secret, and stores them encrypted. The whole flow must finish within one hour of starting.
5. The dashboard sends you to the app's install page to choose repos. GitHub returns to `setup_url` with the `installation_id`.

**Fallback.** For people who cannot create apps (some company orgs), Settings accepts a fine-grained personal access token with the same permissions.

### Using it

- **Repo list and import.** The dashboard lists every repo the installation can see. Import clones it on the host with a short-lived installation token.
- **Git over HTTPS.** Fetch and push use installation tokens (valid for an hour), minted on demand and never written to disk or into the repo's git config.
- **Branches.** Each session works on `everlit/<session-name>`. The host never pushes to the default branch or to a branch it did not create.
- **Draft PRs.** When a session finishes, the host pushes the branch and opens a draft PR. The PR is labelled `everlit` and its body holds the summary, the cost and a link to the session.
- **Status without webhooks.** The host's address is private, so v1 polls instead: PRs and checks for active Everlit branches every 60 seconds, issues every 5 minutes. A merged or closed PR ends its session and frees the worktree.
- **Issues to sessions.** An issue labelled `everlit` in an imported repo becomes a queued session, with the issue as its prompt. The PR links back with `Closes #<n>`.

## Project environment

Sessions run on the server, so the server must be able to install, build, test and run each project without the laptop. Every imported repo gets an environment: prepared once on import, checked by running the project's own tests, and reused by every session. The laptop's hands are for the exceptions, not for everyday builds.

The environment is described in `.everlit/env.yaml`, committed in the repo or edited on the Repo page:

```yaml
runtimes:                 # installed with mise, pinned per repo
  node: "22"
  pnpm: "9"
setup: pnpm install --frozen-lockfile   # runs in every new worktree
services: .everlit/services.yml         # Docker Compose file, optional
env:
  DATABASE_URL: postgres://postgres:postgres@localhost:${EVERLIT_PG_PORT}/shop_test
secrets: [STRIPE_TEST_KEY]              # values entered on the dashboard, stored encrypted
check: pnpm test --run                  # must pass for the environment to count as ready
ports: 3                                # ports each session may claim for dev servers
```

### How a repo gets its environment

1. On import the host uses `.everlit/env.yaml` if the repo has one. If not, it detects one from lockfiles (`pnpm-lock.yaml`, `package-lock.json`, `poetry.lock`, `requirements.txt`, `go.mod`, `Cargo.toml`), version files (`.nvmrc`, `.python-version`, `.tool-versions`) and a `docker-compose.yml`, and shows the result on the Repo page to confirm.
2. The host installs the runtimes with mise, starts the services with Docker Compose, runs `setup` in a scratch worktree, then runs `check`.
3. The Repo page shows **Environment ready**, or **Environment failed** with the full log.
4. On failure, **Fix with agent** starts a session whose only job is to make `check` pass and commit a working `.everlit/env.yaml` on a branch for you to review.
5. A repo whose environment is not ready can still run sessions, but each one starts with a warning, in the agent's first message and on the session page.

### For each session

- Every new worktree runs `setup`. Package caches (pnpm store, pip cache, Go module cache) are shared per repo, so this takes seconds after the first time.
- Services such as a database run once per repo and are shared by its sessions.
- Each session gets its own block of ports through `EVERLIT_PORT_BASE`, so two sessions can run dev servers at the same time.
- `env` values and secrets are set only in the environment of the agent's tool commands for that repo. They never appear in prompts, events, logs or the dashboard after they are saved.
- A dev server the agent starts can be opened from the dashboard: the session page shows Preview links for the session's ports, proxied by the host over Tailscale, so you can try the app from your phone.

### Not in v1

Running each session in its own container built from `devcontainer.json` is planned for v0.2. It adds isolation and exact reproducibility. In v1 sessions run as the unprivileged `everlit` user on the host, which should be a server used only for Everlit.

> **Update 2026-12-14 (v0.2):** built. A repo with a `devcontainer.json`, or an `env.yaml` `container:` image, runs each session in its own container: the agent, its tool commands and setup run inside it; the worktree, the repo's git data and the caches are mounted at the same paths. See [ADR 0012](adr/0012-session-containers.md).

## Sessions and the queue

A session is one agent conversation on one branch. It is the same thing whether you started it in the terminal, on the dashboard, from Telegram or from a GitHub issue, and whether or not anyone is watching.

A waiting session frees its slot, so the next queued session can start, and goes back to Running as soon as the approval, your answer or the laptop arrives. A session with no client attached that asks a question waits up to the approval timeout, then parks until you reply. `retry` moves a session from Ready for review or Failed back to Running in the same conversation, and any state can be cancelled.

**The queue.** Sessions marked "tonight" wait until `tonight_starts_at`; others start as soon as a slot is free. The queue runs in `queue_position` order, and the dashboard can reorder it. At most `max_parallel_sessions` run at once, and a daily spend cap stops new starts for the day.

## Data model

One SQLite file on the server (`/var/lib/everlit/everlit.db`, WAL mode), managed with Drizzle migrations. Times are UTC ISO strings; ids are ULIDs. Secrets in the database are encrypted with a key from the server's env file.

| Table | Key fields | Notes |
|---|---|---|
| users | id, name, created_at | One owner in v1; the table allows more later |
| auth_credentials | id, user_id, kind, public_key or password_hash, created_at | Passkeys (WebAuthn) or a password plus TOTP |
| devices | id, user_id, name, kind, token_hash, last_seen_at, revoked_at | Laptops and browsers; kind: laptop, browser |
| github_apps | id, app_id, slug, owner_login, private_key_enc, client_secret_enc, webhook_secret_enc | Created by the manifest flow |
| github_installations | id, app_id, installation_id, account_login | One per account or org the app is installed on |
| repos | id, installation_id, full_name, default_branch, clone_path, imported_at, policy_yaml, memory_md | Imported repos |
| sessions | id, repo_id, name, origin, state, mode, prompt, base_sha, branch, worktree_path, agent, agent_session_id, budget_usd, max_turns, cost_usd, queue_position, start_after, pr_number, watchers, created_at, started_at, ended_at, summary | origin: cli, dashboard, telegram, issue; mode: plan or build |
| events | id, session_id, seq, type, payload_json, created_at | Append-only; clients replay from any seq |
| approvals | id, session_id, tool_name, input_json, status, requested_at, decided_at, decided_via | status: pending, approved, denied, expired |
| hands_calls | id, session_id, device_id, tool, args_json, status, exit_code, output_ref, started_at, finished_at | Audit log of every call into a laptop |
| reports | id, period_start, period_end, body_md, sent_at | Morning reports |
| memory_notes | id, repo_id, session_id, text, created_at | Lessons written at session end; rendered into memory_md |
| push_subscriptions | id, device_id, endpoint, keys_json | Web push |
| settings | key, value_json | Report time, time zone, limits, Telegram chat id |
| repo_environments | id, repo_id, env_yaml, source, status, last_check_at, log_ref | source: repo file, detected or dashboard; status: pending, ready, failed |
| repo_secrets | id, repo_id, name, value_enc, updated_at | Never returned by the API after saving; only names are listed |

## Interfaces

### Agent adapter

The runner talks to every agent through one interface, and a session is always a long-lived conversation, whether someone is watching or not. The Claude adapter uses the Agent SDK's `query()` in streaming input mode: the prompt is an async iterable that the runner keeps feeding with your messages. It passes `cwd` (the worktree), `resume` (the stored agent session id), `canUseTool` (routed to approvals), `mcpServers` (the hands bridge), `maxTurns` and the budget. It uses the returned query's `interrupt()` for Stop and `setPermissionMode()` to move between plan and build.

```ts
export interface AgentAdapter {
  id: string;                                   // "claude" in v1; "codex" next
  start(input: StartInput, ctx: SessionContext): AgentSession;
}

export interface AgentSession {
  events: AsyncIterable<AgentEvent>;            // ends when the session ends
  send(text: string): Promise<void>;            // a user message, queued if busy
  interrupt(): Promise<void>;                   // stop the current step, keep the session
  setMode(mode: 'plan' | 'build'): Promise<void>;
  close(): Promise<void>;
}

export interface StartInput {
  sessionId: string;
  cwd: string;
  firstMessage: string;                         // prompt + repo memory + Everlit rules
  resumeAgentSessionId?: string;
  mode: 'plan' | 'build';
  maxTurns: number;
  budgetUsd: number;
}

export interface SessionContext {
  requestPermission(req: ToolRequest): Promise<'allow' | 'deny' | 'park'>;
  hands: HandsToolset;                          // exposed to the agent as MCP tools
}

export type AgentEvent =
  | { type: 'agent_session'; id: string }
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; id: string; ok: boolean; summary: string }
  | { type: 'question'; text: string }           // the agent is waiting for you
  | { type: 'turn_end' }
  | { type: 'cost'; usd: number }
  | { type: 'parked'; reason: 'approval' | 'laptop_offline' }
  | { type: 'done'; result: string }
  | { type: 'error'; message: string };
```

### Client protocol

The CLI and the dashboard share one WebSocket protocol at `/v1/clients`, authenticated with a device token (CLI) or a session cookie (browser). Messages are JSON, validated with zod on both sides.

| Direction | Message | Fields |
|---|---|---|
| Client to host | subscribe | session_id, from_seq |
| Client to host | unsubscribe | session_id |
| Client to host | send | session_id, text |
| Client to host | interrupt | session_id |
| Client to host | set_mode | session_id, mode |
| Client to host | approve | approval_id, decision |
| Host to client | event | session_id, seq, type, payload |
| Host to client | session_update | session (state, cost, watchers) |
| Host to client | approval_request | approval |
| Both | ping / pong | every 15 seconds |

### Hands protocol

The hands daemon keeps a WebSocket open at `/v1/hands`, authenticated with its device token.

| Direction | Message | Fields |
|---|---|---|
| Laptop to host | hello | device_id, version, tools (the allowlist it will honour) |
| Host to laptop | call | call_id, session_id, tool, args |
| Laptop to host | result | call_id, ok, exit_code, stdout_tail, stderr_tail, output_ref |
| Laptop to host | refused | call_id, reason |
| Both | ping / pong | every 15 seconds; 3 missed mark the laptop offline |

v1 hands tools: `laptop_status`, `laptop_run` (an allowlisted command in an allowlisted folder, with a timeout) and `laptop_read_file` (allowlisted folders only). When the laptop is offline the bridge answers with a structured "laptop offline" result, and the runner parks the session until the laptop says hello again. *(Plan decision D3 refines this: the call is held open while the session waits, and the offline result is returned only after a long timeout.)*

### Host API

REST under `/v1`, JSON, the same auth as the client WebSocket. The dashboard uses only this API and the WebSocket, so anything it does can be scripted.

| Method | Path | Does |
|---|---|---|
| POST | `/v1/auth/login`, `/v1/auth/logout` | Browser sign-in |
| POST | `/v1/devices/pair` | Exchange a one-time code for a device token |
| GET | `/v1/devices` | List devices |
| DELETE | `/v1/devices/:id` | Revoke a device |
| POST | `/v1/github/manifest` | Start the manifest flow (returns the form to submit) |
| GET | `/v1/github/manifest-callback`, `/v1/github/installed` | GitHub redirects |
| GET | `/v1/github/repos` | Repos the app can see |
| POST | `/v1/repos` | Import a repo |
| GET, PATCH, DELETE | `/v1/repos/:id` | Read, edit policy and memory, remove |
| POST | `/v1/sessions` | Create a session (prompt or carry-in, start now or queued) |
| GET | `/v1/sessions` | List sessions with filters |
| GET | `/v1/sessions/:id` | Session detail |
| GET | `/v1/sessions/:id/events?from_seq=` | Event history |
| GET | `/v1/sessions/:id/diff` | Diff against the base commit |
| POST | `/v1/sessions/:id/cancel`, `/v1/sessions/:id/retry` | Cancel, or resume with a message |
| PATCH | `/v1/queue` | Reorder the queue |
| GET | `/v1/approvals` | Pending approvals |
| GET | `/v1/reports`, `/v1/reports/latest` | Reports |
| POST | `/v1/reports/send` | Send a report now |
| GET, PATCH | `/v1/settings` | Settings |
| GET, PUT | `/v1/repos/:id/env` | Read or change a repo's environment |
| POST | `/v1/repos/:id/env/check` | Prepare the environment and run its check |
| PUT, DELETE | `/v1/repos/:id/secrets/:name` | Set or remove a secret (values are write-only) |
| GET | `/v1/sessions/:id/preview/:port/*` | Proxy to a dev server the session is running |

## Configuration

Most settings live in the database and are edited on the dashboard. Files exist only for what must be known before the host starts, and for what the laptop alone should control. Every file is validated with zod at startup, and an invalid file stops the service with a readable error.

**Server: `/etc/everlit/config.yaml`**

```yaml
data_dir: /var/lib/everlit
listen: tailscale            # bind to the Tailscale address only
port: 7420
public_url: https://everlit.example-tailnet.ts.net
```

**Server secrets: `/etc/everlit/everlit.env`** (mode 600, owned by the everlit user)

```sh
ANTHROPIC_API_KEY=...
EVERLIT_SECRET_KEY=...        # encrypts secrets stored in the database
TELEGRAM_BOT_TOKEN=...        # optional
```

**Defaults the dashboard edits** (stored in settings)

```yaml
runner:
  max_parallel_sessions: 2
  default_budget_usd: 3
  default_max_turns: 120
  approval_timeout_minutes: 30
queue:
  tonight_starts_at: "01:00"
report:
  send_at: "07:30"
  timezone: Europe/London
```

**Laptop: `~/.everlit/hands.yaml`** (only the laptop can change this; the daemon refuses anything not listed)

```yaml
folders:
  - ~/code/shop
commands:
  - match: "npm run e2e"
  - match: "npm test"
  - match: "docker compose ps"
read_files: true
timeout_seconds: 600
```

**Per repo: policy** (edited on the Repo page, also read from `.everlit/policy.yaml` if the repo has one)

```yaml
allow:  [Read, Glob, Grep, Edit, Write, "Bash(npm test*)", "Bash(git status)", "Bash(git diff*)", "Bash(git commit*)"]
ask:    ["Bash(*)", laptop_run]
deny:   ["Bash(git push*)", "Bash(rm -rf*)", "Bash(curl*)"]
```

The host pushes branches itself, so the agent never needs push rights.

## Commands

| CLI | Dashboard | Telegram | Does |
|---|---|---|---|
| `everlit server install` | | | Installs and starts the host (run by install.sh) |
| `everlit login <code>` | Devices → Pair a device | | Pairs this laptop and installs the hands daemon |
| `everlit` | Sessions → open one | | Starts or reattaches a session for the repo in this folder |
| `everlit new "<prompt>" [--tonight] [--budget 5]` | New session | `/new <repo> <prompt>` | Starts or queues a session without attaching |
| `everlit open [session]` | | | Opens the session's live mirror in your editor |
| `everlit pull [session]` | | | Checks out the session's branch in your own clone |
| `everlit status` | Home | `/status` | Running, queued, parked, laptop online or offline |
| `everlit ls` | Sessions | `/sessions` | Lists sessions |
| `everlit logs <session> -f` | Session | | Follows a session's events |
| `everlit stop <session>` | Session → Stop | | Interrupts the current step |
| `everlit cancel <session>` | Session → Cancel | `/cancel <id>` | Ends a session |
| `everlit import <owner/repo>` | Repos → Import | | Imports a repo |
| | Approvals, or the session page | Approve / Deny buttons | Answers an approval |
| `everlit report` | Reports → Send now | `/report` | Sends the report now |
| `everlit doctor` | | | Checks Tailscale, the host, the daemon, Mutagen and keys |

Inside a terminal session: type to send, Esc to interrupt, `/go` to switch from plan to build, `/plan` to switch back, `/detach` to leave it running, `/tonight` to send it to the queue, `/cost` to show spend.

## Security model

The host holds your code, your GitHub App key and a line into your laptop, so the design assumes it could one day be compromised and limits what that would allow.

| Threat | Defence |
|---|---|
| Someone on the internet reaches the host | No public ports. The host binds to its Tailscale address; the dashboard is served by Tailscale Serve on the tailnet name. Telegram uses outbound long polling. GitHub is reached outbound only. |
| Someone on your tailnet opens the dashboard | Sign-in is required: a passkey, or a password plus TOTP. Session cookies are HttpOnly, Secure and SameSite=Strict, and expire after 14 days. |
| A stolen device token | Tokens are 32 random bytes, stored hashed, scoped to one device and revocable from Devices. |
| A compromised host reaches into the laptop | The laptop enforces its own allowlist, which the host cannot change. No arbitrary shell, no file writes, no browser control in v1. Every call is logged on both sides. |
| The agent damages the repo | It works only in its own worktree and branch. `git push` and network tools are denied by policy; the host pushes, and never to the default branch. |
| The agent runs up a bill | Every session has a USD and turn cap; the runner stops a session that hits either. A daily cap in Settings stops new sessions for the day. |
| Leaked GitHub credentials | The app key and secrets are encrypted at rest. Git uses installation tokens that expire within an hour and are never written to disk. |
| Leaked Anthropic key | Kept in the env file and handed only to the agent process; never stored in the database or logs. M4 checks whether the agent's shell commands can read it and strips it from their environment if they can. |
| Mirror sync as an attack path | Mutagen runs over Tailscale SSH as the unprivileged everlit user, limited to the sessions directory. |

v1 uses an Anthropic API key. Signing in with a subscription on a server is left to the user to check against the provider's terms.

## Stack and repo layout

TypeScript end to end in one pnpm monorepo on Node 22 LTS. TypeScript fits because the Claude Agent SDK, MCP tooling and most agent CLIs live in the Node ecosystem, and one language keeps the project easy to contribute to.

```
everlit/
  apps/
    host/              # server: API, WebSockets, runner, scheduler, GitHub, bot, reports; serves web/
    web/               # dashboard (React, Vite)
    cli/               # the everlit command, including the terminal session UI
    hands/             # laptop daemon
  packages/
    core/              # shared types, zod schemas, config, event types, errors
    protocol/          # client and hands WebSocket messages, REST types
    store/             # Drizzle schema, migrations, repositories
    agent/             # AgentAdapter interface + FakeAdapter for tests
    adapter-claude/    # Claude adapter on the Agent SDK
    adapter-acp/       # generic adapter for any Agent Client Protocol agent (added, ADR 0003)
    github/            # manifest flow, installation tokens, repos, PRs, polling
    env/               # environment detection, setup, services, secrets, ports
  scripts/
    install.sh         # server installer
  docs/
    SPEC.md            # this document, exported
    adr/               # one short decision record per costly-to-reverse choice
  CLAUDE.md
  pnpm-workspace.yaml
  tsconfig.base.json
  vitest.workspace.ts
  .github/workflows/ci.yml
```

**Main dependencies.** Host: `@anthropic-ai/claude-agent-sdk`, `hono`, `@hono/node-server`, `ws`, `better-sqlite3`, `drizzle-orm`, `zod`, `@octokit/app`, `@octokit/rest`, `@simplewebauthn/server`, `web-push`, `grammy`, `pino`, `ulid`. Web: `react`, `vite`, `@tanstack/react-router`, `@tanstack/react-query`, `tailwindcss`, `@simplewebauthn/browser`. CLI: `ink`, `commander`. Dev: `vitest`, `playwright`, `tsup`, `eslint`, `prettier`.

## Build plan

Thirteen milestones, built in order. See `docs/PLAN.md` for the detailed plan, which supersedes the per-milestone PR process with one continuous build at the owner's request.

1. **M0 Skeleton.** Monorepo, TypeScript config, lint, Vitest, CI on GitHub Actions, every app starting and printing its version, CLAUDE.md, docs/SPEC.md, MIT license. *Done when:* `pnpm i && pnpm build && pnpm test && pnpm lint` passes locally and on CI.
2. **M1 Store and config.** Drizzle schema for every table, migrations, repositories with unit tests, config and env loading with zod, secret encryption helper. *Done when:* a test creates a repo and a session, moves the session through every state, appends events and reads them back from a given seq; a bad config fails with a readable error.
3. **M2 Runner with a fake agent.** AgentAdapter, a FakeAdapter that replays scripted events and accepts messages, the session runner (start, send, interrupt, park, resume, cancel), the queue and scheduler with `max_parallel_sessions` and "tonight", a git worktree and branch per session, budgets. *Done when:* with the fake adapter, 3 queued sessions run in order under a limit of 2; a parked session frees its slot and resumes on unpark; messages sent mid-turn are delivered in order; no API key is needed for any M2 test.
4. **M3 Project environment.** The env.yaml schema, detection from lockfiles and version files, runtimes through mise, services through Docker Compose, setup per worktree with shared caches, check, encrypted secrets injected into tool commands only, per-session port blocks. *Done when:* importing a sample Node and Postgres repo with no env.yaml detects its runtimes and database and passes check; a second worktree's setup takes under 10 seconds; two sessions run dev servers at once without a port clash; a secret is visible to a test command but appears in no event or log.
5. **M4 Claude adapter.** The real adapter on the Agent SDK in streaming input mode: plan and build modes, `interrupt()`, resume by agent session id, cost and turn caps, `canUseTool` driven by the repo policy, the API key kept out of the agent's shell commands, the Fix with agent session for a failed environment. *Done when:* an opt-in test (`EVERLIT_E2E=1`) plans then builds a small change in a sample repo, is interrupted and continues, is stopped and resumed from its id, and stays under budget; Fix with agent turns a broken sample environment into a passing check.
6. **M5 Host API, auth and devices.** REST API, client WebSocket with replay from seq, owner sign-up and sign-in (passkey, or password plus TOTP), device pairing codes and tokens, approvals with timeout. *Done when:* an API test drives a session from creation to done using only HTTP and the WebSocket; an unauthenticated request is refused; a revoked device token stops working at once.
7. **M6 CLI and terminal sessions.** `everlit login`, the Ink session interface drawn from events, carry-in (branch, unpushed commits as a bundle, uncommitted and untracked changes), reattach with history, new, ls, status, logs, stop, cancel. *Done when:* from a clone with an unpushed commit and an edited file, `everlit` starts a session whose worktree contains both; killing the terminal leaves it running; `everlit` again reattaches with the full history.
8. **M7 Web dashboard.** Every page in the dashboard table, live updates, phone layout, installable to the home screen, web push notifications, environment status and secrets on the Repo page, Preview links. *Done when:* Playwright tests cover sign-in, starting a session, sending a message, approving, Stop and reading the diff; at a 390-pixel-wide viewport every page works without sideways scrolling; a push notification arrives when a session needs approval; a Preview link opens a session's dev server from a phone.
9. **M8 GitHub.** Manifest flow, installation, repo list and import, installation tokens for git, push and draft PRs, status polling, issues labelled everlit becoming sessions, cleanup on merge. *Done when:* on a real GitHub account, going from Connect GitHub to an imported repo takes under 2 minutes; a finished session produces a pushed branch and a draft PR; merging it ends the session and removes its worktree.
10. **M9 Hands.** The hands daemon with its allowlist and local log, the hands protocol, heartbeats, the MCP bridge, parking on laptop_offline and resuming on hello, service install for macOS, Linux and Windows. *Done when:* a session that runs `npm test` on the laptop succeeds; with the laptop asleep the session parks as Waiting on laptop and resumes on wake; a command outside the allowlist is refused and logged on both sides.
11. **M10 Mirror and pull.** Mutagen over Tailscale SSH, two-way-safe with VCS ignored, `everlit open`, `everlit pull`, conflicts shown on the session page. *Done when:* an agent edit appears in the laptop mirror within 3 seconds; an edit in the mirror reaches the session; `everlit pull` checks out the branch with every change.
12. **M11 Reports, memory and Telegram.** The morning report, lessons written at session end into the repo memory, the Telegram bot with alerts, approvals and commands. *Done when:* at the configured time the report lists the night's sessions with costs; a lesson from one session appears in the next session's first message; an approval answered in Telegram unblocks the session.
13. **M12 Install and release.** install.sh for Ubuntu 24.04 (with Docker and mise), `everlit server install`, `everlit doctor`, the README with a demo clip, the v0.1.0 tag. *Done when:* on a fresh server a stranger following only the README goes from nothing to a session started from their laptop and a draft PR in under 15 minutes.

## Engineering conventions

These rules go into CLAUDE.md at the repo root.

- `docs/SPEC.md` is the source of truth. If code and spec disagree, stop and ask; never change the spec silently.
- One milestone at a time, on a branch named `m<N>-<slug>`, ending in one PR whose description lists each done-when check and how it was verified. *(Superseded by the owner: one continuous build; the owner commits.)*
- Plan before building: post the plan for the milestone and wait for approval.
- TypeScript strict mode, ES modules, no `any` without a comment saying why.
- Validate every external input (config, API bodies, WebSocket messages, GitHub responses, SDK output you rely on) with zod in `packages/core` or `packages/protocol`.
- Write tests with the code. Unit tests run without network or API keys; anything calling a real model or GitHub sits behind `EVERLIT_E2E=1`.
- Use the FakeAdapter for runner tests; never mock Agent SDK internals.
- Log with pino as structured JSON; never log secrets, tokens or file contents.
- Every new dependency gets one line in the PR description saying why.
- Write a short ADR in `docs/adr/` for each decision that would be costly to reverse.
- Conventional Commits (`feat:`, `fix:`, `chore:`).
- Never add a Claude co-author trailer; commits go through the owner only.

## Open questions and decisions

| Question | Current answer | Decide by |
|---|---|---|
| Name | "Everlit". No coding-agent project by that name turned up; check the npm package `everlit`, the GitHub org and a domain before launch. The install URL `everlit.dev` in this spec is a placeholder. | M0 |
| Phone access without Tailscale | v1 needs the Tailscale app on the phone for the dashboard; Telegram covers alerts without it. A public option (Tailscale Funnel with sign-in) is a later decision. **Decided 2026-12-14 (v0.2):** an opt-in public surface through Funnel, restricted to a signed-in browser ([ADR 0013](adr/0013-public-dashboard.md)). | After v0.1.0 |
| Mirror versus your own clone | The mirror is a separate folder per session; your clone is never written to except by `everlit pull`. | M10 |
| A parked session's worktree | Kept until the PR is merged or the session is cancelled. | M2 |
| Second agent | Codex, through the same AgentAdapter. **Done 2026-12-14 (v0.2):** Codex, Gemini CLI, OpenCode and Copilot CLI as presets of the ACP adapter ([ADR 0014](adr/0014-agent-presets.md)). | After v0.1.0 |
| Open session format | Drafted in `docs/session-format.md` once two adapters exist, so real use shapes it. | v0.2 |
| License | MIT for the whole repo. | M0 |
| Shared or per-session databases | Services are shared per repo in v1; tests that write data should use their own schema or database name. Per-session databases are a later option. | M3 |

## Sources

- Claude Agent SDK TypeScript reference
- Agent SDK: streaming input and single-message modes
- Agent SDK: connecting MCP servers
- GitHub: registering a GitHub App from a manifest
- Mutagen synchronization modes
- Mutagen with version control systems
- Similar projects checked for overlap and names: Claude Code Remote Control, Happy, gnhf, Nightly, marcus/nightshift, Sentry Outpost, Vigil (hyperb1iss)
