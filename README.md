# Everlit

**Your coding agents, on a server you own.** Start a session at your laptop, close the lid, and it keeps going. Pick it up from the web dashboard, your phone, or the laptop again. When the agent needs something only your laptop has, it can use your laptop's tools whenever the laptop is awake.

[everlit.drk1rd.com](https://everlit.drk1rd.com) · [Spec](docs/SPEC.md) · [Changelog](CHANGELOG.md)

- **Interactive and unattended in one place.** Plan with the agent in your terminal, then let it build overnight. Every session ends as a branch and a draft pull request.
- **A host you own.** One small service on your own server, reached only over your Tailscale network. No public ports, no hosted middleman.
- **Any device is a window.** The terminal, a phone-friendly dashboard with push notifications, and optional Telegram all show the same live session.
- **Local hands, on your terms.** A tiny daemon lets the agent run only the commands you allowlist on your laptop. When the laptop sleeps, those steps wait instead of failing.
- **Any agent.** Claude is built in; any agent that speaks the Agent Client Protocol (Gemini CLI, Codex, OpenCode, …) or a plugin can be added.

> Status: v0.1.0. Built to the spec in [docs/SPEC.md](docs/SPEC.md); decisions are in [docs/adr](docs/adr).

![The Everlit dashboard: sessions that need you, running work, and the morning report](docs/screenshots/03-home.png)

Every screen, on desktop, phone and in the terminal: [docs/screenshots](docs/screenshots/index.html).

## How it works

```
 laptop (everlit CLI + hands daemon) ─┐
 phone / browser (dashboard, push) ───┼── Tailscale ──► Everlit host (your server) ──► Anthropic, GitHub
 Telegram (optional) ─────────────────┘                  • runs the agents
                                                         • one worktree + branch per session
                                                         • queue, budgets, approvals, reports
```

The agent never runs on your laptop. The host stores each session as a stream of events, so any device can show it, reconnect without losing anything, and answer an approval.

## Set up (about 10 minutes)

You need: a Linux server you control (Ubuntu 24.04 recommended, 2 GB RAM or more, used only for Everlit), a [Tailscale](https://tailscale.com) account, and an [Anthropic API key](https://console.anthropic.com).

**1. Install the host** on the server:

```bash
curl -fsSL https://everlit.drk1rd.com/install.sh | sudo sh
```

It installs Node.js 22, git, Docker, mise and Tailscale (whatever is missing), joins your tailnet with Tailscale SSH (open the link it prints), installs Everlit, asks for your Anthropic API key, and starts the `everlit` service. It ends by printing your dashboard address: `https://<server>.<tailnet>.ts.net`.

**2. Create your account.** Open that address on a device in your tailnet. Create the owner with a passkey, or with a password plus an authenticator app.

**3. Connect GitHub** (Settings → Connect GitHub). Everlit registers its own private GitHub App, owned by you; pick the repos it may see. Then import a repo from the Repos page. Everlit clones it, prepares its environment and runs its tests once to prove it works.

**4. Pair your laptop.** On the dashboard choose Devices → Pair a device, then on the laptop run the command it shows:

```bash
npm i -g everlit && everlit login <CODE>@<server>.<tailnet>.ts.net
```

This also installs the hands daemon, which starts with the laptop. It allows nothing until you edit `~/.everlit/hands.yaml`.

**5. Optional:** install Tailscale on your phone, open the dashboard and add it to your home screen, then turn on notifications in Settings. Link Telegram in Settings for alerts and approve buttons when you are away from Tailscale.

## Use it

```bash
cd ~/code/shop
everlit                      # start a session here, or reattach to one
```

The session opens in **plan mode**: the agent reads the code and talks the plan through, changing nothing. Type `/go` to build. Esc stops the current step. `/detach` (or closing the terminal or the lid) leaves it running on the host.

Everlit carries in exactly where you are: your branch, commits you have not pushed, uncommitted edits and new files.

| Command                                                            | What it does                                                                                |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `everlit`                                                          | Start or reattach a session for this repo                                                   |
| `everlit new "<prompt>" [--tonight] [--budget 5] [--agent gemini]` | Start or queue a session without attaching                                                  |
| `everlit open [session]`                                           | A live two-way mirror of the session's files in your editor ([Mutagen](https://mutagen.io)) |
| `everlit pull [session]`                                           | Check out the session's branch in your own clone, with every change                         |
| `everlit ls`, `everlit status`                                     | Sessions, what is running or waiting, whether the laptop is online                          |
| `everlit logs <session> [-f]`                                      | Print or follow a session                                                                   |
| `everlit stop <session>`, `everlit cancel <session>`               | Stop the current step; end a session                                                        |
| `everlit import [owner/repo]`                                      | Import a repo                                                                               |
| `everlit report`                                                   | Send the morning report now                                                                 |
| `everlit hands status\|install\|uninstall`                         | The laptop daemon                                                                           |
| `everlit doctor [--server]`                                        | Check this laptop, or the server                                                            |

Inside a session: `/go` build mode, `/plan` plan mode, `/stop`, `/tonight` send it to tonight's queue, `/cost`, `/detach`.

**Overnight.** Sessions marked "tonight" start at the time set in Settings, a few at a time. Each one ends by committing, pushing its `everlit/<name>` branch and opening a draft PR. In the morning the report lists what finished, which PRs are ready, what needs your call, what waited on the laptop, what failed and what it cost. It arrives on the dashboard and in Telegram.

**From your phone.** The session page shows the live conversation, the diff so far and any approvals. Send a message, tap Approve, Stop, or open a Preview link to try the dev server the agent is running.

## Configuration

Most settings live on the dashboard (limits, budgets, schedule, notifications, GitHub, Telegram). Files:

- **`/etc/everlit/config.yaml`** on the server: address, port, and extra agents:
  ```yaml
  agents:
    available:
      - { type: acp, id: gemini, command: gemini, args: ['--acp'] }
      - { type: acp, id: codex, command: codex-acp }
  ```
- **`/etc/everlit/everlit.env`** on the server (mode 600): `ANTHROPIC_API_KEY`, `EVERLIT_SECRET_KEY` (made at install; do not change it), optional `TELEGRAM_BOT_TOKEN`. Restart after editing: `sudo systemctl restart everlit`.
- **`~/.everlit/hands.yaml`** on the laptop: what the agent may do there. Only the laptop can change it.
  ```yaml
  folders: [~/code/shop]
  commands:
    - match: 'npm test'
    - match: 'npm run e2e*' # * allows extra arguments
  read_files: true
  timeout_seconds: 600
  ```
- **Per repo**, on the Repo page or committed in the repo: `.everlit/env.yaml` (runtimes, setup, services, env, secrets, check, ports) and a tool policy (`allow` / `ask` / `deny`).

## Security

- **No public ports.** The host listens on loopback; Tailscale Serve publishes the dashboard on your tailnet name only. GitHub and Telegram are reached outbound; nothing calls in.
- **Sign-in:** a passkey, or a password plus a one-time code. Cookies are HttpOnly, Secure and SameSite=Strict. Device tokens are random, stored only as hashes, and revocable from Devices; revoking cuts off open connections at once.
- **Your laptop** enforces its own allowlist, which the host cannot change. There is no arbitrary shell, no file writes and no browser control, and every call is logged on both sides.
- **The agent** works only in its own worktree and branch. `git push` and network tools are denied by default policy; the host pushes, and only `everlit/…` branches.
- **Secrets** are encrypted at rest and reach only the agent's commands. The Anthropic API key is removed from the environment of every command the agent runs. GitHub tokens last an hour and never touch disk.
- **Spend** is capped per session (USD and turns) and per day.

Sessions run as the unprivileged `everlit` user; use a server dedicated to Everlit. Per-session containers are planned.

## Development

Requires Node 22+ and pnpm.

```bash
pnpm install
pnpm build          # everything, with typecheck and a dependency check
pnpm test           # unit and integration tests (no network or API keys)
pnpm lint
pnpm --filter @everlit/web test:e2e        # dashboard tests in Chromium
pnpm e2e:server     # install.sh + the package on a real systemd Ubuntu server (Docker), driven end to end
pnpm screenshots    # every dashboard page (desktop and phone) and the terminal, into docs/screenshots/
pnpm lint:sh        # shellcheck the install scripts
EVERLIT_SERVICE_E2E=1 pnpm vitest run service.e2e          # the laptop daemon as a real login service
EVERLIT_E2E=1 ANTHROPIC_API_KEY=... pnpm vitest run e2e   # real-model checks
```

Run a local host with a scripted fake agent: `node apps/cli/dist/host.js --dev`, then open http://127.0.0.1:7420. The plan is [docs/PLAN.md](docs/PLAN.md), the conventions are in [CLAUDE.md](CLAUDE.md), and the release notes are in [CHANGELOG.md](CHANGELOG.md).

## License

MIT
