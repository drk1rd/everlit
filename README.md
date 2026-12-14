# Everlit

**Run your coding agents on a server you own.** Start a session at your laptop, close the lid, and it keeps going. Pick it up from the dashboard on your phone, or from the laptop again. When the agent needs something only your laptop has, it asks the laptop, which runs only what you allowed.

[everlit.drk1rd.com](https://everlit.drk1rd.com) · [Spec](docs/SPEC.md) · [Decisions](docs/adr) · [Changelog](CHANGELOG.md)

![Starting a session from the dashboard, approving its migration, and reading the diff](docs/demo.gif)

- **Interactive and unattended in one place.** Plan with the agent in your terminal, approve from your phone, queue work for tonight. Every session ends as a branch and a draft pull request.
- **A host you own.** One small service on your own server, reached only over your Tailscale network. No public ports and no hosted middleman.
- **Every device is a window.** The terminal, a phone-friendly dashboard with push notifications, and optional Telegram all show the same live session.
- **Your laptop, your rules.** A small daemon runs only the commands and folders you allowlist. While the laptop sleeps, those steps wait instead of failing.
- **Any agent.** Claude Code is built in. Any agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com) (Gemini CLI, Codex, OpenCode, …) or a plugin module can be added.

More screens, on desktop, phone and in the terminal: [docs/screenshots](docs/screenshots).

## Status

Everlit is early: **v0.2.0**, built to the spec in [docs/SPEC.md](docs/SPEC.md).

- **New in v0.2:** each session in its own container from the repo's `devcontainer.json`; Codex, Gemini CLI, OpenCode and Copilot CLI as one-line agent presets; the dashboard from a phone without Tailscale (opt-in); and the laptop daemon tested as a real Windows logon task. See the [changelog](CHANGELOG.md).
- **Checked on every push** (CI): unit and integration tests, including session containers against real Docker; the dashboard in Chromium; a full install with `install.sh` on a real systemd Ubuntu 24.04 server, driven end to end; and the laptop daemon on Windows.
- **Checked by hand:** the laptop daemon as a real macOS login service, and the live file mirror with Mutagen.
- **Not yet proven in the wild:** long real-model sessions, the GitHub App flow on many accounts, and push notifications across phones. Reports are welcome in [issues](https://github.com/drk1rd/everlit/issues).

## How it works

```
 laptop     everlit + hands ──┐
 phone      dashboard ────────┼── Tailscale ──▶  your server   ──▶  model provider
 telegram   optional ─────────┘                  everlit-host  ──▶  GitHub
                                                  · runs the agents
                                                  · a worktree and branch per session
                                                  · queue, budgets, approvals, reports
```

The agent never runs on your laptop. The host stores each session as a stream of events, so any device can show it, a client that reconnects misses nothing, and an approval can be answered from wherever you are.

## Requirements

- A Linux server you control and use only for Everlit: Ubuntu 24.04 recommended, 2 GB of RAM or more.
- A [Tailscale](https://tailscale.com) account (free for personal use), with Tailscale on your laptop and phone.
- An [Anthropic API key](https://console.anthropic.com) for Claude, or another agent you configure.
- On your laptop: Node.js 22 or newer.

## Set up (about 10 minutes)

**1. Install the host** on the server:

```bash
curl -fsSL https://everlit.drk1rd.com/install.sh | sudo sh
```

It installs whatever is missing (Node.js 22, git, Docker, mise, Tailscale), joins your tailnet with Tailscale SSH (open the link it prints), installs Everlit, asks for your Anthropic API key and starts the `everlit` service. It ends by printing your dashboard address, `https://<server>.<tailnet>.ts.net`. Run it again at any time to upgrade; your configuration and keys are kept.

**2. Create your account.** Open that address on a device in your tailnet and create the owner with a passkey, or with a password and an authenticator app.

**3. Connect GitHub** (Settings → Connect GitHub). Everlit registers its own private GitHub App, owned by you, and you pick the repos it may see. Then import a repo from the Repos page: Everlit clones it, prepares its environment and runs its tests once to prove the setup works.

**4. Pair your laptop.** On the dashboard choose Devices → Pair a device and run the command it shows on your laptop, which looks like this:

```bash
curl -fsSL https://everlit.drk1rd.com/cli.sh | sh && everlit login CODE@<server>.<tailnet>.ts.net
```

It installs the `everlit` command from the latest [release](https://github.com/drk1rd/everlit/releases) and pairs the laptop, which also installs the laptop daemon. The daemon starts with the laptop and allows nothing until you edit `~/.everlit/hands.yaml`. On Windows, without WSL, install with npm instead: `npm i -g https://github.com/drk1rd/everlit/releases/latest/download/everlit.tgz`.

**5. Optional.** Open the dashboard on your phone (with Tailscale on) and add it to your home screen, then turn on notifications in Settings. Link Telegram in Settings for alerts and approve buttons away from Tailscale.

## Use it

```bash
cd ~/code/shop
everlit                      # start a session here, or reattach to one
```

The session opens in **plan mode**: the agent reads the code and talks the plan through, changing nothing. Type `/go` to build. Esc stops the current step. `/detach`, or closing the terminal or the lid, leaves it running on the host.

Everlit carries in exactly where you are: your branch, commits you have not pushed, uncommitted edits and new files.

| Command                                                            | What it does                                                                                |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `everlit`                                                          | Start or reattach a session for this repo                                                   |
| `everlit new "<prompt>" [--tonight] [--budget 5] [--agent gemini]` | Start or queue a session without attaching                                                  |
| `everlit open [session]`                                           | A live two-way mirror of the session's files in your editor ([Mutagen](https://mutagen.io)) |
| `everlit pull [session]`                                           | Check out the session's branch in your own clone, with every change                         |
| `everlit ls`, `everlit status`                                     | Sessions, what is running or needs you, and whether the laptop is online                    |
| `everlit logs <session> [-f]`                                      | Print or follow a session                                                                   |
| `everlit stop <session>`, `everlit cancel <session>`               | Stop the current step; end a session                                                        |
| `everlit import [owner/repo]`                                      | Import a repo                                                                               |
| `everlit report`                                                   | Send the morning report now                                                                 |
| `everlit hands status\|install\|uninstall`                         | The laptop daemon                                                                           |
| `everlit doctor [--server]`                                        | Check this laptop, or the server                                                            |
| `sudo everlit server public on\|off\|status`                       | The dashboard from the internet, through Tailscale Funnel                                   |

Inside a session: `/go` build mode, `/plan` plan mode, `/stop`, `/tonight` send it to tonight's queue, `/cost`, `/detach`.

**Overnight.** Sessions marked "tonight" start at the time set in Settings, a few at a time. Each one ends by committing, pushing its `everlit/<name>` branch and opening a draft pull request. The morning report lists what finished, which pull requests are ready, what needs your call, what waited on the laptop, what failed and what it cost, on the dashboard and in Telegram.

**From your phone.** The session page shows the live conversation, the diff so far and any approvals. Send a message, approve, stop the current step, or open a Preview link to try the dev server the agent is running.

## Agents

Claude Code runs through the Claude Agent SDK and is the default. Other agents are one line each in `/etc/everlit/config.yaml`, with their keys in `/etc/everlit/everlit.env`:

```yaml
agents:
  default: claude
  available:
    - { preset: codex } # CODEX_API_KEY or OPENAI_API_KEY in everlit.env
    - { preset: gemini } # GEMINI_API_KEY; install with npm i -g @google/gemini-cli
    - { preset: opencode }
    - { preset: copilot }
    - { type: acp, id: mine, command: my-agent, args: ['--acp'] }
    - { type: module, id: plugin, module: ./agents/plugin.js }
```

Presets expand to the agents' [Agent Client Protocol](https://agentclientprotocol.com) launch commands ([ADR 0014](docs/adr/0014-agent-presets.md)); any agent that speaks ACP works with `type: acp`. A `module` is your own adapter, a JavaScript file exporting `defineAgentPlugin({ create })`; `packages/agent` has the interface and a conformance kit to test it against. Each adapter declares what it can do (plan mode, interrupt, resume, per-tool approval, cost reporting), and Everlit fills the gaps for agents that lack something. See [ADR 0003](docs/adr/0003-pluggable-agents.md).

## Session containers

A repo with a `.devcontainer/devcontainer.json` runs each session in its own container made from it: the agent, every command it runs and the repo's setup run inside, with the session's worktree, the repo's git data and its caches mounted at the same paths. Nothing else from the server is visible. `container: off` in `.everlit/env.yaml` turns it off, and `container: <image>` uses an image without a devcontainer. The image must be Debian or Ubuntu based (most devcontainer images are). See [ADR 0012](docs/adr/0012-session-containers.md).

## From a phone without Tailscale

The dashboard is on your tailnet only. To reach it from a phone without Tailscale, turn on the public dashboard on the server:

```bash
sudo everlit server public on
```

It publishes a restricted copy of the dashboard with Tailscale Funnel at `https://<server>.<tailnet>.ts.net:8443`. You sign in as usual; laptops, pairing, setup and previews stay on the tailnet, and device tokens do not work there. `sudo everlit server public off` takes it down. See [ADR 0013](docs/adr/0013-public-dashboard.md).

## Configuration

Most settings live on the dashboard: limits, budgets, schedule, notifications, GitHub and Telegram. Files:

- **`/etc/everlit/config.yaml`** on the server: address, port and agents.
- **`/etc/everlit/everlit.env`** on the server (mode 600): `ANTHROPIC_API_KEY`, `EVERLIT_SECRET_KEY` (made at install; do not change it) and an optional `TELEGRAM_BOT_TOKEN`. Restart after editing: `sudo systemctl restart everlit`.
- **`~/.everlit/hands.yaml`** on the laptop: what the agent may do there. Only the laptop can change it.
  ```yaml
  folders: [~/code/shop]
  commands:
    - match: 'npm test'
    - match: 'npm run e2e*' # * allows extra arguments
  read_files: true
  timeout_seconds: 600
  ```
- **Per repo**, on the Repo page or committed in the repo: `.everlit/env.yaml` (runtimes, setup, services, env, secrets, check, ports) and a tool policy (`allow`, `ask`, `deny`).

## Security

- **No public ports.** The host listens on loopback and Tailscale Serve publishes the dashboard on your tailnet name only. GitHub and Telegram are reached outbound; nothing calls in.
- **Sign-in** is a passkey, or a password and a one-time code. Cookies are HttpOnly, Secure and SameSite=Strict. Device tokens are random, stored only as hashes and revocable from Devices; revoking one closes its open connections at once.
- **Your laptop** enforces its own allowlist, which the host cannot change. There is no arbitrary shell, no file writes and no browser control, and every call is logged on both sides.
- **The agent** works only in its own worktree and branch. `git push` and network tools are denied by the default policy; the host pushes, and only `everlit/…` branches.
- **Secrets** are encrypted at rest and reach only the agent's commands. The Anthropic API key is removed from the environment of every command the agent runs. GitHub tokens last an hour and never touch disk.
- **Spend** is capped per session (dollars and turns) and per day.

Sessions run as the unprivileged `everlit` user, or in their own container when the repo has a devcontainer; use a server dedicated to Everlit. The public dashboard is off unless you turn it on. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Project layout

```
apps/
  host/            the server: API, WebSockets, session runner, scheduler, GitHub, reports, Telegram
  web/             the dashboard (React, Vite, Tailwind)
  cli/             the everlit command; publishes the host and dashboard in one package
  hands/           the laptop daemon
packages/
  core/            shared types, zod schemas, config, crypto, policy
  protocol/        WebSocket and REST messages
  store/           SQLite schema, migrations and repositories (Drizzle)
  agent/           the AgentAdapter interface, registry, fake adapter and conformance kit
  adapter-claude/  Claude Code through the Claude Agent SDK
  adapter-acp/     any Agent Client Protocol agent
  env/             project environments: detection, runtimes, services, secrets, ports
  github/          GitHub App manifest flow, tokens and client
site/              everlit.drk1rd.com
scripts/           install.sh, the server install test and the screenshot tool
docs/              the spec, the build plan and decision records
```

## Development

Requires Node.js 22 or newer and pnpm.

```bash
pnpm install
pnpm build          # everything, with a typecheck and a dependency check
pnpm test           # unit and integration tests; no network or API keys
pnpm lint           # ESLint and Prettier
pnpm lint:sh        # shellcheck the install scripts
pnpm --filter @everlit/web test:e2e    # the dashboard in Chromium
pnpm e2e:server     # install.sh on a real systemd Ubuntu server in Docker, end to end
pnpm screenshots    # every screen into docs/screenshots
```

Run a local host with a scripted fake agent with `node apps/cli/dist/host.js --dev`, then open http://127.0.0.1:7420. Tests that touch a real model or change your machine are opt-in: `EVERLIT_E2E=1 ANTHROPIC_API_KEY=… pnpm vitest run e2e` and `EVERLIT_SERVICE_E2E=1 pnpm vitest run service.e2e`.

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: the spec is the source of truth, and every change ships with its tests.

## License

[MIT](LICENSE)
